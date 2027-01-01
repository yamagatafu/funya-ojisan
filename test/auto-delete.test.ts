import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createRest } from 'discord-hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AutoDeleteRow, runAutoDeleteCron } from '../src/auto-delete/dispatcher.ts';
import { autoDeleteCancelNonce, autoDeleteScheduleNonce, parseAutoDeleteRules } from '../src/auto-delete/rules.ts';
import { REMINDER_CRON } from '../src/handlers/reminder.ts';
import productionApp from '../src/index.ts';
import { MINUTE_MS } from '../src/reminder/date.ts';
import type { DbStatement, ReminderDb } from '../src/types.ts';
import { createTestDb } from './helpers/d1.ts';
import { createEnv, createExecutionContext, GUILD_ID } from './helpers/interaction.ts';

const USER_12H = '1088244307028361317';
const CHANNEL_12H = '1562426053543067762';
const USER_10M = '1090630484557578353';
const CHANNEL_10M = '1588163567008481412';
const PRODUCTION_RULES = `${USER_12H}:${CHANNEL_12H}:12h,${USER_10M}:${CHANNEL_10M}:10m`;

const HOUR_MS = 60 * MINUTE_MS;
const BASE_TIME = Date.UTC(2027, 0, 1, 3, 0, 0); // 2027-01-01 12:00:00 JST

interface MockDiscordState {
	channels: Map<string, { guildId: string }>;
	members: Set<string>;
	postedMessages: {
		channelId: string;
		body: {
			content: string;
			nonce?: string;
			enforce_nonce?: boolean;
			allowed_mentions?: { parse?: string[] };
		};
	}[];
	deletedChannels: string[];
	calls: { method: string; url: string }[];
	overrideNext?: (method: string, url: string) => Response | null;
}

function createDiscordMock(): MockDiscordState {
	const state: MockDiscordState = {
		channels: new Map([
			[CHANNEL_12H, { guildId: GUILD_ID }],
			[CHANNEL_10M, { guildId: GUILD_ID }],
		]),
		members: new Set([`${GUILD_ID}:${USER_12H}`, `${GUILD_ID}:${USER_10M}`]),
		postedMessages: [],
		deletedChannels: [],
		calls: [],
	};

	let msgSeq = 0;
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = String(input);
		const method = init?.method ?? 'GET';
		state.calls.push({ method, url });

		if (state.overrideNext) {
			const custom = state.overrideNext(method, url);
			if (custom) {
				return custom;
			}
		}

		// POST /channels/{id}/messages
		const postMatch = /\/channels\/(\d+)\/messages$/.exec(url);
		if (method === 'POST' && postMatch) {
			const channelId = postMatch[1]!;
			if (!state.channels.has(channelId)) {
				return new Response(JSON.stringify({ message: 'Unknown Channel', code: 10003 }), { status: 404 });
			}
			const body = JSON.parse(String(init?.body)) as MockDiscordState['postedMessages'][number]['body'];
			state.postedMessages.push({ channelId, body });
			msgSeq++;
			return Response.json({ id: `auto-del-msg-${msgSeq}` });
		}

		// GET or DELETE /channels/{id}
		const channelMatch = /\/channels\/(\d+)$/.exec(url);
		if (channelMatch) {
			const channelId = channelMatch[1]!;
			const ch = state.channels.get(channelId);
			if (!ch) {
				return new Response(JSON.stringify({ message: 'Unknown Channel', code: 10003 }), { status: 404 });
			}
			if (method === 'GET') {
				return Response.json({ id: channelId, guild_id: ch.guildId, type: 0 });
			}
			if (method === 'DELETE') {
				state.channels.delete(channelId);
				state.deletedChannels.push(channelId);
				return Response.json({ id: channelId });
			}
		}

		// GET /guilds/{guildId}/members/{userId}
		const memberMatch = /\/guilds\/(\d+)\/members\/(\d+)$/.exec(url);
		if (method === 'GET' && memberMatch) {
			const [, guildId, userId] = memberMatch;
			if (state.members.has(`${guildId}:${userId}`)) {
				return Response.json({ user: { id: userId } });
			}
			return new Response(JSON.stringify({ message: 'Unknown Member', code: 10007 }), { status: 404 });
		}

		throw new Error(`Unhandled fetch in test: ${method} ${url}`);
	});

	return state;
}

function createUnmigratedDb(): ReminderDb {
	const raw = new DatabaseSync(':memory:');
	const createStatement = (query: string, values: unknown[] = []): DbStatement => {
		const params = values as SQLInputValue[];
		return {
			bind: (...next: unknown[]) => createStatement(query, next),
			first: async <T>() => (raw.prepare(query).get(...params) as T | undefined) ?? null,
			all: async <T>() => ({ results: raw.prepare(query).all(...params) as T[] }),
			run: async () => {
				const result = raw.prepare(query).run(...params);
				return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
			},
		};
	};
	return {
		prepare: (query: string) => createStatement(query),
		batch: async () => {
			throw new Error('batch not used');
		},
	};
}

describe('channel auto-delete on member leave', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(BASE_TIME);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function tick(env: ReturnType<typeof createEnv>, at: number) {
		vi.setSystemTime(at);
		const { ctx, flush } = createExecutionContext();
		await productionApp.scheduled({ cron: REMINDER_CRON, scheduledTime: at, type: 'scheduled' } as never, env, ctx);
		await flush();
	}

	async function getRow(db: ReminderDb, channelId: string, userId: string): Promise<AutoDeleteRow | null> {
		return db
			.prepare('SELECT * FROM channel_auto_deletions WHERE channel_id = ? AND user_id = ?')
			.bind(channelId, userId)
			.first<AutoDeleteRow>();
	}

	it('parses production AUTO_DELETE_RULES accurately and generates <=25 char nonces', () => {
		const rules = parseAutoDeleteRules(PRODUCTION_RULES);
		expect(rules).toEqual([
			{ userId: USER_12H, channelId: CHANNEL_12H, delayMs: 12 * HOUR_MS },
			{ userId: USER_10M, channelId: CHANNEL_10M, delayMs: 10 * MINUTE_MS },
		]);

		const warnNonce = autoDeleteScheduleNonce(CHANNEL_12H, BASE_TIME + 12 * HOUR_MS);
		const cancelNonce = autoDeleteCancelNonce(CHANNEL_12H, BASE_TIME + 12 * HOUR_MS);
		expect(warnNonce.length).toBeLessThanOrEqual(25);
		expect(cancelNonce.length).toBeLessThanOrEqual(25);
		expect(warnNonce).not.toBe(cancelNonce);

		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const mixed = parseAutoDeleteRules(
			` ${USER_10M}:${CHANNEL_10M}:10min , invalid , ${USER_10M}:${CHANNEL_10M}:5m , 123:456:10m `,
		);
		expect(mixed).toEqual([{ userId: USER_10M, channelId: CHANNEL_10M, delayMs: 10 * MINUTE_MS }]);
		expect(errSpy).toHaveBeenCalledTimes(3);
	});

	it('caches guild_id once, posts timestamp notice on leave, deletes after exact delay, and stops polling after deletion', async () => {
		const discord = createDiscordMock();
		const db = createTestDb();
		const env = { ...createEnv(db), AUTO_DELETE_RULES: PRODUCTION_RULES };

		// 初回: 両方とも在籍中 -> guild_id を解決してキャッシュ、通知・削除なし
		await tick(env, BASE_TIME);
		expect(discord.postedMessages).toHaveLength(0);
		expect(discord.deletedChannels).toHaveLength(0);
		expect(discord.calls.filter((c) => c.method === 'GET' && /\/channels\/\d+$/.test(c.url))).toHaveLength(2);

		// 2 回目: guild_id は D1 にキャッシュ済みのため GET /channels/{id} はもう呼ばれない
		discord.calls.length = 0;
		await tick(env, BASE_TIME + MINUTE_MS);
		expect(discord.calls.filter((c) => c.method === 'GET' && /\/channels\/\d+$/.test(c.url))).toHaveLength(0);
		expect(discord.calls).toHaveLength(2); // 2 人分の GET /guilds/{id}/members/{id} のみ

		// T = +2m: 10分ルールの対象ユーザーが退出
		const leave10mAt = BASE_TIME + 2 * MINUTE_MS;
		discord.members.delete(`${GUILD_ID}:${USER_10M}`);
		await tick(env, leave10mAt);

		const expectedDelete10mAt = leave10mAt + 10 * MINUTE_MS;
		const expectedDelete10mSec = Math.floor(expectedDelete10mAt / 1000);
		expect(discord.postedMessages).toHaveLength(1);
		expect(discord.postedMessages[0]?.channelId).toBe(CHANNEL_10M);
		expect(discord.postedMessages[0]?.body.content).toContain(`<@${USER_10M}>`);
		expect(discord.postedMessages[0]?.body.content).toContain(`<t:${expectedDelete10mSec}:R>`);
		expect(discord.postedMessages[0]?.body.content).toContain(`<t:${expectedDelete10mSec}:F>`);
		expect(discord.postedMessages[0]?.body.allowed_mentions).toEqual({ parse: [] });
		expect(discord.deletedChannels).toHaveLength(0);

		// 期限前の +5m, +11m (退出から 9 分経過) では二重通知も削除もしない
		await tick(env, leave10mAt + 3 * MINUTE_MS);
		await tick(env, leave10mAt + 9 * MINUTE_MS);
		expect(discord.postedMessages).toHaveLength(1);
		expect(discord.deletedChannels).toHaveLength(0);

		// 退出からちょうど 10 分経過 -> 対象チャンネルのみ削除される
		await tick(env, expectedDelete10mAt);
		expect(discord.deletedChannels).toEqual([CHANNEL_10M]);
		expect((await getRow(db, CHANNEL_10M, USER_10M))?.status).toBe('deleted');

		// 削除済みのチャンネルは以降の Cron で一切 Discord API を叩かない (もう片方の監視のみ継続)
		discord.calls.length = 0;
		await tick(env, expectedDelete10mAt + MINUTE_MS);
		expect(discord.calls).toEqual([
			{
				method: 'GET',
				url: expect.stringContaining(`/guilds/${GUILD_ID}/members/${USER_12H}`),
			},
		]);

		// 今度は 12 時間ルールの対象ユーザーが退出
		const leave12hAt = BASE_TIME + 30 * MINUTE_MS;
		discord.members.delete(`${GUILD_ID}:${USER_12H}`);
		await tick(env, leave12hAt);

		const expectedDelete12hAt = leave12hAt + 12 * HOUR_MS;
		const expectedDelete12hSec = Math.floor(expectedDelete12hAt / 1000);
		expect(discord.postedMessages).toHaveLength(2);
		expect(discord.postedMessages[1]?.channelId).toBe(CHANNEL_12H);
		expect(discord.postedMessages[1]?.body.content).toContain(`<t:${expectedDelete12hSec}:R>`);

		// 11 時間 59 分後ではまだ消さない
		await tick(env, expectedDelete12hAt - MINUTE_MS);
		expect(discord.deletedChannels).toEqual([CHANNEL_10M]);

		// 12 時間後に削除される
		await tick(env, expectedDelete12hAt);
		expect(discord.deletedChannels).toEqual([CHANNEL_10M, CHANNEL_12H]);

		// 両方削除済みになると Discord API コールは 0 回になる
		discord.calls.length = 0;
		await tick(env, expectedDelete12hAt + MINUTE_MS);
		expect(discord.calls).toHaveLength(0);
	});

	it('cancels scheduled deletion when the member rejoins (including right at deadline) and re-schedules if they leave again', async () => {
		const discord = createDiscordMock();
		const db = createTestDb();
		const env = { ...createEnv(db), AUTO_DELETE_RULES: `${USER_12H}:${CHANNEL_12H}:12h` };

		// 1 回目の退出
		discord.members.delete(`${GUILD_ID}:${USER_12H}`);
		await tick(env, BASE_TIME);
		expect(discord.postedMessages).toHaveLength(1);
		expect((await getRow(db, CHANNEL_12H, USER_12H))?.status).toBe('pending_delete');

		// 削除予定時刻ちょうど (または直前) に再参加していた場合でも削除せずキャンセルする
		discord.members.add(`${GUILD_ID}:${USER_12H}`);
		await tick(env, BASE_TIME + 12 * HOUR_MS);
		expect(discord.deletedChannels).toHaveLength(0);
		expect(discord.postedMessages).toHaveLength(2);
		expect(discord.postedMessages[1]?.channelId).toBe(CHANNEL_12H);
		expect(discord.postedMessages[1]?.body.content).toContain('キャンセルしました');
		expect((await getRow(db, CHANNEL_12H, USER_12H))?.status).toBe('watching');
		expect((await getRow(db, CHANNEL_12H, USER_12H))?.delete_at).toBeNull();

		// その後もう 1 度退出した場合は新しく 12 時間後のタイマーが動く
		const secondLeaveAt = BASE_TIME + 13 * HOUR_MS;
		discord.members.delete(`${GUILD_ID}:${USER_12H}`);
		await tick(env, secondLeaveAt);
		expect(discord.postedMessages).toHaveLength(3);
		expect(discord.postedMessages[2]?.body.content).toContain(
			`<t:${Math.floor((secondLeaveAt + 12 * HOUR_MS) / 1000)}:R>`,
		);

		await tick(env, secondLeaveAt + 12 * HOUR_MS);
		expect(discord.deletedChannels).toEqual([CHANNEL_12H]);
	});

	it('never falsely triggers on 5xx / 429 / non-10007 errors and recovers cleanly from transient notice or delete errors', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const discord = createDiscordMock();
		const db = createTestDb();
		const env = { ...createEnv(db), AUTO_DELETE_RULES: `${USER_10M}:${CHANNEL_10M}:10m` };

		// 最初に guild_id を解決させる
		await tick(env, BASE_TIME);

		// メンバー取得が 502 / 429 / HTML 404 (code 10007 なし) を返しても退出扱いしない
		let failMode: '502' | '429' | 'html404' | null = '502';
		discord.overrideNext = (_method, url) => {
			if (!url.includes('/members/')) {
				return null;
			}
			if (failMode === '502') {
				return new Response('Bad Gateway', { status: 502 });
			}
			if (failMode === '429') {
				return new Response(JSON.stringify({ retry_after: 5 }), { status: 429 });
			}
			if (failMode === 'html404') {
				return new Response('Not Found', { status: 404 });
			}
			return null;
		};

		await tick(env, BASE_TIME + 1 * MINUTE_MS);
		failMode = '429';
		await tick(env, BASE_TIME + 2 * MINUTE_MS);
		failMode = 'html404';
		await tick(env, BASE_TIME + 3 * MINUTE_MS);
		expect(discord.postedMessages).toHaveLength(0);
		expect((await getRow(db, CHANNEL_10M, USER_10M))?.status).toBe('watching');

		// 本当に退出 (code: 10007) したが、予告メッセージ投稿が初回 502 で失敗した場合 -> delete_at を維持したまま次分で再送
		const leaveAt = BASE_TIME + 4 * MINUTE_MS;
		discord.members.delete(`${GUILD_ID}:${USER_10M}`);
		let failPostOnce = true;
		discord.overrideNext = (method, url) => {
			if (method === 'POST' && url.endsWith('/messages') && failPostOnce) {
				failPostOnce = false;
				return new Response('Bad Gateway', { status: 502 });
			}
			return null;
		};

		await tick(env, leaveAt);
		expect(discord.postedMessages).toHaveLength(0);
		expect((await getRow(db, CHANNEL_10M, USER_10M))?.delete_at).toBe(leaveAt + 10 * MINUTE_MS);
		expect((await getRow(db, CHANNEL_10M, USER_10M))?.notice_message_id).toBeNull();

		// 翌分に同じ delete_at のタイムスタンプで予告メッセージが送信される
		await tick(env, leaveAt + MINUTE_MS);
		expect(discord.postedMessages).toHaveLength(1);
		expect(discord.postedMessages[0]?.body.content).toContain(
			`<t:${Math.floor((leaveAt + 10 * MINUTE_MS) / 1000)}:R>`,
		);

		// 削除時刻に権限不足 (403) だった場合 -> 10 分バックオフし、権限付与後に削除される
		let failDelete403 = true;
		discord.overrideNext = (method, url) => {
			if (method === 'DELETE' && url.endsWith(`/channels/${CHANNEL_10M}`) && failDelete403) {
				return new Response(JSON.stringify({ message: 'Missing Permissions', code: 50013 }), { status: 403 });
			}
			return null;
		};

		const dueAt = leaveAt + 10 * MINUTE_MS;
		await tick(env, dueAt);
		expect(discord.deletedChannels).toHaveLength(0);
		expect((await getRow(db, CHANNEL_10M, USER_10M))?.retry_after).toBe(dueAt + 10 * MINUTE_MS);

		// バックオフ中 (5 分後) は DELETE を連打しない
		discord.calls.length = 0;
		await tick(env, dueAt + 5 * MINUTE_MS);
		expect(discord.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);

		// 10 分経過後に権限が付与されていれば削除成功する
		failDelete403 = false;
		await tick(env, dueAt + 10 * MINUTE_MS);
		expect(discord.deletedChannels).toEqual([CHANNEL_10M]);
	});

	it('auto-creates table even on an unmigrated database', async () => {
		const discord = createDiscordMock();
		const unmigratedDb = createUnmigratedDb();

		discord.members.delete(`${GUILD_ID}:${USER_10M}`);
		await runAutoDeleteCron({
			db: unmigratedDb,
			rest: createRest('test-bot-token'),
			rulesRaw: `${USER_10M}:${CHANNEL_10M}:10m`,
			now: () => BASE_TIME,
		});
		expect(discord.postedMessages).toHaveLength(1);
	});
});

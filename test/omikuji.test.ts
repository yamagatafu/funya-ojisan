import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
	AllowedMentionsTypes,
	ApplicationCommandType,
	ComponentType,
	InteractionResponseType,
	InteractionType,
	MessageFlags,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { factory } from '../src/factory.ts';
import { omikujiHandlers } from '../src/handlers/omikuji.ts';
import { REMINDER_CRON } from '../src/handlers/reminder.ts';
import productionApp from '../src/index.ts';
import {
	drawOmikuji,
	etoOfYear,
	OMIKUJI_COMMAND_NAME,
	OMIKUJI_DRAW_BUTTON_ID,
	OMIKUJI_RANKS,
	OMIKUJI_SHARE_BUTTON_ID,
} from '../src/omikuji/fortune.ts';
import { jstToUtcMs } from '../src/reminder/date.ts';
import type { DbStatement, ReminderDb } from '../src/types.ts';
import { createTestDb } from './helpers/d1.ts';
import {
	APPLICATION_ID,
	baseInteractionFields,
	CHANNEL_ID,
	createApp,
	createEnv,
	createExecutionContext,
	createInteractionRequest,
	createMember,
	USER_ID,
} from './helpers/interaction.ts';

const NEW_YEAR_CHANNEL_ID = '1435596486422560788';
const NEW_YEAR_TEST_CHANNEL_ID = '1588163567008481412';
const SECOND_USER_ID = '300000000000000001';

interface InteractionResponseBody {
	type: number;
	data?: {
		content?: string;
		flags?: number;
		components?: {
			type: number;
			components: { type: number; custom_id?: string; label?: string }[];
		}[];
		allowed_mentions?: { parse?: string[] };
	};
}

function slashOmikujiInteraction(options: { userId?: string; dm?: boolean } = {}) {
	const userId = options.userId ?? USER_ID;
	if (options.dm) {
		return {
			id: '400000000000000099',
			application_id: APPLICATION_ID,
			token: 'interaction-token',
			version: 1,
			type: InteractionType.ApplicationCommand,
			user: {
				id: userId,
				username: 'dm-user',
				discriminator: '0000',
				avatar: null,
				global_name: null,
			},
			channel_id: CHANNEL_ID,
			data: {
				id: '710000000000000001',
				name: OMIKUJI_COMMAND_NAME,
				type: ApplicationCommandType.ChatInput,
			},
		};
	}
	return {
		...baseInteractionFields({ member: createMember({ userId }) }),
		type: InteractionType.ApplicationCommand,
		data: {
			id: '710000000000000001',
			name: OMIKUJI_COMMAND_NAME,
			type: ApplicationCommandType.ChatInput,
		},
	};
}

function buttonInteraction(customId: string, userId = USER_ID) {
	return {
		...baseInteractionFields({ member: createMember({ userId }) }),
		type: InteractionType.MessageComponent,
		message: { id: '500000000000000010', channel_id: CHANNEL_ID, content: '' },
		data: {
			component_type: ComponentType.Button,
			custom_id: customId,
		},
	};
}

/** マイグレーション未適用の空の SQLite DB (自動 CREATE TABLE IF NOT EXISTS の検証用) */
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

describe('omikuji & New Year greeting', () => {
	let fetchMock: MockInstance<typeof fetch>;
	let messageSeq = 0;

	beforeEach(() => {
		messageSeq = 0;
		vi.useFakeTimers({ toFake: ['Date'] });
		fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
			if (init?.method === 'POST') {
				messageSeq++;
				return Response.json({ id: `ny-msg-${messageSeq}` });
			}
			return Response.json({});
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('registers /omikuji slash command', () => {
		const commands: unknown = JSON.parse(JSON.stringify(factory.getCommands(omikujiHandlers)));
		expect(commands).toEqual([
			expect.objectContaining({
				name: OMIKUJI_COMMAND_NAME,
			}),
		]);
	});

	it('covers all 7 fortune ranks and computes eto accurately', () => {
		const seen = new Set<string>();
		for (let i = 0; i < 100; i++) {
			const ratio = i / 100;
			const result = drawOmikuji(() => ratio);
			seen.add(result.rank);
		}
		expect([...seen].sort()).toEqual([...OMIKUJI_RANKS].sort());
		expect(etoOfYear(2027)).toEqual({ kanji: '未', emoji: '🐑' });
		expect(etoOfYear(2028)).toEqual({ kanji: '申', emoji: '🐒' });
	});

	describe('New Year greeting cron (via production entrypoint)', () => {
		async function tick(app: typeof productionApp, env: ReturnType<typeof createEnv>, at: number) {
			vi.setSystemTime(at);
			const { ctx, flush } = createExecutionContext();
			await app.scheduled({ cron: REMINDER_CRON, scheduledTime: at, type: 'scheduled' } as never, env, ctx);
			await flush();
		}

		function postedMessages() {
			return fetchMock.mock.calls
				.filter(([, init]) => init?.method === 'POST')
				.map(([input, init]) => ({
					url: String(input),
					body: JSON.parse(String(init?.body)) as {
						content: string;
						nonce?: string;
						enforce_nonce?: boolean;
						allowed_mentions?: { parse?: string[] };
						components?: { components: { custom_id?: string; label?: string }[] }[];
					},
				}));
		}

		it('posts countdown at 23:59, posts New Year greeting once at JST 00:00 with @everyone and buttons, and does not duplicate', async () => {
			const warnSpy = vi.spyOn(console, 'warn');
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };

			// 2026-12-31 23:58 JST -> まだ何も送信しない
			await tick(productionApp, env, jstToUtcMs('2026-12-31', 23 * 60 + 58));
			expect(postedMessages()).toHaveLength(0);

			// 2026-12-31 23:59 JST -> カウントダウンのみ 1 回送信する
			await tick(productionApp, env, jstToUtcMs('2026-12-31', 23 * 60 + 59));
			expect(postedMessages()).toHaveLength(1);
			expect(postedMessages()[0]?.body.nonce).toBe('ny-cd-2027');

			// 2027-01-01 00:00 JST -> あけおめメッセージを 1 回だけ送信する
			await tick(productionApp, env, jstToUtcMs('2027-01-01', 0));
			expect(postedMessages()).toHaveLength(2);

			const posted = postedMessages()[1]!;
			expect(posted.url).toContain(`/channels/${NEW_YEAR_CHANNEL_ID}/messages`);
			expect(posted.body.content).toContain('@everyone');
			expect(posted.body.content).toContain('あけましておめでとうございます');
			expect(posted.body.content).toContain('2027年（未年🐑）');
			expect(posted.body.allowed_mentions).toEqual({ parse: [AllowedMentionsTypes.Everyone] });
			expect(posted.body.nonce).toBe('new-year-2027');
			expect(posted.body.enforce_nonce).toBe(true);
			expect(posted.body.components?.[0]?.components).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						custom_id: OMIKUJI_DRAW_BUTTON_ID,
						label: 'おみくじを引く',
					}),
					expect.objectContaining({
						custom_id: 'capsule_open;2027',
						label: 'タイムカプセルを封印する',
					}),
				]),
			);

			// 00:01 JST, 00:30 JST -> 二重送信しない
			await tick(productionApp, env, jstToUtcMs('2027-01-01', 1));
			await tick(productionApp, env, jstToUtcMs('2027-01-01', 30));
			expect(postedMessages()).toHaveLength(2);

			// 翌年 2028-01-01 00:00 JST -> 2028 年分として送信される
			await tick(productionApp, env, jstToUtcMs('2028-01-01', 0));
			expect(postedMessages()).toHaveLength(3);
			expect(postedMessages()[2]?.body.content).toContain('2028年（申年🐒）');
			expect(warnSpy).not.toHaveBeenCalled();
		});

		it('does not post outside the 00:00-00:59 JST window or when NEW_YEAR_CHANNEL_ID is unset', async () => {
			const db = createTestDb();
			const envWithChannel = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };
			await tick(productionApp, envWithChannel, jstToUtcMs('2027-01-01', 60));
			expect(postedMessages()).toHaveLength(0);

			const envWithoutChannel = createEnv(db);
			await tick(productionApp, envWithoutChannel, jstToUtcMs('2027-01-01', 0));
			expect(postedMessages()).toHaveLength(0);
		});

		it('posts the spoiler-free preflight test message once at 2026-12-31 21:45 JST without affecting the 00:00 New Year post', async () => {
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID, NEW_YEAR_TEST_CHANNEL_ID };

			// 21:44 JST -> まだ投稿しない
			await tick(productionApp, env, jstToUtcMs('2026-12-31', 21 * 60 + 44));
			expect(postedMessages()).toHaveLength(0);

			// 21:45 JST -> テストチャンネルにネタバレなしメッセージを 1 回だけ投稿
			await tick(productionApp, env, jstToUtcMs('2026-12-31', 21 * 60 + 45));
			expect(postedMessages()).toHaveLength(1);
			expect(postedMessages()[0]?.url).toContain(`/channels/${NEW_YEAR_TEST_CHANNEL_ID}/messages`);
			expect(postedMessages()[0]?.body.content).toBe('🔧 定期実行ジョブの動作確認テストです（21:45）');
			expect(postedMessages()[0]?.body.content).not.toContain('あけまして');
			expect(postedMessages()[0]?.body.content).not.toContain('おみくじ');
			expect(postedMessages()[0]?.body.allowed_mentions).toEqual({ parse: [] });

			// 21:46 JST -> 二重投稿しない
			await tick(productionApp, env, jstToUtcMs('2026-12-31', 21 * 60 + 46));
			expect(postedMessages()).toHaveLength(1);

			// そのまま 00:00 JST になると本番チャンネルにあけおめメッセージが投稿される
			await tick(productionApp, env, jstToUtcMs('2027-01-01', 0));
			expect(postedMessages()).toHaveLength(2);
			expect(postedMessages()[1]?.url).toContain(`/channels/${NEW_YEAR_CHANNEL_ID}/messages`);
			expect(postedMessages()[1]?.body.content).toContain('あけましておめでとうございます');
		});

		it('retries on the next minute tick after a transient Discord error and stops on permanent 4xx error', async () => {
			const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };

			// 00:00 JST で 502 エラー -> 00:01 JST で再試行して成功
			fetchMock.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));
			await tick(productionApp, env, jstToUtcMs('2027-01-01', 0));
			await tick(productionApp, env, jstToUtcMs('2027-01-01', 1));
			expect(postedMessages()).toHaveLength(2);

			// 2028 年で 403 恒久エラー -> 再試行しない
			fetchMock.mockResolvedValueOnce(new Response('{"message":"Missing Access"}', { status: 403 }));
			await tick(productionApp, env, jstToUtcMs('2028-01-01', 0));
			await tick(productionApp, env, jstToUtcMs('2028-01-01', 1));
			expect(postedMessages()).toHaveLength(3);
			expect(consoleErrorSpy).toHaveBeenCalled();
		});

		it('auto-creates tables even when migrations have not been manually applied yet', async () => {
			const unmigratedDb = createUnmigratedDb();
			const app = createApp(omikujiHandlers);
			vi.setSystemTime(jstToUtcMs('2027-01-01', 0));

			const { ctx } = createExecutionContext();
			const res = await app.fetch(
				createInteractionRequest(buttonInteraction(OMIKUJI_DRAW_BUTTON_ID)),
				createEnv(unmigratedDb),
				ctx,
			);
			const body = (await res.json()) as InteractionResponseBody;
			expect(body.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(body.data?.content).toContain('おみくじ結果（2027/01/01）');
		});
	});

	describe('drawing and sharing omikuji', () => {
		async function send(
			app: ReturnType<typeof createApp>,
			env: ReturnType<typeof createEnv>,
			interaction: Record<string, unknown>,
		): Promise<InteractionResponseBody> {
			const { ctx, flush } = createExecutionContext();
			const res = await app.fetch(createInteractionRequest(interaction), env, ctx);
			await flush();
			expect(res.status).toBe(200);
			return (await res.json()) as InteractionResponseBody;
		}

		it('draws once per JST day ephemerally, returns the same result on same-day redraw, and allows redraw next day', async () => {
			const db = createTestDb();
			const env = createEnv(db);
			const app = createApp(omikujiHandlers);

			vi.setSystemTime(jstToUtcMs('2027-01-01', 0));
			vi.spyOn(Math, 'random').mockReturnValue(0.01); // 大吉

			// 1 回目 (ボタンから)
			const first = await send(app, env, buttonInteraction(OMIKUJI_DRAW_BUTTON_ID));
			expect(first.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(first.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(first.data?.content).toContain('おみくじ結果（2027/01/01）');
			expect(first.data?.content).toContain('【大吉】');
			expect(first.data?.content).not.toContain('本日すでに引いた結果を表示しています');
			expect(first.data?.components?.[0]?.components[0]?.custom_id).toBe(`${OMIKUJI_SHARE_BUTTON_ID};2027-01-01`);

			// 同日の 2 回目 (/omikuji コマンドから、乱数が大凶に変わっても朝の大吉のまま返る)
			vi.spyOn(Math, 'random').mockReturnValue(0.99);
			vi.setSystemTime(jstToUtcMs('2027-01-01', 23 * 60 + 59));
			const second = await send(app, env, slashOmikujiInteraction());
			expect(second.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(second.data?.content).toContain('【大吉】');
			expect(second.data?.content).toContain('本日すでに引いた結果を表示しています');

			// 別ユーザーは同日でも自分の結果 (大凶) を引ける
			const otherUser = await send(app, env, slashOmikujiInteraction({ userId: SECOND_USER_ID }));
			expect(otherUser.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(otherUser.data?.content).toContain('【大凶】');
			expect(otherUser.data?.content).not.toContain('本日すでに引いた結果を表示しています');

			// 翌日 (2027-01-02 00:00 JST) になると新しく引き直せる
			vi.setSystemTime(jstToUtcMs('2027-01-02', 0));
			const nextDay = await send(app, env, buttonInteraction(OMIKUJI_DRAW_BUTTON_ID));
			expect(nextDay.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(nextDay.data?.content).toContain('おみくじ結果（2027/01/02）');
			expect(nextDay.data?.content).toContain('【大凶】');
			expect(nextDay.data?.content).not.toContain('本日すでに引いた結果を表示しています');
		});

		it('shares the result publicly once per day and blocks duplicate shares', async () => {
			const db = createTestDb();
			const env = createEnv(db);
			const app = createApp(omikujiHandlers);

			vi.setSystemTime(jstToUtcMs('2027-01-01', 10));
			vi.spyOn(Math, 'random').mockReturnValue(0.05); // 大吉

			await send(app, env, slashOmikujiInteraction());

			// 「結果を共有する」ボタンを押すと公開メッセージとして投稿される (メンション通知は飛ばさない)
			const shared = await send(app, env, buttonInteraction(`${OMIKUJI_SHARE_BUTTON_ID};2027-01-01`));
			expect(shared.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(shared.data?.flags).toBeUndefined();
			expect(shared.data?.allowed_mentions).toEqual({ parse: [] });
			expect(shared.data?.content).toContain(`<@${USER_ID}> さんのおみくじ結果（2027/01/01）`);
			expect(shared.data?.content).toContain('【大吉】');

			// 2 回目の共有ボタン押下は Ephemeral で拒否し、チャンネルを荒らさない
			const duplicateShare = await send(app, env, buttonInteraction(`${OMIKUJI_SHARE_BUTTON_ID};2027-01-01`));
			expect(duplicateShare.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(duplicateShare.data?.content).toContain('すでに共有済み');

			// 共有後に再度おみくじを表示すると共有ボタンが外れている
			const redrawAfterShare = await send(app, env, slashOmikujiInteraction());
			expect(redrawAfterShare.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(redrawAfterShare.data?.components).toEqual([]);
			expect(redrawAfterShare.data?.content).toContain('本日の結果は共有済みです');
		});

		it('supports DM interactions and handles invalid share button payloads gracefully', async () => {
			const db = createTestDb();
			const env = createEnv(db);
			const app = createApp(omikujiHandlers);

			vi.setSystemTime(jstToUtcMs('2027-01-01', 0));
			const dmDraw = await send(app, env, slashOmikujiInteraction({ dm: true }));
			expect(dmDraw.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(dmDraw.data?.content).toContain('おみくじ結果（2027/01/01）');

			const notDrawnShare = await send(
				app,
				env,
				buttonInteraction(`${OMIKUJI_SHARE_BUTTON_ID};2027-01-05`, SECOND_USER_ID),
			);
			expect(notDrawnShare.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(notDrawnShare.data?.content).toContain('結果が見つかりませんでした');

			const invalidShare = await send(app, env, buttonInteraction(`${OMIKUJI_SHARE_BUTTON_ID};invalid`));
			expect(invalidShare.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(invalidShare.data?.content).toContain('無効です');
		});
	});
});

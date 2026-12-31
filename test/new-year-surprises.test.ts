import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
	AllowedMentionsTypes,
	ComponentType,
	InteractionResponseType,
	InteractionType,
	MessageFlags,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { omikujiHandlers } from '../src/handlers/omikuji.ts';
import { REMINDER_CRON } from '../src/handlers/reminder.ts';
import productionApp from '../src/index.ts';
import {
	SUNRISE_PRAY_BUTTON_ID,
	TIME_CAPSULE_CONTENT_INPUT_ID,
	TIME_CAPSULE_MODAL_ID,
	TIME_CAPSULE_OPEN_BUTTON_ID,
} from '../src/omikuji/surprises.ts';
import { jstToUtcMs } from '../src/reminder/date.ts';
import type { DbStatement, ReminderDb } from '../src/types.ts';
import { createTestDb } from './helpers/d1.ts';
import {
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
const SECOND_USER_ID = '300000000000000001';
const THIRD_USER_ID = '300000000000000002';

interface InteractionResponseBody {
	type: number;
	data?: {
		custom_id?: string;
		title?: string;
		content?: string;
		flags?: number;
		components?: {
			type: number;
			components: { type: number; custom_id?: string; label?: string }[];
		}[];
		allowed_mentions?: { parse?: string[]; users?: string[] };
	};
}

function buttonInteraction(customId: string, options: { userId?: string; messageContent?: string } = {}) {
	return {
		...baseInteractionFields({ member: createMember({ userId: options.userId ?? USER_ID }) }),
		type: InteractionType.MessageComponent,
		message: {
			id: '500000000000000010',
			channel_id: CHANNEL_ID,
			content: options.messageContent ?? '',
		},
		data: {
			component_type: ComponentType.Button,
			custom_id: customId,
		},
	};
}

function modalSubmitInteraction(customId: string, content: string, userId = USER_ID) {
	return {
		...baseInteractionFields({ member: createMember({ userId }) }),
		type: InteractionType.ModalSubmit,
		data: {
			custom_id: customId,
			components: [
				{
					type: ComponentType.ActionRow,
					components: [
						{
							type: ComponentType.TextInput,
							custom_id: TIME_CAPSULE_CONTENT_INPUT_ID,
							value: content,
						},
					],
				},
			],
		},
	};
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

describe('New Year surprises (countdown, first sunrise, sealed time capsule)', () => {
	let fetchMock: MockInstance<typeof fetch>;
	let messageSeq = 0;

	beforeEach(() => {
		messageSeq = 0;
		vi.useFakeTimers({ toFake: ['Date'] });
		fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
			if (init?.method === 'POST') {
				messageSeq++;
				return Response.json({ id: `surprise-msg-${messageSeq}` });
			}
			return Response.json({});
		});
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

	function restCalls(method: 'POST' | 'PATCH') {
		return fetchMock.mock.calls
			.filter(([, init]) => init?.method === method)
			.map(([input, init]) => ({
				url: String(input),
				body: JSON.parse(String(init?.body)) as {
					content: string;
					nonce?: string;
					enforce_nonce?: boolean;
					allowed_mentions?: { parse?: string[]; users?: string[] };
					components?: { components: { custom_id?: string; label?: string }[] }[];
				},
			}));
	}

	describe('23:59 guerrilla countdown', () => {
		it('posts once at 23:59 JST with @everyone and Discord live timestamps, and never fires after midnight', async () => {
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };

			// 23:58 JST -> 送信しない
			await tick(env, jstToUtcMs('2026-12-31', 23 * 60 + 58));
			expect(restCalls('POST')).toHaveLength(0);

			// 23:59 JST -> @everyone と <t:1798729200:R> 付きで送信
			await tick(env, jstToUtcMs('2026-12-31', 23 * 60 + 59));
			const posts = restCalls('POST');
			expect(posts).toHaveLength(1);
			const midnightUnixSec = Math.floor(jstToUtcMs('2027-01-01', 0) / 1000);
			expect(posts[0]?.url).toContain(`/channels/${NEW_YEAR_CHANNEL_ID}/messages`);
			expect(posts[0]?.body.content).toContain('@everyone');
			expect(posts[0]?.body.content).toContain('2026年');
			expect(posts[0]?.body.content).toContain('2027年（未年🐑）');
			expect(posts[0]?.body.content).toContain(`<t:${midnightUnixSec}:R>`);
			expect(posts[0]?.body.content).toContain(`<t:${midnightUnixSec}:T>`);
			expect(posts[0]?.body.allowed_mentions).toEqual({ parse: [AllowedMentionsTypes.Everyone] });
			expect(posts[0]?.body.nonce).toBe('ny-cd-2027');

			// 同じ 23:59 分内に再実行されても二重送信しない
			await tick(env, jstToUtcMs('2026-12-31', 23 * 60 + 59) + 30_000);
			expect(restCalls('POST')).toHaveLength(1);
		});
	});

	describe('first sunrise guerrilla event (06:50 - 07:30 JST)', () => {
		it('appears at 06:50, engraves worshippers in real time, rejects duplicates, and auto-closes at 07:30', async () => {
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };
			const app = createApp(omikujiHandlers);

			// 06:49 JST -> まだ出現しない
			await tick(env, jstToUtcMs('2027-01-01', 6 * 60 + 49));
			expect(restCalls('POST')).toHaveLength(0);

			// 06:50 JST -> メンションなしでゲリラ出現
			await tick(env, jstToUtcMs('2027-01-01', 6 * 60 + 50));
			expect(restCalls('POST')).toHaveLength(1);
			const sunrisePost = restCalls('POST')[0]!;
			expect(sunrisePost.body.allowed_mentions).toEqual({ parse: [] });
			expect(sunrisePost.body.content).toContain('2027年の初日の出');
			expect(sunrisePost.body.content).toContain('初日の出 参拝者（0名）');
			expect(sunrisePost.body.components?.[0]?.components[0]).toEqual(
				expect.objectContaining({
					custom_id: `${SUNRISE_PRAY_BUTTON_ID};2027`,
					label: '初日の出を拝む',
				}),
			);

			// 06:51 JST -> 二重投稿しない
			await tick(env, jstToUtcMs('2027-01-01', 6 * 60 + 51));
			expect(restCalls('POST')).toHaveLength(1);

			// 1人目が参拝ボタンを押す -> メッセージがその場で更新され名前が刻まれる
			vi.setSystemTime(jstToUtcMs('2027-01-01', 6 * 60 + 52));
			const firstPray = await send(
				app,
				env,
				buttonInteraction(`${SUNRISE_PRAY_BUTTON_ID};2027`, {
					userId: USER_ID,
					messageContent: sunrisePost.body.content,
				}),
			);
			expect(firstPray.type).toBe(InteractionResponseType.UpdateMessage);
			expect(firstPray.data?.content).toContain('初日の出 参拝者（1名）');
			expect(firstPray.data?.content).toContain(`<@${USER_ID}>`);
			expect(firstPray.data?.components).toHaveLength(1);

			// 1人目がもう一度押す（すでに刻印済み） -> Ephemeral で案内しチャンネルは荒らさない
			const duplicatePray = await send(
				app,
				env,
				buttonInteraction(`${SUNRISE_PRAY_BUTTON_ID};2027`, {
					userId: USER_ID,
					messageContent: firstPray.data?.content ?? '',
				}),
			);
			expect(duplicatePray.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(duplicatePray.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(duplicatePray.data?.content).toContain('すでに今年の初日の出を参拝済み');

			// 2人目が参拝ボタンを押す -> 参拝順に 2 名とも刻まれる
			vi.setSystemTime(jstToUtcMs('2027-01-01', 7 * 60 + 10));
			const secondPray = await send(
				app,
				env,
				buttonInteraction(`${SUNRISE_PRAY_BUTTON_ID};2027`, {
					userId: SECOND_USER_ID,
					messageContent: firstPray.data?.content ?? '',
				}),
			);
			expect(secondPray.type).toBe(InteractionResponseType.UpdateMessage);
			expect(secondPray.data?.content).toContain('初日の出 参拝者（2名）');
			expect(secondPray.data?.content).toContain(`<@${USER_ID}>、<@${SECOND_USER_ID}>`);

			// 07:30 JST Cron -> 自動でボタンが外れ、受付終了表示に切り替わる
			await tick(env, jstToUtcMs('2027-01-01', 7 * 60 + 30));
			const patches = restCalls('PATCH');
			expect(patches).toHaveLength(1);
			expect(patches[0]?.url).toContain(`/channels/${NEW_YEAR_CHANNEL_ID}/messages/surprise-msg-1`);
			expect(patches[0]?.body.components).toEqual([]);
			expect(patches[0]?.body.content).toContain('初日の出 参拝者（2名）');
			expect(patches[0]?.body.content).toContain(`<@${USER_ID}>、<@${SECOND_USER_ID}>`);
			expect(patches[0]?.body.content).toContain('07:30 をもって初日の出の参拝受付は終了しました');

			// 07:31 JST -> 二重 PATCH しない
			await tick(env, jstToUtcMs('2027-01-01', 7 * 60 + 31));
			expect(restCalls('PATCH')).toHaveLength(1);
		});

		it('closes immediately via REST and replies ephemerally if clicked after 07:30 before Cron runs', async () => {
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };
			const app = createApp(omikujiHandlers);

			await tick(env, jstToUtcMs('2027-01-01', 6 * 60 + 50));

			// Cron が動く前の 07:30:01 にボタンが押された場合
			vi.setSystemTime(jstToUtcMs('2027-01-01', 7 * 60 + 30) + 1_000);
			const lateClick = await send(app, env, buttonInteraction(`${SUNRISE_PRAY_BUTTON_ID};2027`));
			expect(lateClick.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(lateClick.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(lateClick.data?.content).toContain('07:30 で終了しました');

			// メッセージのボタンも即座に閉じられ、参拝者0名の専用メッセージになる
			const patches = restCalls('PATCH');
			expect(patches).toHaveLength(1);
			expect(patches[0]?.body.components).toEqual([]);
			expect(patches[0]?.body.content).toContain('みんなぐっすり');
		});
	});

	describe('sealed time capsule (Jan 1-3 reception -> Dec 31 21:00 unseal)', () => {
		it('does NOT post anything on 2026-12-31 21:00-21:59 when 0 capsules exist for 2026', async () => {
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };

			await tick(env, jstToUtcMs('2026-12-31', 21 * 60));
			await tick(env, jstToUtcMs('2026-12-31', 21 * 60 + 50));
			expect(restCalls('POST')).toHaveLength(0);
		});

		it('seals strictly once per user during Jan 1-3 without leaking content, rejects after Jan 3, and unseals on Dec 31 21:00', async () => {
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };
			const app = createApp(omikujiHandlers);

			// 2027-01-01 00:05 JST -> ボタン押下でモーダルが開く
			vi.setSystemTime(jstToUtcMs('2027-01-01', 5));
			const openModal = await send(app, env, buttonInteraction(`${TIME_CAPSULE_OPEN_BUTTON_ID};2027`));
			expect(openModal.type).toBe(InteractionResponseType.Modal);
			expect(openModal.data?.custom_id).toBe(`${TIME_CAPSULE_MODAL_ID};2027`);

			// モーダル送信 -> 本文は一切表示せず「〇〇さんが封印しました（現在 1個）」と公開通知する
			const secretResolution = 'フルマラソン完走する！ @everyone も頑張れ！';
			const sealed1 = await send(
				app,
				env,
				modalSubmitInteraction(`${TIME_CAPSULE_MODAL_ID};2027`, secretResolution, USER_ID),
			);
			expect(sealed1.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(sealed1.data?.flags).toBeUndefined();
			expect(sealed1.data?.allowed_mentions).toEqual({ parse: [] });
			expect(sealed1.data?.content).toContain(`<@${USER_ID}> さんが **2027年のタイムカプセル** を封印しました`);
			expect(sealed1.data?.content).toContain('現在 **1個** 封印中');
			expect(sealed1.data?.content).not.toContain('フルマラソン');

			// 同じ人がもう一度ボタンを押してもモーダルは開かず、閲覧・変更不可の案内が返る
			const reopenAttempt = await send(app, env, buttonInteraction(`${TIME_CAPSULE_OPEN_BUTTON_ID};2027`));
			expect(reopenAttempt.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(reopenAttempt.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(reopenAttempt.data?.content).toContain('すでに封印されています');
			expect(reopenAttempt.data?.content).not.toContain('フルマラソン');

			// モーダルを直接二重送信しても上書きされない
			const duplicateSubmit = await send(
				app,
				env,
				modalSubmitInteraction(`${TIME_CAPSULE_MODAL_ID};2027`, '書き換えたい', USER_ID),
			);
			expect(duplicateSubmit.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(duplicateSubmit.data?.content).toContain('すでに封印されています');

			// 2人目が三が日ギリギリ (2027-01-03 23:59 JST) に封印 -> 成功 (現在 2個)
			vi.setSystemTime(jstToUtcMs('2027-01-03', 23 * 60 + 59));
			const sealed2 = await send(
				app,
				env,
				modalSubmitInteraction(`${TIME_CAPSULE_MODAL_ID};2027`, '年末までに引っ越す！', SECOND_USER_ID),
			);
			expect(sealed2.data?.flags).toBeUndefined();
			expect(sealed2.data?.content).toContain('現在 **2個** 封印中');

			// 三が日終了後 (2027-01-04 00:00 JST) は新規受付を締め切る
			vi.setSystemTime(jstToUtcMs('2027-01-04', 0));
			const expiredButton = await send(
				app,
				env,
				buttonInteraction(`${TIME_CAPSULE_OPEN_BUTTON_ID};2027`, { userId: THIRD_USER_ID }),
			);
			expect(expiredButton.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(expiredButton.data?.content).toContain('終了しました');
			expect(expiredButton.data?.content).toContain('現在 **2個**');

			const expiredModal = await send(
				app,
				env,
				modalSubmitInteraction(`${TIME_CAPSULE_MODAL_ID};2027`, '遅刻投稿', THIRD_USER_ID),
			);
			expect(expiredModal.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(expiredModal.data?.content).toContain('過ぎたため封印できませんでした');

			// 大晦日 20:59 JST -> まだ開封されない
			await tick(env, jstToUtcMs('2027-12-31', 20 * 60 + 59));
			expect(restCalls('POST')).toHaveLength(0);

			// 大晦日 21:00 JST -> 一斉開封！元の本文が表示され、投稿者のみメンション（本文内の @everyone は無効化）
			await tick(env, jstToUtcMs('2027-12-31', 21 * 60));
			const unsealPosts = restCalls('POST');
			expect(unsealPosts).toHaveLength(1);
			expect(unsealPosts[0]?.url).toContain(`/channels/${NEW_YEAR_CHANNEL_ID}/messages`);
			expect(unsealPosts[0]?.body.content).toContain('2027年 タイムカプセル」（全 2 通）の封印が解かれました');
			expect(unsealPosts[0]?.body.content).toContain('フルマラソン完走する！ @everyone も頑張れ！');
			expect(unsealPosts[0]?.body.content).toContain('年末までに引っ越す！');
			expect(unsealPosts[0]?.body.content).not.toContain('書き換えたい');
			expect(unsealPosts[0]?.body.allowed_mentions).toEqual({
				users: [USER_ID, SECOND_USER_ID],
			});

			// 21:01 JST -> 二重開封しない
			await tick(env, jstToUtcMs('2027-12-31', 21 * 60 + 1));
			expect(restCalls('POST')).toHaveLength(1);
		});

		it('splits many capsules across multiple <2000-char messages and resumes cleanly from unsent chunks on retry', async () => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const db = createTestDb();
			const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };
			const app = createApp(omikujiHandlers);

			vi.setSystemTime(jstToUtcMs('2027-01-02', 12 * 60));
			for (let i = 0; i < 6; i++) {
				const uid = `30000000000000010${i}`;
				const longText = `カプセル#${i + 1}: ${'あ'.repeat(450)}`;
				const res = await send(
					app,
					env,
					modalSubmitInteraction(`${TIME_CAPSULE_MODAL_ID};2027`, longText, uid),
				);
				expect(res.data?.flags).toBeUndefined();
			}

			// 1チャンク目は成功、2チャンク目で一時的な 502 エラーを発生させる
			let postAttempt = 0;
			fetchMock.mockImplementation(async (_input, init) => {
				if (init?.method === 'POST') {
					postAttempt++;
					if (postAttempt === 2) {
						return new Response('Bad Gateway', { status: 502 });
					}
					return Response.json({ id: `chunk-msg-${postAttempt}` });
				}
				return Response.json({});
			});

			await tick(env, jstToUtcMs('2027-12-31', 21 * 60));
			// 次の分 (21:01) にリトライして残りのチャンクのみ送信される
			await tick(env, jstToUtcMs('2027-12-31', 21 * 60 + 1));

			// 成功した POST のみ抽出 (2回目の 502 失敗分を除く)
			const allPosts = restCalls('POST');
			for (const post of allPosts) {
				expect(post.body.content.length).toBeLessThanOrEqual(2000);
			}
			// カプセル#1 は最初の1回だけ送信され、リトライ時に重複送信されない
			const capsule1Appearances = allPosts.filter((p) => p.body.content.includes('カプセル#1:')).length;
			expect(capsule1Appearances).toBe(1);
			// カプセル#6 まで全件が開封されている
			expect(allPosts.some((p) => p.body.content.includes('カプセル#6:'))).toBe(true);
		});

		it('works on an unmigrated DB by auto-creating tables idempotently', async () => {
			const unmigratedDb = createUnmigratedDb();
			const env = createEnv(unmigratedDb);
			const app = createApp(omikujiHandlers);

			vi.setSystemTime(jstToUtcMs('2027-01-01', 10));
			const modalRes = await send(app, env, buttonInteraction(`${TIME_CAPSULE_OPEN_BUTTON_ID};2027`));
			expect(modalRes.type).toBe(InteractionResponseType.Modal);

			const submitRes = await send(
				app,
				env,
				modalSubmitInteraction(`${TIME_CAPSULE_MODAL_ID};2027`, '未マイグレーション環境テスト'),
			);
			expect(submitRes.data?.content).toContain('封印しました');
		});
	});
});

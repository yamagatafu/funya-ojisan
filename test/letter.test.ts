import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	ComponentType,
	InteractionResponseType,
	InteractionType,
	MessageFlags,
	PermissionFlagsBits,
} from 'discord-api-types/v10';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { factory } from '../src/factory.ts';
import { letterHandlers } from '../src/handlers/letter.ts';
import { REMINDER_CRON } from '../src/handlers/reminder.ts';
import productionApp from '../src/index.ts';
import {
	DEFAULT_RECIPIENT_ID,
	LETTER_COMMAND_NAME,
	LETTER_CONTENT_INPUT_ID,
	LETTER_MODAL_ID,
	LETTER_OPEN_BUTTON_ID,
} from '../src/omikuji/letter.ts';
import { jstToUtcMs } from '../src/reminder/date.ts';
import { createTestDb } from './helpers/d1.ts';
import {
	baseInteractionFields,
	CHANNEL_ID,
	createApp,
	createEnv,
	createExecutionContext,
	createInteractionRequest,
	createMember,
	MEMBER_PERMISSIONS,
} from './helpers/interaction.ts';

const ADMIN_ID = '310000000000000001';
const OTHER_ADMIN_ID = '310000000000000002';
const ALICE_ID = '320000000000000001';
const BOB_ID = '320000000000000002';
const BOT_USER_ID = '320000000000000099';
const NEW_YEAR_CHANNEL_ID = '1435596486422560788';
const ADMIN_PERMISSIONS = String(BigInt(MEMBER_PERMISSIONS) | PermissionFlagsBits.Administrator);

interface InteractionResponseBody {
	type: number;
	data?: {
		content?: string;
		flags?: number;
		custom_id?: string;
		title?: string;
		components?: {
			type: number;
			components: { type: number; custom_id?: string; value?: string; label?: string }[];
		}[];
	};
}

function letterSubcommandInteraction(params: {
	subcommand: 'set' | 'default' | 'list' | 'preview' | 'test-dm' | 'delete';
	callerId?: string;
	permissions?: string;
	targetUserId?: string;
	targetIsBot?: boolean;
}) {
	const subOptions = params.targetUserId
		? [{ name: 'user', type: ApplicationCommandOptionType.User, value: params.targetUserId }]
		: [];
	const resolved = params.targetUserId
		? {
				users: {
					[params.targetUserId]: {
						id: params.targetUserId,
						username: 'member',
						discriminator: '0000',
						avatar: null,
						global_name: 'テストメンバー',
						...(params.targetIsBot ? { bot: true } : {}),
					},
				},
			}
		: undefined;

	return {
		...baseInteractionFields({
			member: createMember({
				userId: params.callerId ?? ADMIN_ID,
				permissions: params.permissions ?? ADMIN_PERMISSIONS,
			}),
		}),
		type: InteractionType.ApplicationCommand,
		data: {
			id: '720000000000000001',
			name: LETTER_COMMAND_NAME,
			type: ApplicationCommandType.ChatInput,
			options: [
				{
					name: params.subcommand,
					type: ApplicationCommandOptionType.Subcommand,
					options: subOptions,
				},
			],
			...(resolved ? { resolved } : {}),
		},
	};
}

function letterModalInteraction(params: {
	customId: string;
	content: string;
	callerId?: string;
	permissions?: string;
}) {
	return {
		...baseInteractionFields({
			member: createMember({
				userId: params.callerId ?? ADMIN_ID,
				permissions: params.permissions ?? ADMIN_PERMISSIONS,
			}),
		}),
		type: InteractionType.ModalSubmit,
		data: {
			custom_id: params.customId,
			components: [
				{
					type: ComponentType.ActionRow,
					components: [
						{
							type: ComponentType.TextInput,
							custom_id: LETTER_CONTENT_INPUT_ID,
							value: params.content,
						},
					],
				},
			],
		},
	};
}

function openLetterButtonInteraction(year: number, userId: string) {
	return {
		...baseInteractionFields({
			member: createMember({ userId }),
		}),
		type: InteractionType.MessageComponent,
		message: { id: '500000000000000088', channel_id: CHANNEL_ID, content: '' },
		data: {
			component_type: ComponentType.Button,
			custom_id: `${LETTER_OPEN_BUTTON_ID};${year}`,
		},
	};
}

describe('New Year personal & default letters', () => {
	let fetchMock: MockInstance<typeof fetch>;
	/** DM 送信を拒否するユーザー ID の集合 (エラー 50007 の再現用) */
	let dmBlockedUsers: Set<string>;
	let dmChannelToRecipient: Map<string, string>;

	beforeEach(() => {
		dmBlockedUsers = new Set();
		dmChannelToRecipient = new Map();
		vi.useFakeTimers({ toFake: ['Date'] });

		fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			if (init?.method === 'POST' && url.endsWith('/users/@me/channels')) {
				const parsed = JSON.parse(String(init.body)) as { recipient_id: string };
				const dmChannelId = `dm-${parsed.recipient_id}`;
				dmChannelToRecipient.set(dmChannelId, parsed.recipient_id);
				return Response.json({ id: dmChannelId });
			}
			if (init?.method === 'POST' && url.includes('/channels/dm-')) {
				const match = /\/channels\/(dm-[^/]+)\/messages/.exec(url);
				const recipientId = match ? dmChannelToRecipient.get(match[1]!) : undefined;
				if (recipientId && dmBlockedUsers.has(recipientId)) {
					return new Response('{"message":"Cannot send messages to this user","code":50007}', {
						status: 403,
					});
				}
				return Response.json({ id: 'dm-msg-1' });
			}
			if (init?.method === 'POST' || init?.method === 'PATCH') {
				return Response.json({ id: 'msg-1' });
			}
			return Response.json({});
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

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

	function sentCalls() {
		return fetchMock.mock.calls.map(([input, init]) => ({
			url: String(input),
			method: init?.method ?? 'GET',
			body: init?.body ? (JSON.parse(String(init.body)) as { content?: string }) : {},
		}));
	}

	it('registers /letter slash command', () => {
		const commands: unknown = JSON.parse(JSON.stringify(factory.getCommands(letterHandlers)));
		expect(commands).toEqual([
			expect.objectContaining({
				name: LETTER_COMMAND_NAME,
			}),
		]);
	});

	it('allows admin on Dec 31 to register 2027 personal & default letters, preview, test-dm, list, and delete', async () => {
		const db = createTestDb();
		const env = createEnv(db);
		const app = createApp(letterHandlers);

		// 大晦日 2026-12-31 22:00 JST に実行 -> 2027 年分として登録されること
		vi.setSystemTime(jstToUtcMs('2026-12-31', 22 * 60));

		// 一般メンバーは拒否
		const nonAdmin = await send(
			app,
			env,
			letterSubcommandInteraction({
				subcommand: 'list',
				callerId: ALICE_ID,
				permissions: MEMBER_PERMISSIONS,
			}),
		);
		expect(nonAdmin.data?.flags).toBe(MessageFlags.Ephemeral);
		expect(nonAdmin.data?.content).toContain('管理者のみ');

		// Bot ユーザーへの個別設定は拒否
		const botTarget = await send(
			app,
			env,
			letterSubcommandInteraction({
				subcommand: 'set',
				targetUserId: BOT_USER_ID,
				targetIsBot: true,
			}),
		);
		expect(botTarget.data?.content).toContain('Bot ユーザー');

		// Alice 宛て個別メッセージのモーダルを開く -> 保存
		const openAliceModal = await send(
			app,
			env,
			letterSubcommandInteraction({ subcommand: 'set', targetUserId: ALICE_ID }),
		);
		expect(openAliceModal.type).toBe(InteractionResponseType.Modal);
		expect(openAliceModal.data?.custom_id).toBe(`${LETTER_MODAL_ID};2027:${ALICE_ID}`);

		const savedAlice = await send(
			app,
			env,
			letterModalInteraction({
				customId: `${LETTER_MODAL_ID};2027:${ALICE_ID}`,
				content: 'Aliceさん、昨年はたくさん遊んでくれてありがとう！今年もよろしく！',
			}),
		);
		expect(savedAlice.data?.content).toContain('保存しました');

		// 再度 /letter set を開くと既存文面がプリフィルされている
		const reopenAliceModal = await send(
			app,
			env,
			letterSubcommandInteraction({ subcommand: 'set', targetUserId: ALICE_ID }),
		);
		expect(reopenAliceModal.data?.components?.[0]?.components[0]?.value).toContain('Aliceさん');

		// 全員向け共通メッセージの登録
		const openDefaultModal = await send(app, env, letterSubcommandInteraction({ subcommand: 'default' }));
		expect(openDefaultModal.data?.custom_id).toBe(`${LETTER_MODAL_ID};2027:${DEFAULT_RECIPIENT_ID}`);
		await send(
			app,
			env,
			letterModalInteraction({
				customId: `${LETTER_MODAL_ID};2027:${DEFAULT_RECIPIENT_ID}`,
				content: 'あけましておめでとう！2027年もみんなで楽しく過ごしましょう！',
			}),
		);

		// 別の管理者は覗き見・上書きできない (ネタバレ防止)
		const otherAdminList = await send(
			app,
			env,
			letterSubcommandInteraction({ subcommand: 'list', callerId: OTHER_ADMIN_ID }),
		);
		expect(otherAdminList.data?.content).toContain('個別メッセージ**: 0件');
		expect(otherAdminList.data?.content).toContain('未設定');

		const otherAdminPeek = await send(
			app,
			env,
			letterSubcommandInteraction({
				subcommand: 'preview',
				callerId: OTHER_ADMIN_ID,
				targetUserId: ALICE_ID,
			}),
		);
		expect(otherAdminPeek.data?.content).toContain('他の管理者が登録したメッセージ');

		// 登録本人の一覧・プレビュー・自分への test-dm
		const listRes = await send(app, env, letterSubcommandInteraction({ subcommand: 'list' }));
		expect(listRes.data?.content).toContain('設定済み');
		expect(listRes.data?.content).toContain(`<@${ALICE_ID}>`);

		const bobPreview = await send(
			app,
			env,
			letterSubcommandInteraction({ subcommand: 'preview', targetUserId: BOB_ID }),
		);
		expect(bobPreview.data?.content).toContain('個別未登録のため **共通メッセージ** が届きます');
		expect(bobPreview.data?.content).toContain('みんなで楽しく過ごしましょう');

		fetchMock.mockClear();
		const testDm = await send(
			app,
			env,
			letterSubcommandInteraction({ subcommand: 'test-dm', targetUserId: ALICE_ID }),
		);
		expect(testDm.type).toBe(InteractionResponseType.DeferredChannelMessageWithSource);
		// テスト DM は Alice ではなく ADMIN_ID の DM チャンネルにだけ送られる
		const dmPosts = sentCalls().filter((call) => call.method === 'POST' && call.url.includes('/channels/dm-'));
		expect(dmPosts).toHaveLength(1);
		expect(dmPosts[0]?.url).toContain(`/channels/dm-${ADMIN_ID}/messages`);
		expect(dmPosts[0]?.body.content).toContain('Aliceさん');

		// 削除の動作確認
		const deleted = await send(
			app,
			env,
			letterSubcommandInteraction({ subcommand: 'delete', targetUserId: ALICE_ID }),
		);
		expect(deleted.data?.content).toContain('削除しました');
	});

	it('delivers personal letters via DM, falls back to default letter, prevents duplicate DMs, and falls back to Ephemeral when DMs are blocked', async () => {
		const db = createTestDb();
		const env = { ...createEnv(db), NEW_YEAR_CHANNEL_ID };
		const app = createApp(letterHandlers);

		// 2026-12-31 22:30 に Alice 個別と全員向け共通メッセージを登録
		vi.setSystemTime(jstToUtcMs('2026-12-31', 22 * 60 + 30));
		await send(
			app,
			env,
			letterModalInteraction({
				customId: `${LETTER_MODAL_ID};2027:${ALICE_ID}`,
				content: 'Aliceさん専用のメッセージです！',
			}),
		);
		await send(
			app,
			env,
			letterModalInteraction({
				customId: `${LETTER_MODAL_ID};2027:${DEFAULT_RECIPIENT_ID}`,
				content: 'みなさん今年もよろしくお願いします！',
			}),
		);

		// 2027-01-01 00:00 JST に年越しメッセージが投稿され、「メッセージを受け取る」ボタンが付いている
		fetchMock.mockClear();
		vi.setSystemTime(jstToUtcMs('2027-01-01', 0));
		const { ctx, flush } = createExecutionContext();
		await productionApp.scheduled(
			{ cron: REMINDER_CRON, scheduledTime: Date.now(), type: 'scheduled' } as never,
			env,
			ctx,
		);
		await flush();

		const nyPost = fetchMock.mock.calls.find(([url, init]) => {
			return init?.method === 'POST' && String(url).includes(`/channels/${NEW_YEAR_CHANNEL_ID}/messages`);
		});
		expect(nyPost).toBeDefined();
		const nyBody = JSON.parse(String(nyPost?.[1]?.body)) as {
			content: string;
			components: { components: { custom_id?: string }[] }[];
		};
		expect(nyBody.components[0]?.components.map((c) => c.custom_id)).toContain(`${LETTER_OPEN_BUTTON_ID};2027`);

		// 1. Alice がボタンを押す -> 個別メッセージが DM で届き、Ephemeral で案内が返る
		fetchMock.mockClear();
		vi.setSystemTime(jstToUtcMs('2027-01-01', 1));
		const aliceClick = await send(app, env, openLetterButtonInteraction(2027, ALICE_ID));
		expect(aliceClick.type).toBe(InteractionResponseType.DeferredChannelMessageWithSource);
		expect(aliceClick.data?.flags).toBe(MessageFlags.Ephemeral);

		const aliceDm = sentCalls().find(
			(call) => call.method === 'POST' && call.url.includes(`/channels/dm-${ALICE_ID}/messages`),
		);
		expect(aliceDm?.body.content).toContain('Aliceさん専用のメッセージです！');
		const aliceFollowup = sentCalls().find((call) => call.method === 'PATCH' && call.url.includes('/webhooks/'));
		expect(aliceFollowup?.body.content).toContain('ダイレクトメッセージ（DM）に');

		// 2. Alice がもう一度ボタンを押す -> 二重 DM は送らず、Ephemeral で本文を再表示する
		fetchMock.mockClear();
		vi.setSystemTime(jstToUtcMs('2027-01-01', 2));
		await send(app, env, openLetterButtonInteraction(2027, ALICE_ID));
		expect(
			sentCalls().filter(
				(call) => call.method === 'POST' && call.url.includes(`/channels/dm-${ALICE_ID}/messages`),
			),
		).toHaveLength(0);
		const secondFollowup = sentCalls().find((call) => call.method === 'PATCH' && call.url.includes('/webhooks/'));
		expect(secondFollowup?.body.content).toContain('DM 送信済み');
		expect(secondFollowup?.body.content).toContain('Aliceさん専用のメッセージです！');

		// 3. 個別未登録かつ DM 拒否設定の Bob がボタンを押す -> 共通メッセージが Ephemeral に全文フォールバック表示される
		dmBlockedUsers.add(BOB_ID);
		fetchMock.mockClear();
		await send(app, env, openLetterButtonInteraction(2027, BOB_ID));
		const bobFollowup = sentCalls().find((call) => call.method === 'PATCH' && call.url.includes('/webhooks/'));
		expect(bobFollowup?.body.content).toContain('DM を送信できなかったため');
		expect(bobFollowup?.body.content).toContain('みなさん今年もよろしくお願いします！');

		// 4. Bob が DM 許可設定に変えて再度押す -> 今度は DM が送信される
		dmBlockedUsers.delete(BOB_ID);
		fetchMock.mockClear();
		await send(app, env, openLetterButtonInteraction(2027, BOB_ID));
		const bobDm = sentCalls().find(
			(call) => call.method === 'POST' && call.url.includes(`/channels/dm-${BOB_ID}/messages`),
		);
		expect(bobDm?.body.content).toContain('みなさん今年もよろしくお願いします！');
	});
});

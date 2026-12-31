import { makeButton, makeSlashCommand } from 'discord-hono';
import { factory } from '../factory.ts';
import {
	buildEphemeralOmikujiPayload,
	buildSharedOmikujiPayload,
	drawOmikuji,
	OMIKUJI_COMMAND_NAME,
	OMIKUJI_DRAW_BUTTON_ID,
	OMIKUJI_SHARE_BUTTON_ID,
} from '../omikuji/fortune.ts';
import {
	claimDrawShare,
	dispatchNewYearGreeting,
	dispatchPreflightTestMessage,
	getOrCreateDailyDraw,
} from '../omikuji/repository.ts';
import { isValidCivilDate, parseDateString, utcMsToJst } from '../reminder/date.ts';
import type { Rest } from '../reminder/dispatcher.ts';
import type { ReminderDb } from '../types.ts';

const MESSAGES = {
	notConfigured: 'おみくじの保存先が設定されていません。管理者に連絡してください。',
	userNotFound: 'ユーザー情報を取得できませんでした。',
	invalidDate: 'このボタンは無効です。もう一度おみくじを引いてください。',
	drawNotFound: 'おみくじの結果が見つかりませんでした。もう一度おみくじを引いてください。',
	alreadyShared: '本日の結果はすでに共有済みです。',
	unexpectedError: 'エラーが発生しました。時間をおいて再度お試しください。',
} as const;

function getInteractionUserId(interaction: {
	member?: { user: { id: string } };
	user?: { id: string };
}): string | null {
	return interaction.member?.user.id ?? interaction.user?.id ?? null;
}

function parseDrawDate(value: string | undefined): string | null {
	if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
		return null;
	}
	return isValidCivilDate(parseDateString(value)) ? value : null;
}

async function handleDrawOmikuji(params: { db: ReminderDb | undefined; userId: string | null; now?: number }) {
	if (!params.db) {
		console.error('REMINDER_DB binding is not configured.');
		return { content: MESSAGES.notConfigured, allowed_mentions: { parse: [] } };
	}
	if (!params.userId) {
		return { content: MESSAGES.userNotFound, allowed_mentions: { parse: [] } };
	}

	const now = params.now ?? Date.now();
	const drawDate = utcMsToJst(now).date;
	try {
		const { draw, alreadyDrawn } = await getOrCreateDailyDraw({
			db: params.db,
			userId: params.userId,
			drawDate,
			now,
			createResult: () => drawOmikuji(),
		});
		return buildEphemeralOmikujiPayload({
			drawDate: draw.drawDate,
			result: draw.result,
			alreadyDrawn,
			alreadyShared: draw.sharedAt !== null,
		});
	} catch (error) {
		console.error('Unexpected error while drawing omikuji:', error);
		return { content: MESSAGES.unexpectedError, allowed_mentions: { parse: [] } };
	}
}

/** `/omikuji` スラッシュコマンド */
export const omikujiCommand = factory.command(
	makeSlashCommand(OMIKUJI_COMMAND_NAME, '運試しのおみくじを引きます（1日1回）'),
	async (c) => {
		const payload = await handleDrawOmikuji({
			db: c.env.REMINDER_DB,
			userId: getInteractionUserId(c.interaction),
		});
		return c.flags('EPHEMERAL').res(payload);
	},
);

/** あけおめメッセージの「🎍 おみくじを引く」ボタン */
export const omikujiDrawComponent = factory.component(
	makeButton(OMIKUJI_DRAW_BUTTON_ID, 'おみくじを引く'),
	async (c) => {
		const payload = await handleDrawOmikuji({
			db: c.env.REMINDER_DB,
			userId: getInteractionUserId(c.interaction),
		});
		return c.flags('EPHEMERAL').res(payload);
	},
);

/** Ephemeral 結果メッセージの「📢 結果を共有する」ボタン */
export const omikujiShareComponent = factory.component(
	makeButton(OMIKUJI_SHARE_BUTTON_ID, '結果を共有する'),
	async (c) => {
		const db = c.env.REMINDER_DB;
		if (!db) {
			console.error('REMINDER_DB binding is not configured.');
			return c.flags('EPHEMERAL').res({ content: MESSAGES.notConfigured, allowed_mentions: { parse: [] } });
		}
		const userId = getInteractionUserId(c.interaction);
		if (!userId) {
			return c.flags('EPHEMERAL').res({ content: MESSAGES.userNotFound, allowed_mentions: { parse: [] } });
		}
		const drawDate = parseDrawDate(c.ref.custom_value);
		if (!drawDate) {
			return c.flags('EPHEMERAL').res({ content: MESSAGES.invalidDate, allowed_mentions: { parse: [] } });
		}

		try {
			const outcome = await claimDrawShare({
				db,
				userId,
				drawDate,
				now: Date.now(),
			});
			switch (outcome.status) {
				case 'ok':
					return c.res(buildSharedOmikujiPayload({ userId, drawDate, result: outcome.result }));
				case 'already_shared':
					return c.flags('EPHEMERAL').res({
						content: MESSAGES.alreadyShared,
						allowed_mentions: { parse: [] },
					});
				case 'not_found':
					return c.flags('EPHEMERAL').res({
						content: MESSAGES.drawNotFound,
						allowed_mentions: { parse: [] },
					});
			}
		} catch (error) {
			console.error('Unexpected error while sharing omikuji:', error);
			return c.flags('EPHEMERAL').res({ content: MESSAGES.unexpectedError, allowed_mentions: { parse: [] } });
		}
	},
);

/** Cron から呼ばれる年越しメッセージ（および事前疎通テスト）の送信処理 */
export async function runNewYearCron(params: {
	db: ReminderDb | undefined;
	rest: Rest;
	channelId: string | undefined;
	testChannelId?: string | undefined;
}): Promise<void> {
	if (!params.channelId?.trim() && !params.testChannelId?.trim()) {
		return;
	}
	if (!params.db) {
		console.error('REMINDER_DB binding is not configured.');
		return;
	}
	await Promise.all([
		dispatchNewYearGreeting({
			db: params.db,
			rest: params.rest,
			channelId: params.channelId,
		}),
		dispatchPreflightTestMessage({
			db: params.db,
			rest: params.rest,
			channelId: params.testChannelId,
		}),
	]);
}

export const omikujiHandlers = [omikujiCommand, omikujiDrawComponent, omikujiShareComponent];

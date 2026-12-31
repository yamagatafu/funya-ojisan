import { makeActionRow, makeButton, makeModal, makeSlashCommand, makeTextInput, textInputStyle } from 'discord-hono';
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
import {
	closeFirstSunrise,
	closeFirstSunriseForYear,
	dispatchFirstSunrise,
	dispatchNewYearCountdown,
	dispatchTimeCapsuleUnseal,
	getTimeCapsuleStatus,
	recordSunrisePrayer,
	sealTimeCapsule,
} from '../omikuji/surprise-repository.ts';
import {
	buildSunrisePayload,
	buildTimeCapsuleModal,
	buildTimeCapsuleSealedPayload,
	getSunriseWindowState,
	isTimeCapsuleOpen,
	MAX_TIME_CAPSULE_LENGTH,
	parseEventYear,
	SUNRISE_PRAY_BUTTON_ID,
	TIME_CAPSULE_CONTENT_INPUT_ID,
	TIME_CAPSULE_INPUT_LABEL,
	TIME_CAPSULE_MODAL_ID,
	TIME_CAPSULE_OPEN_BUTTON_ID,
} from '../omikuji/surprises.ts';
import { isValidCivilDate, parseDateString, utcMsToJst } from '../reminder/date.ts';
import type { Rest } from '../reminder/dispatcher.ts';
import type { ReminderDb } from '../types.ts';

const MESSAGES = {
	notConfigured: 'おみくじの保存先が設定されていません。管理者に連絡してください。',
	userNotFound: 'ユーザー情報を取得できませんでした。',
	invalidDate: 'このボタンは無効です。もう一度おみくじを引いてください。',
	invalidButton: 'このボタンは無効です。',
	drawNotFound: 'おみくじの結果が見つかりませんでした。もう一度おみくじを引いてください。',
	alreadyShared: '本日の結果はすでに共有済みです。',
	capsuleEmpty: '内容が空のため封印できませんでした。文字を入力してください。',
	capsuleTooLong: `${MAX_TIME_CAPSULE_LENGTH}文字以内で入力してください。`,
	capsuleExpiredOnSubmit: '🔒 受付期間（1月3日 23:59まで）を過ぎたため封印できませんでした。',
	capsuleAlreadySealedOnSubmit:
		'🔒 あなたのタイムカプセルはすでに封印されています（開封まで閲覧・変更はできません）。',
	sunriseBeforeOpen: 'まだ初日の出の時刻ではありません。',
	sunriseClosed: '🌅 初日の出の参拝受付は 07:30 で終了しました。',
	sunriseAlreadyPrayed: '🙏 すでに今年の初日の出を参拝済みです！メッセージに名前が刻まれています✨',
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

/** あけおめメッセージの「⛩️ タイムカプセルを封印する」ボタン */
export const timeCapsuleOpenComponent = factory.component(
	makeButton(TIME_CAPSULE_OPEN_BUTTON_ID, 'タイムカプセルを封印する'),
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
		const year = parseEventYear(c.ref.custom_value);
		if (year === null) {
			return c.flags('EPHEMERAL').res({ content: MESSAGES.invalidButton, allowed_mentions: { parse: [] } });
		}

		try {
			const now = Date.now();
			const status = await getTimeCapsuleStatus({ db, year, userId });
			if (!isTimeCapsuleOpen(year, now)) {
				const content = [
					`🔒 ${year}年のタイムカプセル受付（1月1日〜1月3日 23:59）は終了しました。`,
					`現在 **${status.totalCount}個** のタイムカプセルが封印されています。12月31日 21:00 の一斉開封をお楽しみに！`,
				].join('\n');
				return c.flags('EPHEMERAL').res({ content, allowed_mentions: { parse: [] } });
			}
			if (status.alreadySealed) {
				const content = [
					`🔒 あなたの${year}年のタイムカプセルはすでに封印されています（開封まで閲覧・変更はできません）。`,
					`現在 **${status.totalCount}個** のタイムカプセルが眠っています。12月31日 21:00 の一斉開封をお楽しみに！`,
				].join('\n');
				return c.flags('EPHEMERAL').res({ content, allowed_mentions: { parse: [] } });
			}
			return c.resModal(buildTimeCapsuleModal(year));
		} catch (error) {
			console.error('Unexpected error while opening time capsule modal:', error);
			return c.flags('EPHEMERAL').res({ content: MESSAGES.unexpectedError, allowed_mentions: { parse: [] } });
		}
	},
);

/** 封印タイムカプセルモーダルの送信 */
export const timeCapsuleModal = factory.modal(
	makeModal(TIME_CAPSULE_MODAL_ID, '封印タイムカプセル', [
		makeActionRow([
			makeTextInput(TIME_CAPSULE_CONTENT_INPUT_ID, TIME_CAPSULE_INPUT_LABEL, textInputStyle.Paragraph).required(
				true,
			),
		]),
	]),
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
		const year = parseEventYear(c.ref.custom_value);
		if (year === null) {
			return c.flags('EPHEMERAL').res({ content: MESSAGES.invalidButton, allowed_mentions: { parse: [] } });
		}

		const content = c.var[TIME_CAPSULE_CONTENT_INPUT_ID]?.trim() ?? '';
		if (!content) {
			return c.flags('EPHEMERAL').res({ content: MESSAGES.capsuleEmpty, allowed_mentions: { parse: [] } });
		}
		if ([...content].length > MAX_TIME_CAPSULE_LENGTH) {
			return c.flags('EPHEMERAL').res({ content: MESSAGES.capsuleTooLong, allowed_mentions: { parse: [] } });
		}

		const now = Date.now();
		if (!isTimeCapsuleOpen(year, now)) {
			return c.flags('EPHEMERAL').res({
				content: MESSAGES.capsuleExpiredOnSubmit,
				allowed_mentions: { parse: [] },
			});
		}

		try {
			const outcome = await sealTimeCapsule({ db, year, userId, content, now });
			if (outcome.status === 'already_sealed') {
				return c.flags('EPHEMERAL').res({
					content: MESSAGES.capsuleAlreadySealedOnSubmit,
					allowed_mentions: { parse: [] },
				});
			}
			return c.res(buildTimeCapsuleSealedPayload({ year, userId, totalCount: outcome.totalCount }));
		} catch (error) {
			console.error('Unexpected error while sealing time capsule:', error);
			return c.flags('EPHEMERAL').res({ content: MESSAGES.unexpectedError, allowed_mentions: { parse: [] } });
		}
	},
);

/** 元日ゲリラ初日の出メッセージの「🙏 初日の出を拝む」ボタン */
export const sunrisePrayComponent = factory.component(
	makeButton(SUNRISE_PRAY_BUTTON_ID, '初日の出を拝む'),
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
		const year = parseEventYear(c.ref.custom_value);
		if (year === null) {
			return c.flags('EPHEMERAL').res({ content: MESSAGES.invalidButton, allowed_mentions: { parse: [] } });
		}

		try {
			const now = Date.now();
			const state = getSunriseWindowState(year, now);
			if (state === 'before') {
				return c.flags('EPHEMERAL').res({
					content: MESSAGES.sunriseBeforeOpen,
					allowed_mentions: { parse: [] },
				});
			}
			if (state === 'closed') {
				await closeFirstSunriseForYear({ db, rest: c.rest, year, now: () => now });
				return c.flags('EPHEMERAL').res({ content: MESSAGES.sunriseClosed, allowed_mentions: { parse: [] } });
			}

			const { alreadyPrayed, worshippers } = await recordSunrisePrayer({ db, year, userId, now });
			if (alreadyPrayed && (c.interaction.message?.content ?? '').includes(`<@${userId}>`)) {
				return c.flags('EPHEMERAL').res({
					content: MESSAGES.sunriseAlreadyPrayed,
					allowed_mentions: { parse: [] },
				});
			}
			return c.update().res(buildSunrisePayload({ year, worshippers, closed: false }));
		} catch (error) {
			console.error('Unexpected error while praying to first sunrise:', error);
			return c.flags('EPHEMERAL').res({ content: MESSAGES.unexpectedError, allowed_mentions: { parse: [] } });
		}
	},
);

/** Cron から呼ばれる年越し・正月イベント（および事前疎通テスト）の送信処理 */
export async function runNewYearCron(params: {
	db: ReminderDb | undefined;
	rest: Rest;
	channelId: string | undefined;
	testChannelId?: string | undefined;
}): Promise<void> {
	const hasMainChannel = Boolean(params.channelId?.trim());
	const hasTestChannel = Boolean(params.testChannelId?.trim());
	if (!hasMainChannel && !hasTestChannel) {
		return;
	}
	if (!params.db) {
		console.error('REMINDER_DB binding is not configured.');
		return;
	}

	const tasks: Promise<unknown>[] = [];
	if (hasMainChannel) {
		tasks.push(
			dispatchNewYearCountdown({
				db: params.db,
				rest: params.rest,
				channelId: params.channelId,
			}),
			dispatchNewYearGreeting({
				db: params.db,
				rest: params.rest,
				channelId: params.channelId,
			}),
			dispatchFirstSunrise({
				db: params.db,
				rest: params.rest,
				channelId: params.channelId,
			}),
			closeFirstSunrise({
				db: params.db,
				rest: params.rest,
			}),
			dispatchTimeCapsuleUnseal({
				db: params.db,
				rest: params.rest,
				channelId: params.channelId,
			}),
		);
	}
	if (hasTestChannel) {
		tasks.push(
			dispatchPreflightTestMessage({
				db: params.db,
				rest: params.rest,
				channelId: params.testChannelId,
			}),
		);
	}
	await Promise.all(tasks);
}

export const omikujiHandlers = [
	omikujiCommand,
	omikujiDrawComponent,
	omikujiShareComponent,
	timeCapsuleOpenComponent,
	timeCapsuleModal,
	sunrisePrayComponent,
];

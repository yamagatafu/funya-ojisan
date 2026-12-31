import {
	AllowedMentionsTypes,
	type APIActionRowComponent,
	type APIButtonComponentWithCustomId,
	type APIModalInteractionResponseCallbackData,
	ButtonStyle,
	ComponentType,
	TextInputStyle,
} from 'discord-api-types/v10';
import { jstToUtcMs, MAX_SUPPORTED_YEAR, utcMsToJst } from '../reminder/date.ts';
import type { MessagePayload } from '../reminder/message.ts';
import { etoOfYear, formatDisplayDate, TIME_CAPSULE_OPEN_BUTTON_ID } from './fortune.ts';

export { TIME_CAPSULE_OPEN_BUTTON_ID };
export const TIME_CAPSULE_MODAL_ID = 'capsule_modal';
export const TIME_CAPSULE_CONTENT_INPUT_ID = 'capsule_content';
export const TIME_CAPSULE_MODAL_TITLE_SUFFIX = '年 封印タイムカプセル';
export const TIME_CAPSULE_INPUT_LABEL = '今年の抱負・予言・年末の自分へのメッセージ';
export const MAX_TIME_CAPSULE_LENGTH = 500;

export const SUNRISE_PRAY_BUTTON_ID = 'sunrise_pray';

/** 大晦日カウントダウンの送信時刻 (JST 12/31 23:59 の 1 分間のみ) */
export const COUNTDOWN_MINUTE_OF_DAY = 23 * 60 + 59;

/** 初日の出ゲリラ出現の開始時刻 (JST 1/1 06:50) と締切時刻 (JST 1/1 07:30) */
export const SUNRISE_OPEN_MINUTE = 6 * 60 + 50;
export const SUNRISE_CLOSE_MINUTE = 7 * 60 + 30;
/** 初日の出締切の自動クローズ再試行ウィンドウ (07:30〜08:29 JST) */
export const SUNRISE_CLOSE_WINDOW_MINUTES = 60;

/** タイムカプセル一斉開封ウィンドウ (JST 12/31 21:00〜21:59) */
export const TIME_CAPSULE_UNSEAL_START_MINUTE = 21 * 60;
export const TIME_CAPSULE_UNSEAL_WINDOW_MINUTES = 60;

/** Discord の 2000 文字制限に対する安全マージン付きのチャンク上限 */
const MAX_MESSAGE_CHUNK_CHARS = 1900;
const MAX_SINGLE_ENTRY_CHARS = 1700;
const MAX_DISPLAYED_WORSHIPPERS = 60;

function padYear(year: number): string {
	return String(year).padStart(4, '0');
}

export function parseEventYear(value: string | undefined): number | null {
	if (!value || !/^\d{4}$/.test(value)) {
		return null;
	}
	const year = Number(value);
	return year >= 1970 && year <= MAX_SUPPORTED_YEAR ? year : null;
}

/** タイムカプセルの受付期間: その年の JST 1/1 00:00 〜 1/3 23:59:59.999 */
export function isTimeCapsuleOpen(year: number, nowMs: number): boolean {
	const startMs = jstToUtcMs(`${padYear(year)}-01-01`, 0);
	const endMs = jstToUtcMs(`${padYear(year)}-01-04`, 0);
	return nowMs >= startMs && nowMs < endMs;
}

/** 初日の出の参拝受付状態 */
export function getSunriseWindowState(year: number, nowMs: number): 'before' | 'open' | 'closed' {
	const date = `${padYear(year)}-01-01`;
	const openMs = jstToUtcMs(date, SUNRISE_OPEN_MINUTE);
	const closeMs = jstToUtcMs(date, SUNRISE_CLOSE_MINUTE);
	if (nowMs < openMs) {
		return 'before';
	}
	return nowMs < closeMs ? 'open' : 'closed';
}

/** 大晦日 23:59 に送信する予告なしカウントダウン (@everyone + Discord タイムスタンプ) */
export function buildCountdownPayload(closingYear: number): MessagePayload {
	const nextYear = closingYear + 1;
	const eto = etoOfYear(nextYear);
	const midnightUnixSec = Math.floor(jstToUtcMs(`${padYear(nextYear)}-01-01`, 0) / 1000);
	const content = [
		'@everyone',
		`⏳ **まもなく ${closingYear}年 が幕を閉じます…！**`,
		'',
		`**${nextYear}年（${eto.kanji}年${eto.emoji}）**の幕開けまで <t:${midnightUnixSec}:R>（<t:${midnightUnixSec}:T>）`,
		'年越しの準備はいいですか？良いお年を！✨',
	].join('\n');

	return {
		content,
		allowed_mentions: { parse: [AllowedMentionsTypes.Everyone] },
	};
}

function buildSunriseButtonRow(year: number): APIActionRowComponent<APIButtonComponentWithCustomId>[] {
	return [
		{
			type: ComponentType.ActionRow,
			components: [
				{
					type: ComponentType.Button,
					style: ButtonStyle.Primary,
					label: '初日の出を拝む',
					emoji: { name: '🙏' },
					custom_id: `${SUNRISE_PRAY_BUTTON_ID};${year}`,
				},
			],
		},
	];
}

function formatWorshippersList(worshippers: readonly string[], closed: boolean): string {
	if (worshippers.length === 0) {
		return closed
			? '-# 今年の初日の出参拝者はいませんでした（みんなぐっすり！）'
			: '-# まだ参拝者はいません。一番乗りで拝みましょう！';
	}
	const displayed = worshippers.slice(0, MAX_DISPLAYED_WORSHIPPERS).map((id) => `<@${id}>`);
	const remaining = worshippers.length - displayed.length;
	return remaining > 0 ? `${displayed.join('、')} ほか${remaining}名` : displayed.join('、');
}

/** 元日 06:50 にゲリラ出現する初日の出メッセージ */
export function buildSunrisePayload(params: {
	year: number;
	worshippers: readonly string[];
	closed: boolean;
}): MessagePayload {
	const lines = [
		`🌅 **ご来光です！${params.year}年の初日の出が昇りました！** ✨`,
		'早起き組・徹夜組のみなさん、おはようございます☀️',
	];
	if (!params.closed) {
		lines.push('`07:30` までに下のボタンを押すと、**初日の出参拝者**としてここに名前が刻まれます！');
	}
	lines.push(
		'',
		`⛩️ **初日の出 参拝者（${params.worshippers.length}名）**`,
		formatWorshippersList(params.worshippers, params.closed),
	);
	if (params.closed) {
		lines.push('', '-# 🌅 07:30 をもって初日の出の参拝受付は終了しました');
	}

	return {
		content: lines.join('\n'),
		components: params.closed ? [] : buildSunriseButtonRow(params.year),
		allowed_mentions: { parse: [] },
	};
}

/** タイムカプセル入力用モーダル */
export function buildTimeCapsuleModal(year: number): APIModalInteractionResponseCallbackData {
	return {
		custom_id: `${TIME_CAPSULE_MODAL_ID};${year}`,
		title: `${year}${TIME_CAPSULE_MODAL_TITLE_SUFFIX}`,
		components: [
			{
				type: ComponentType.ActionRow,
				components: [
					{
						type: ComponentType.TextInput,
						custom_id: TIME_CAPSULE_CONTENT_INPUT_ID,
						label: TIME_CAPSULE_INPUT_LABEL,
						style: TextInputStyle.Paragraph,
						required: true,
						min_length: 1,
						max_length: MAX_TIME_CAPSULE_LENGTH,
						placeholder: `※一度封印すると${year}/12/31 21:00の一斉開封まで自分でも見返せません！`,
					},
				],
			},
		],
	};
}

/** タイムカプセル封印完了時にチャンネルに公開投稿する通知（中身は非表示） */
export function buildTimeCapsuleSealedPayload(params: {
	year: number;
	userId: string;
	totalCount: number;
}): MessagePayload {
	const content = [
		`🔒⛩️ <@${params.userId}> さんが **${params.year}年のタイムカプセル** を封印しました！（現在 **${params.totalCount}個** 封印中）`,
		`-# 中身は ${params.year}/12/31 21:00 に一斉開封されるまで誰にも見られません`,
	].join('\n');

	return {
		content,
		allowed_mentions: { parse: [] },
	};
}

export interface TimeCapsuleEntry {
	id: number;
	userId: string;
	content: string;
	createdAt: number;
}

export interface TimeCapsuleUnsealChunk {
	ids: number[];
	payload: MessagePayload;
	nonce: string;
}

function formatCapsuleEntry(entry: TimeCapsuleEntry): string {
	const sealedDate = formatDisplayDate(utcMsToJst(entry.createdAt).date);
	const quoted = entry.content
		.split(/\r?\n/)
		.map((line) => `> ${line}`)
		.join('\n');
	const safeQuoted = quoted.length > MAX_SINGLE_ENTRY_CHARS ? `${quoted.slice(0, MAX_SINGLE_ENTRY_CHARS)}…` : quoted;
	return `📜 <@${entry.userId}>（${sealedDate} 封印）\n${safeQuoted}`;
}

/**
 * 大晦日 21:00 に開封するタイムカプセル一覧を Discord の 2000 文字制限内に分割する。
 * カプセル本文内の `@everyone` 等が暴発しないよう、`allowed_mentions.users` で投稿者本人のみ通知する。
 */
export function buildTimeCapsuleUnsealChunks(params: {
	year: number;
	capsules: readonly TimeCapsuleEntry[];
	totalCount: number;
	includeHeader: boolean;
}): TimeCapsuleUnsealChunk[] {
	const { year, capsules, totalCount, includeHeader } = params;
	if (capsules.length === 0) {
		return [];
	}

	const header = [
		`🔓⛩️ **年始に封印された「${year}年 タイムカプセル」（全 ${totalCount} 通）の封印が解かれました！** ✨`,
		'1年前の自分からのメッセージを振り返りましょう📜',
		'━━━━━━━━━━━━━━━',
	].join('\n');

	const chunks: TimeCapsuleUnsealChunk[] = [];
	let currentIds: number[] = [];
	let currentUsers: string[] = [];
	let currentBlocks: string[] = includeHeader ? [header] : [];
	let currentLength = includeHeader ? header.length : 0;

	const flush = () => {
		if (currentIds.length === 0) {
			return;
		}
		const uniqueUsers = Array.from(new Set(currentUsers));
		chunks.push({
			ids: currentIds,
			nonce: `ny-cap-${year}-${currentIds[0]}`,
			payload: {
				content: currentBlocks.join('\n\n'),
				allowed_mentions: { users: uniqueUsers },
			},
		});
		currentIds = [];
		currentUsers = [];
		currentBlocks = [];
		currentLength = 0;
	};

	for (const capsule of capsules) {
		const formatted = formatCapsuleEntry(capsule);
		const separatorLength = currentBlocks.length > 0 ? 2 : 0;
		if (currentIds.length > 0 && currentLength + separatorLength + formatted.length > MAX_MESSAGE_CHUNK_CHARS) {
			flush();
		}
		const nextSeparator = currentBlocks.length > 0 ? 2 : 0;
		currentBlocks.push(formatted);
		currentLength += nextSeparator + formatted.length;
		currentIds.push(capsule.id);
		currentUsers.push(capsule.userId);
	}
	flush();

	return chunks;
}

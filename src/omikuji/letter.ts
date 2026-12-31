import { $users$me$channels } from 'discord-hono';
import { parseDateString, utcMsToJst } from '../reminder/date.ts';
import { postMessage, type Rest } from '../reminder/dispatcher.ts';
import type { MessagePayload } from '../reminder/message.ts';
import type { ReminderDb } from '../types.ts';

export const LETTER_COMMAND_NAME = 'conf';
export const DEFAULT_BOT_ADMIN_USER_ID = '1088244307028361317';
export const LETTER_OPEN_BUTTON_ID = 'ny_letter_open';
export const LETTER_MODAL_ID = 'ny_letter_modal';
export const LETTER_CONTENT_INPUT_ID = 'letter_content';
/** 個別メッセージ未登録のメンバーに届ける共通メッセージの recipient_id */
export const DEFAULT_RECIPIENT_ID = '*';
/** ヘッダーや注記を含めて Discord の 2000 文字制限に確実に収まる最大文字数 */
export const MAX_LETTER_LENGTH = 1700;

const CREATE_NEW_YEAR_LETTERS_SQL = `CREATE TABLE IF NOT EXISTS new_year_letters (
	year INTEGER NOT NULL,
	recipient_id TEXT NOT NULL,
	author_id TEXT NOT NULL,
	content TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (year, recipient_id)
)`;

const CREATE_NEW_YEAR_LETTER_DELIVERIES_SQL = `CREATE TABLE IF NOT EXISTS new_year_letter_deliveries (
	year INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	resolved_recipient_id TEXT NOT NULL,
	dm_sent INTEGER NOT NULL,
	delivered_at INTEGER NOT NULL,
	PRIMARY KEY (year, user_id)
)`;

export interface NewYearLetterRecord {
	year: number;
	recipientId: string;
	authorId: string;
	content: string;
	updatedAt: number;
}

export interface LetterDeliveryRecord {
	year: number;
	userId: string;
	resolvedRecipientId: string;
	dmSent: boolean;
	deliveredAt: number;
}

interface RawLetterRow {
	year: number;
	recipient_id: string;
	author_id: string;
	content: string;
	updated_at: number;
}

interface RawDeliveryRow {
	year: number;
	user_id: string;
	resolved_recipient_id: string;
	dm_sent: number;
	delivered_at: number;
}

function toLetterRecord(row: RawLetterRow): NewYearLetterRecord {
	return {
		year: row.year,
		recipientId: row.recipient_id,
		authorId: row.author_id,
		content: row.content,
		updatedAt: row.updated_at,
	};
}

function toDeliveryRecord(row: RawDeliveryRow): LetterDeliveryRecord {
	return {
		year: row.year,
		userId: row.user_id,
		resolvedRecipientId: row.resolved_recipient_id,
		dmSent: row.dm_sent === 1,
		deliveredAt: row.delivered_at,
	};
}

/**
 * マイグレーション未適用の環境でも動作するよう、必要なテーブルを冪等に作成する。
 */
export async function ensureLetterTables(db: ReminderDb): Promise<void> {
	await db.prepare(CREATE_NEW_YEAR_LETTERS_SQL).run();
	await db.prepare(CREATE_NEW_YEAR_LETTER_DELIVERIES_SQL).run();
}

/**
 * 管理コマンドが既定で対象にする新年 (12月中は翌年、1〜11月はその年)。
 * 例: 2026-12-31 に登録したメッセージは 2027 年のあけおめメッセージ用になる。
 */
export function resolveTargetNewYear(nowMs: number): number {
	const { date } = utcMsToJst(nowMs);
	const { year, month } = parseDateString(date);
	return month === 12 ? year + 1 : year;
}

export type AuthorLetterLookup =
	| { status: 'found'; letter: NewYearLetterRecord }
	| { status: 'not_found' }
	| { status: 'different_author' };

export async function getLetterForAuthor(params: {
	db: ReminderDb;
	year: number;
	recipientId: string;
	authorId: string;
}): Promise<AuthorLetterLookup> {
	await ensureLetterTables(params.db);
	const row = await params.db
		.prepare('SELECT * FROM new_year_letters WHERE year = ? AND recipient_id = ?')
		.bind(params.year, params.recipientId)
		.first<RawLetterRow>();
	if (!row) {
		return { status: 'not_found' };
	}
	if (row.author_id !== params.authorId) {
		return { status: 'different_author' };
	}
	return { status: 'found', letter: toLetterRecord(row) };
}

export async function upsertLetterForAuthor(params: {
	db: ReminderDb;
	year: number;
	recipientId: string;
	authorId: string;
	content: string;
	now: number;
}): Promise<{ ok: true; letter: NewYearLetterRecord } | { ok: false; reason: 'different_author' }> {
	const { db, year, recipientId, authorId, content, now } = params;
	const existing = await getLetterForAuthor({ db, year, recipientId, authorId });
	if (existing.status === 'different_author') {
		return { ok: false, reason: 'different_author' };
	}

	await db
		.prepare(
			`INSERT INTO new_year_letters (year, recipient_id, author_id, content, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (year, recipient_id)
			 DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
			 WHERE new_year_letters.author_id = excluded.author_id`,
		)
		.bind(year, recipientId, authorId, content, now)
		.run();

	return {
		ok: true,
		letter: {
			year,
			recipientId,
			authorId,
			content,
			updatedAt: now,
		},
	};
}

export async function deleteLetterForAuthor(params: {
	db: ReminderDb;
	year: number;
	recipientId: string;
	authorId: string;
}): Promise<'deleted' | 'not_found' | 'different_author'> {
	const existing = await getLetterForAuthor(params);
	if (existing.status !== 'found') {
		return existing.status;
	}
	await params.db
		.prepare('DELETE FROM new_year_letters WHERE year = ? AND recipient_id = ? AND author_id = ?')
		.bind(params.year, params.recipientId, params.authorId)
		.run();
	return 'deleted';
}

export async function listLettersForAuthor(params: {
	db: ReminderDb;
	year: number;
	authorId: string;
}): Promise<{ letters: NewYearLetterRecord[]; deliveries: Map<string, LetterDeliveryRecord> }> {
	await ensureLetterTables(params.db);
	const { results: letterRows } = await params.db
		.prepare('SELECT * FROM new_year_letters WHERE year = ? AND author_id = ? ORDER BY updated_at ASC')
		.bind(params.year, params.authorId)
		.all<RawLetterRow>();

	const { results: deliveryRows } = await params.db
		.prepare('SELECT * FROM new_year_letter_deliveries WHERE year = ?')
		.bind(params.year)
		.all<RawDeliveryRow>();

	const deliveries = new Map<string, LetterDeliveryRecord>();
	for (const row of deliveryRows) {
		deliveries.set(row.user_id, toDeliveryRecord(row));
	}
	return {
		letters: letterRows.map(toLetterRecord),
		deliveries,
	};
}

/**
 * メンバーに届けるべきメッセージを解決する (個別メッセージを優先し、なければ共通メッセージ `*` を使う)。
 */
export async function resolveLetterForRecipient(params: {
	db: ReminderDb;
	year: number;
	userId: string;
}): Promise<NewYearLetterRecord | null> {
	await ensureLetterTables(params.db);
	const { results } = await params.db
		.prepare('SELECT * FROM new_year_letters WHERE year = ? AND recipient_id IN (?, ?)')
		.bind(params.year, params.userId, DEFAULT_RECIPIENT_ID)
		.all<RawLetterRow>();

	const personal = results.find((row) => row.recipient_id === params.userId);
	if (personal) {
		return toLetterRecord(personal);
	}
	const fallback = results.find((row) => row.recipient_id === DEFAULT_RECIPIENT_ID);
	return fallback ? toLetterRecord(fallback) : null;
}

function replyNoticeFooter(authorId: string): string {
	return `-# ※この Bot に返信しても届かないため、お返事は <@${authorId}> まで直接お願いします。`;
}

/** DM に送信するメッセージ本文を組み立てる */
export function buildDmLetterPayload(letter: NewYearLetterRecord): MessagePayload {
	const intro =
		letter.recipientId === DEFAULT_RECIPIENT_ID
			? `<@${letter.authorId}> さんから新年のメッセージが届いています✨`
			: `<@${letter.authorId}> さんからあなた宛てに新年のメッセージが届いています✨`;

	return {
		content: [
			`💌 **${letter.year}年 新年のメッセージ**`,
			intro,
			'',
			letter.content,
			'',
			replyNoticeFooter(letter.authorId),
		].join('\n'),
		allowed_mentions: { parse: [] },
	};
}

/** DM 送信失敗時 (DM 拒否設定など) にその場の Ephemeral で全文を表示するペイロード */
export function buildEphemeralFallbackLetterPayload(letter: NewYearLetterRecord): MessagePayload {
	return {
		content: [
			`💌 **<@${letter.authorId}> さんから新年のメッセージが届いています！**`,
			'-# ※DM を送信できなかったため（プライバシー設定など）、この画面に表示しています。ボタンからいつでも読み返せます。',
			'',
			letter.content,
			'',
			replyNoticeFooter(letter.authorId),
		].join('\n'),
		allowed_mentions: { parse: [] },
	};
}

/** すでに DM 送信済みのメンバーが再度ボタンを押したときの Ephemeral 再表示ペイロード */
export function buildAlreadySentEphemeralLetterPayload(letter: NewYearLetterRecord): MessagePayload {
	return {
		content: [
			`💌 **<@${letter.authorId}> さんからの新年のメッセージ**（DM 送信済み）`,
			'-# すでに DM にお送りしている内容を再表示しています。',
			'',
			letter.content,
			'',
			replyNoticeFooter(letter.authorId),
		].join('\n'),
		allowed_mentions: { parse: [] },
	};
}

async function openDmChannel(rest: Rest, userId: string): Promise<string | null> {
	try {
		const response = await rest('POST', $users$me$channels, [], { recipient_id: userId });
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			console.warn(
				`Failed to open DM channel for user=${userId}: status=${response.status} ${text.slice(0, 200)}`,
			);
			return null;
		}
		const body: unknown = await response.json().catch(() => null);
		if (
			typeof body === 'object' &&
			body !== null &&
			'id' in body &&
			typeof body.id === 'string' &&
			body.id.length > 0
		) {
			return body.id;
		}
		return null;
	} catch (error) {
		console.warn(`Unexpected error while opening DM channel for user=${userId}:`, error);
		return null;
	}
}

async function trySendDm(rest: Rest, userId: string, payload: MessagePayload): Promise<boolean> {
	const dmChannelId = await openDmChannel(rest, userId);
	if (!dmChannelId) {
		return false;
	}
	const outcome = await postMessage(rest, dmChannelId, payload);
	if (outcome.type !== 'ok') {
		console.warn(`Failed to send New Year letter DM to user=${userId}: ${outcome.type}`);
		return false;
	}
	return true;
}

export type LetterDeliveryOutcome =
	| { kind: 'no_letter' }
	| { kind: 'dm_sent'; letter: NewYearLetterRecord }
	| { kind: 'already_dm_sent'; letter: NewYearLetterRecord }
	| { kind: 'ephemeral_fallback'; letter: NewYearLetterRecord };

/**
 * ボタンを押したメンバーへ個別メッセージ（未設定なら共通メッセージ）を DM 送信し、
 * DM 拒否設定などで送れない場合は Ephemeral フォールバック結果を返す。
 */
export async function deliverLetterToUser(params: {
	db: ReminderDb;
	rest: Rest;
	year: number;
	userId: string;
	now: number;
}): Promise<LetterDeliveryOutcome> {
	const { db, rest, year, userId, now } = params;
	const letter = await resolveLetterForRecipient({ db, year, userId });
	if (!letter) {
		return { kind: 'no_letter' };
	}

	const previous = await db
		.prepare('SELECT * FROM new_year_letter_deliveries WHERE year = ? AND user_id = ?')
		.bind(year, userId)
		.first<RawDeliveryRow>();

	// 現在の内容 (同じ宛先区分かつ更新時刻以降) をすでに DM 送信済みなら二重 DM しない
	if (
		previous &&
		previous.dm_sent === 1 &&
		previous.resolved_recipient_id === letter.recipientId &&
		previous.delivered_at >= letter.updatedAt
	) {
		return { kind: 'already_dm_sent', letter };
	}

	const dmSucceeded = await trySendDm(rest, userId, buildDmLetterPayload(letter));
	await db
		.prepare(
			`INSERT INTO new_year_letter_deliveries (year, user_id, resolved_recipient_id, dm_sent, delivered_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (year, user_id)
			 DO UPDATE SET
			   resolved_recipient_id = excluded.resolved_recipient_id,
			   dm_sent = excluded.dm_sent,
			   delivered_at = excluded.delivered_at`,
		)
		.bind(year, userId, letter.recipientId, dmSucceeded ? 1 : 0, now)
		.run();

	return dmSucceeded ? { kind: 'dm_sent', letter } : { kind: 'ephemeral_fallback', letter };
}

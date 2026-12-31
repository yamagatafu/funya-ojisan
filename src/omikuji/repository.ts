import { MINUTE_MS, parseDateString, utcMsToJst } from '../reminder/date.ts';
import { postMessage, type Rest } from '../reminder/dispatcher.ts';
import type { MessagePayload } from '../reminder/message.ts';
import type { ReminderDb } from '../types.ts';
import { buildNewYearGreetingPayload, OMIKUJI_RANKS, type OmikujiRank, type OmikujiResult } from './fortune.ts';

/** JST 1月1日の 00:00〜00:59 の間だけ年越しメッセージの送信対象にする */
export const NEW_YEAR_WINDOW_MINUTES = 60;
/** 2026-12-31 21:45〜22:44 JST の事前疎通テスト用ウィンドウと記録キー */
export const PREFLIGHT_TEST_DATE = '2026-12-31';
export const PREFLIGHT_TEST_START_MINUTE = 21 * 60 + 45;
export const PREFLIGHT_TEST_WINDOW_MINUTES = 60;
const PREFLIGHT_TEST_RECORD_KEY = -202612312145;
/** 送信中ロックが残留した場合に再取得を許可するまでの経過時間 */
const GREETING_LOCK_TIMEOUT_MS = 2 * MINUTE_MS;

const CREATE_NEW_YEAR_GREETINGS_SQL = `CREATE TABLE IF NOT EXISTS new_year_greetings (
	year INTEGER PRIMARY KEY,
	channel_id TEXT NOT NULL,
	status TEXT NOT NULL,
	message_id TEXT,
	locked_at INTEGER,
	updated_at INTEGER NOT NULL
)`;

const CREATE_OMIKUJI_DRAWS_SQL = `CREATE TABLE IF NOT EXISTS omikuji_draws (
	user_id TEXT NOT NULL,
	draw_date TEXT NOT NULL,
	result_json TEXT NOT NULL,
	shared_at INTEGER,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, draw_date)
)`;

export interface OmikujiDrawRecord {
	userId: string;
	drawDate: string;
	result: OmikujiResult;
	sharedAt: number | null;
	createdAt: number;
}

interface RawOmikujiDrawRow {
	user_id: string;
	draw_date: string;
	result_json: string;
	shared_at: number | null;
	created_at: number;
}

/**
 * マイグレーション未適用の環境でも動作するよう、必要なテーブルを冪等に作成する。
 * `migrations/0005_omikuji.sql` も `IF NOT EXISTS` のため後から適用しても衝突しない。
 */
export async function ensureOmikujiTables(db: ReminderDb): Promise<void> {
	await db.prepare(CREATE_NEW_YEAR_GREETINGS_SQL).run();
	await db.prepare(CREATE_OMIKUJI_DRAWS_SQL).run();
}

function isOmikujiRank(value: unknown): value is OmikujiRank {
	return typeof value === 'string' && (OMIKUJI_RANKS as readonly string[]).includes(value);
}

function parseOmikujiResult(json: string): OmikujiResult {
	const parsed: unknown = JSON.parse(json);
	if (typeof parsed !== 'object' || parsed === null) {
		throw new Error('Invalid omikuji result JSON');
	}
	const record = parsed as Record<string, unknown>;
	if (
		!isOmikujiRank(record.rank) ||
		typeof record.emoji !== 'string' ||
		typeof record.verse !== 'string' ||
		typeof record.summary !== 'string' ||
		typeof record.wish !== 'string' ||
		typeof record.person !== 'string' ||
		typeof record.lostItem !== 'string' ||
		typeof record.workStudy !== 'string' ||
		typeof record.health !== 'string' ||
		typeof record.luckyColor !== 'string' ||
		typeof record.luckyItem !== 'string'
	) {
		throw new Error('Malformed omikuji result fields');
	}
	return {
		rank: record.rank,
		emoji: record.emoji,
		verse: record.verse,
		summary: record.summary,
		wish: record.wish,
		person: record.person,
		lostItem: record.lostItem,
		workStudy: record.workStudy,
		health: record.health,
		luckyColor: record.luckyColor,
		luckyItem: record.luckyItem,
	};
}

function toDrawRecord(row: RawOmikujiDrawRow): OmikujiDrawRecord {
	return {
		userId: row.user_id,
		drawDate: row.draw_date,
		result: parseOmikujiResult(row.result_json),
		sharedAt: row.shared_at,
		createdAt: row.created_at,
	};
}

/**
 * 指定ユーザー・日付 (JST) のおみくじ結果を取得、または未抽選なら新規保存して返す。
 * 同時に 2 回押された場合も PRIMARY KEY (user_id, draw_date) で 1 件に確定させる。
 */
export async function getOrCreateDailyDraw(params: {
	db: ReminderDb;
	userId: string;
	drawDate: string;
	now: number;
	createResult: () => OmikujiResult;
}): Promise<{ draw: OmikujiDrawRecord; alreadyDrawn: boolean }> {
	const { db, userId, drawDate, now, createResult } = params;
	await ensureOmikujiTables(db);

	const existing = await db
		.prepare('SELECT * FROM omikuji_draws WHERE user_id = ? AND draw_date = ?')
		.bind(userId, drawDate)
		.first<RawOmikujiDrawRow>();
	if (existing) {
		return { draw: toDrawRecord(existing), alreadyDrawn: true };
	}

	const candidate = createResult();
	const serialized = JSON.stringify(candidate);
	const inserted = await db
		.prepare(
			'INSERT INTO omikuji_draws (user_id, draw_date, result_json, shared_at, created_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT (user_id, draw_date) DO NOTHING',
		)
		.bind(userId, drawDate, serialized, now)
		.run();

	if (inserted.meta.changes > 0) {
		return {
			draw: {
				userId,
				drawDate,
				result: candidate,
				sharedAt: null,
				createdAt: now,
			},
			alreadyDrawn: false,
		};
	}

	const raced = await db
		.prepare('SELECT * FROM omikuji_draws WHERE user_id = ? AND draw_date = ?')
		.bind(userId, drawDate)
		.first<RawOmikujiDrawRow>();
	if (!raced) {
		throw new Error('Failed to load omikuji draw after conflict');
	}
	return { draw: toDrawRecord(raced), alreadyDrawn: true };
}

export type ClaimShareOutcome =
	| { status: 'ok'; result: OmikujiResult }
	| { status: 'already_shared' }
	| { status: 'not_found' };

/**
 * おみくじ結果の共有権を 1 日 1 回だけ確保する (`shared_at IS NULL` のときのみ更新)。
 */
export async function claimDrawShare(params: {
	db: ReminderDb;
	userId: string;
	drawDate: string;
	now: number;
}): Promise<ClaimShareOutcome> {
	const { db, userId, drawDate, now } = params;
	await ensureOmikujiTables(db);

	const claimed = await db
		.prepare(
			'UPDATE omikuji_draws SET shared_at = ? WHERE user_id = ? AND draw_date = ? AND shared_at IS NULL RETURNING result_json',
		)
		.bind(now, userId, drawDate)
		.first<{ result_json: string }>();

	if (claimed) {
		return { status: 'ok', result: parseOmikujiResult(claimed.result_json) };
	}

	const existing = await db
		.prepare('SELECT shared_at FROM omikuji_draws WHERE user_id = ? AND draw_date = ?')
		.bind(userId, drawDate)
		.first<{ shared_at: number | null }>();

	return existing ? { status: 'already_shared' } : { status: 'not_found' };
}

/** Discord の二重投稿防止用 nonce (25 文字以内) */
export function newYearNonce(year: number): string {
	return `new-year-${year}`;
}

async function dispatchOnceByKey(params: {
	db: ReminderDb;
	rest: Rest;
	recordKey: number;
	channelId: string;
	payload: MessagePayload;
	nonce: string;
	label: string;
	now: () => number;
}): Promise<boolean> {
	const { db, rest, recordKey, channelId, payload, nonce, label, now } = params;
	const nowMs = now();

	await ensureOmikujiTables(db);

	const existing = await db
		.prepare('SELECT status FROM new_year_greetings WHERE year = ?')
		.bind(recordKey)
		.first<{ status: string }>();
	if (existing && (existing.status === 'sent' || existing.status === 'failed')) {
		return false;
	}

	const inserted = await db
		.prepare(
			"INSERT INTO new_year_greetings (year, channel_id, status, locked_at, updated_at) VALUES (?, ?, 'sending', ?, ?) ON CONFLICT (year) DO NOTHING",
		)
		.bind(recordKey, channelId, nowMs, nowMs)
		.run();

	if (inserted.meta.changes === 0) {
		const reclaimed = await db
			.prepare(
				"UPDATE new_year_greetings SET status = 'sending', channel_id = ?, locked_at = ?, updated_at = ? WHERE year = ? AND (status = 'retry' OR (status = 'sending' AND locked_at <= ?))",
			)
			.bind(channelId, nowMs, nowMs, recordKey, nowMs - GREETING_LOCK_TIMEOUT_MS)
			.run();
		if (reclaimed.meta.changes === 0) {
			return false;
		}
	}

	try {
		const outcome = await postMessage(rest, channelId, payload, nonce);
		const completedAt = now();

		if (outcome.type === 'ok') {
			await db
				.prepare(
					"UPDATE new_year_greetings SET status = 'sent', message_id = ?, locked_at = NULL, updated_at = ? WHERE year = ?",
				)
				.bind(outcome.messageId, completedAt, recordKey)
				.run();
			return true;
		}

		if (outcome.type === 'permanent') {
			console.error(
				`[ALERT] ${label} failed permanently: key=${recordKey}, channelId=${channelId}, ${outcome.detail}`,
			);
			await db
				.prepare(
					"UPDATE new_year_greetings SET status = 'failed', locked_at = NULL, updated_at = ? WHERE year = ? AND locked_at = ?",
				)
				.bind(completedAt, recordKey, nowMs)
				.run();
			return false;
		}

		const detail = outcome.type === 'rate_limited' ? `rate_limited (${outcome.retryAfterMs}ms)` : outcome.detail;
		console.error(`${label} failed transiently: key=${recordKey}, channelId=${channelId}, ${detail}`);
		await db
			.prepare(
				"UPDATE new_year_greetings SET status = 'retry', locked_at = NULL, updated_at = ? WHERE year = ? AND locked_at = ?",
			)
			.bind(completedAt, recordKey, nowMs)
			.run();
		return false;
	} catch (error) {
		console.error(`Unexpected error while sending ${label} (${recordKey}):`, error);
		await db
			.prepare(
				"UPDATE new_year_greetings SET status = 'retry', locked_at = NULL, updated_at = ? WHERE year = ? AND locked_at = ?",
			)
			.bind(now(), recordKey, nowMs)
			.run()
			.catch((releaseError) => console.error(`Failed to release ${label} lock:`, releaseError));
		return false;
	}
}

/**
 * JST 1月1日 00:00〜00:59 の間に、その年のあけおめメッセージを 1 回だけ送信する。
 * 送信した場合は `true`、対象時間外または送信済みの場合は `false` を返す。
 */
export async function dispatchNewYearGreeting(params: {
	db: ReminderDb;
	rest: Rest;
	channelId: string | undefined;
	now?: () => number;
}): Promise<boolean> {
	const channelId = params.channelId?.trim();
	if (!channelId) {
		return false;
	}

	const now = params.now ?? Date.now;
	const { date, minutesOfDay } = utcMsToJst(now());
	const { year, month, day } = parseDateString(date);
	if (month !== 1 || day !== 1 || minutesOfDay >= NEW_YEAR_WINDOW_MINUTES) {
		return false;
	}

	return dispatchOnceByKey({
		db: params.db,
		rest: params.rest,
		recordKey: year,
		channelId,
		payload: buildNewYearGreetingPayload(year),
		nonce: newYearNonce(year),
		label: 'New Year greeting',
		now,
	});
}

/**
 * 2026-12-31 21:45〜22:44 JST の間に、本番と同じ D1 ロック + REST 送信経路で
 * ネタバレしない疎通確認テストメッセージをテストチャンネルへ 1 回だけ送信する。
 */
export async function dispatchPreflightTestMessage(params: {
	db: ReminderDb;
	rest: Rest;
	channelId: string | undefined;
	now?: () => number;
}): Promise<boolean> {
	const channelId = params.channelId?.trim();
	if (!channelId) {
		return false;
	}

	const now = params.now ?? Date.now;
	const { date, minutesOfDay } = utcMsToJst(now());
	if (
		date !== PREFLIGHT_TEST_DATE ||
		minutesOfDay < PREFLIGHT_TEST_START_MINUTE ||
		minutesOfDay >= PREFLIGHT_TEST_START_MINUTE + PREFLIGHT_TEST_WINDOW_MINUTES
	) {
		return false;
	}

	return dispatchOnceByKey({
		db: params.db,
		rest: params.rest,
		recordKey: PREFLIGHT_TEST_RECORD_KEY,
		channelId,
		payload: {
			content: '🔧 定期実行ジョブの動作確認テストです（21:45）',
			allowed_mentions: { parse: [] },
		},
		nonce: 'cron-test-20261231-2145',
		label: 'Preflight cron test',
		now,
	});
}

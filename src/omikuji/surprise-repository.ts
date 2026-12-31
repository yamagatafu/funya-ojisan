import { $channels$_$messages$_ } from 'discord-hono';
import { MINUTE_MS, parseDateString, utcMsToJst } from '../reminder/date.ts';
import { postMessage, type Rest } from '../reminder/dispatcher.ts';
import type { MessagePayload } from '../reminder/message.ts';
import type { ReminderDb } from '../types.ts';
import {
	buildCountdownPayload,
	buildSunrisePayload,
	buildTimeCapsuleUnsealChunks,
	COUNTDOWN_MINUTE_OF_DAY,
	SUNRISE_CLOSE_MINUTE,
	SUNRISE_CLOSE_WINDOW_MINUTES,
	SUNRISE_OPEN_MINUTE,
	TIME_CAPSULE_UNSEAL_START_MINUTE,
	TIME_CAPSULE_UNSEAL_WINDOW_MINUTES,
	type TimeCapsuleEntry,
} from './surprises.ts';

const EVENT_LOCK_TIMEOUT_MS = 2 * MINUTE_MS;

const CREATE_NEW_YEAR_EVENTS_SQL = `CREATE TABLE IF NOT EXISTS new_year_events (
	event_key TEXT PRIMARY KEY,
	channel_id TEXT NOT NULL,
	status TEXT NOT NULL,
	message_id TEXT,
	locked_at INTEGER,
	updated_at INTEGER NOT NULL
)`;

const CREATE_SUNRISE_WORSHIPPERS_SQL = `CREATE TABLE IF NOT EXISTS sunrise_worshippers (
	year INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	prayed_at INTEGER NOT NULL,
	PRIMARY KEY (year, user_id)
)`;

const CREATE_SUNRISE_WORSHIPPERS_INDEX_SQL =
	'CREATE INDEX IF NOT EXISTS idx_sunrise_worshippers_year ON sunrise_worshippers (year, prayed_at)';

const CREATE_TIME_CAPSULES_SQL = `CREATE TABLE IF NOT EXISTS time_capsules (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	year INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	content TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	unsealed_at INTEGER,
	UNIQUE (year, user_id)
)`;

const CREATE_TIME_CAPSULES_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_time_capsules_year ON time_capsules (year, id)';

/**
 * マイグレーション未適用の環境でも動作するよう、サプライズ機能用のテーブルを冪等に作成する。
 */
export async function ensureSurpriseTables(db: ReminderDb): Promise<void> {
	await db.prepare(CREATE_NEW_YEAR_EVENTS_SQL).run();
	await db.prepare(CREATE_SUNRISE_WORSHIPPERS_SQL).run();
	await db.prepare(CREATE_SUNRISE_WORSHIPPERS_INDEX_SQL).run();
	await db.prepare(CREATE_TIME_CAPSULES_SQL).run();
	await db.prepare(CREATE_TIME_CAPSULES_INDEX_SQL).run();
}

function countdownEventKey(targetYear: number): string {
	return `countdown:${targetYear}`;
}

function sunriseEventKey(year: number): string {
	return `sunrise:${year}`;
}

function sunriseCloseEventKey(year: number): string {
	return `sunrise-close:${year}`;
}

function capsuleUnsealEventKey(year: number): string {
	return `capsule-unseal:${year}`;
}

async function claimEventLock(params: {
	db: ReminderDb;
	eventKey: string;
	channelId: string;
	nowMs: number;
}): Promise<boolean> {
	const { db, eventKey, channelId, nowMs } = params;
	await ensureSurpriseTables(db);

	const existing = await db
		.prepare('SELECT status FROM new_year_events WHERE event_key = ?')
		.bind(eventKey)
		.first<{ status: string }>();
	if (existing && (existing.status === 'sent' || existing.status === 'failed')) {
		return false;
	}

	const inserted = await db
		.prepare(
			"INSERT INTO new_year_events (event_key, channel_id, status, locked_at, updated_at) VALUES (?, ?, 'sending', ?, ?) ON CONFLICT (event_key) DO NOTHING",
		)
		.bind(eventKey, channelId, nowMs, nowMs)
		.run();

	if (inserted.meta.changes > 0) {
		return true;
	}

	const reclaimed = await db
		.prepare(
			"UPDATE new_year_events SET status = 'sending', channel_id = ?, locked_at = ?, updated_at = ? WHERE event_key = ? AND (status = 'retry' OR (status = 'sending' AND locked_at <= ?))",
		)
		.bind(channelId, nowMs, nowMs, eventKey, nowMs - EVENT_LOCK_TIMEOUT_MS)
		.run();

	return reclaimed.meta.changes > 0;
}

async function completeEventLock(params: {
	db: ReminderDb;
	eventKey: string;
	status: 'sent' | 'retry' | 'failed';
	messageId?: string | null;
	lockedAt: number;
	completedAt: number;
}): Promise<void> {
	const { db, eventKey, status, messageId, lockedAt, completedAt } = params;
	if (status === 'sent') {
		await db
			.prepare(
				"UPDATE new_year_events SET status = 'sent', message_id = ?, locked_at = NULL, updated_at = ? WHERE event_key = ?",
			)
			.bind(messageId ?? null, completedAt, eventKey)
			.run();
		return;
	}
	await db
		.prepare(
			'UPDATE new_year_events SET status = ?, locked_at = NULL, updated_at = ? WHERE event_key = ? AND locked_at = ?',
		)
		.bind(status, completedAt, eventKey, lockedAt)
		.run();
}

async function dispatchPostEventOnce(params: {
	db: ReminderDb;
	rest: Rest;
	eventKey: string;
	channelId: string;
	payload: MessagePayload;
	nonce: string;
	label: string;
	now: () => number;
}): Promise<boolean> {
	const { db, rest, eventKey, channelId, payload, nonce, label, now } = params;
	const nowMs = now();

	const claimed = await claimEventLock({ db, eventKey, channelId, nowMs });
	if (!claimed) {
		return false;
	}

	try {
		const outcome = await postMessage(rest, channelId, payload, nonce);
		const completedAt = now();

		if (outcome.type === 'ok') {
			await completeEventLock({
				db,
				eventKey,
				status: 'sent',
				messageId: outcome.messageId,
				lockedAt: nowMs,
				completedAt,
			});
			return true;
		}

		if (outcome.type === 'permanent') {
			console.error(
				`[ALERT] ${label} failed permanently: key=${eventKey}, channelId=${channelId}, ${outcome.detail}`,
			);
			await completeEventLock({ db, eventKey, status: 'failed', lockedAt: nowMs, completedAt });
			return false;
		}

		const detail = outcome.type === 'rate_limited' ? `rate_limited (${outcome.retryAfterMs}ms)` : outcome.detail;
		console.error(`${label} failed transiently: key=${eventKey}, channelId=${channelId}, ${detail}`);
		await completeEventLock({ db, eventKey, status: 'retry', lockedAt: nowMs, completedAt });
		return false;
	} catch (error) {
		console.error(`Unexpected error while sending ${label} (${eventKey}):`, error);
		await completeEventLock({ db, eventKey, status: 'retry', lockedAt: nowMs, completedAt: now() }).catch(
			(releaseError) => console.error(`Failed to release ${label} lock:`, releaseError),
		);
		return false;
	}
}

/**
 * JST 12月31日 23:59 の 1 分間だけ、次年の年越しカウントダウンメッセージを @everyone 付きで送信する。
 * 00:00 以降に遅延実行された場合は送信しない。
 */
export async function dispatchNewYearCountdown(params: {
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
	if (month !== 12 || day !== 31 || minutesOfDay !== COUNTDOWN_MINUTE_OF_DAY) {
		return false;
	}

	const targetYear = year + 1;
	return dispatchPostEventOnce({
		db: params.db,
		rest: params.rest,
		eventKey: countdownEventKey(targetYear),
		channelId,
		payload: buildCountdownPayload(year),
		nonce: `ny-cd-${targetYear}`,
		label: 'New Year countdown',
		now,
	});
}

export async function listSunriseWorshippers(db: ReminderDb, year: number): Promise<string[]> {
	await ensureSurpriseTables(db);
	const { results } = await db
		.prepare('SELECT user_id FROM sunrise_worshippers WHERE year = ? ORDER BY prayed_at ASC, rowid ASC')
		.bind(year)
		.all<{ user_id: string }>();
	return results.map((row) => row.user_id);
}

/**
 * 初日の出の参拝者を 1 人 1 回記録し、その年の全参拝者一覧を参拝順で返す。
 */
export async function recordSunrisePrayer(params: {
	db: ReminderDb;
	year: number;
	userId: string;
	now: number;
}): Promise<{ alreadyPrayed: boolean; worshippers: string[] }> {
	const { db, year, userId, now } = params;
	await ensureSurpriseTables(db);

	const inserted = await db
		.prepare(
			'INSERT INTO sunrise_worshippers (year, user_id, prayed_at) VALUES (?, ?, ?) ON CONFLICT (year, user_id) DO NOTHING',
		)
		.bind(year, userId, now)
		.run();

	const worshippers = await listSunriseWorshippers(db, year);
	return {
		alreadyPrayed: inserted.meta.changes === 0,
		worshippers,
	};
}

/**
 * JST 1月1日 06:50〜07:29 の間に、初日の出ゲリラメッセージを 1 回だけ投稿する。
 */
export async function dispatchFirstSunrise(params: {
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
	if (month !== 1 || day !== 1 || minutesOfDay < SUNRISE_OPEN_MINUTE || minutesOfDay >= SUNRISE_CLOSE_MINUTE) {
		return false;
	}

	return dispatchPostEventOnce({
		db: params.db,
		rest: params.rest,
		eventKey: sunriseEventKey(year),
		channelId,
		payload: buildSunrisePayload({ year, worshippers: [], closed: false }),
		nonce: `ny-sun-${year}`,
		label: 'First sunrise greeting',
		now,
	});
}

async function editSunriseMessageClosed(params: {
	db: ReminderDb;
	rest: Rest;
	year: number;
	now: () => number;
}): Promise<boolean> {
	const { db, rest, year, now } = params;
	await ensureSurpriseTables(db);

	const sunriseEvent = await db
		.prepare('SELECT channel_id, status, message_id FROM new_year_events WHERE event_key = ?')
		.bind(sunriseEventKey(year))
		.first<{ channel_id: string; status: string; message_id: string | null }>();
	if (sunriseEvent?.status !== 'sent' || !sunriseEvent.message_id) {
		return false;
	}

	const closeKey = sunriseCloseEventKey(year);
	const nowMs = now();
	const claimed = await claimEventLock({
		db,
		eventKey: closeKey,
		channelId: sunriseEvent.channel_id,
		nowMs,
	});
	if (!claimed) {
		return false;
	}

	try {
		const worshippers = await listSunriseWorshippers(db, year);
		const payload = buildSunrisePayload({ year, worshippers, closed: true });
		const response = await rest(
			'PATCH',
			$channels$_$messages$_,
			[sunriseEvent.channel_id, sunriseEvent.message_id],
			payload,
		);
		const completedAt = now();

		if (response.ok || response.status === 404) {
			await completeEventLock({
				db,
				eventKey: closeKey,
				status: 'sent',
				messageId: sunriseEvent.message_id,
				lockedAt: nowMs,
				completedAt,
			});
			return true;
		}

		const text = await response.text().catch(() => '');
		const detail = `status=${response.status} ${text}`.slice(0, 500);
		if (response.status === 429 || response.status >= 500) {
			console.error(`First sunrise close failed transiently: year=${year}, ${detail}`);
			await completeEventLock({ db, eventKey: closeKey, status: 'retry', lockedAt: nowMs, completedAt });
			return false;
		}

		console.error(`[ALERT] First sunrise close failed permanently: year=${year}, ${detail}`);
		await completeEventLock({ db, eventKey: closeKey, status: 'failed', lockedAt: nowMs, completedAt });
		return false;
	} catch (error) {
		console.error(`Unexpected error while closing first sunrise (${year}):`, error);
		await completeEventLock({ db, eventKey: closeKey, status: 'retry', lockedAt: nowMs, completedAt: now() }).catch(
			(releaseError) => console.error('Failed to release sunrise close lock:', releaseError),
		);
		return false;
	}
}

/**
 * JST 1月1日 07:30〜08:29 の間に、初日の出メッセージの参拝ボタンを閉鎖して最終参拝者一覧で確定させる。
 */
export async function closeFirstSunrise(params: { db: ReminderDb; rest: Rest; now?: () => number }): Promise<boolean> {
	const now = params.now ?? Date.now;
	const { date, minutesOfDay } = utcMsToJst(now());
	const { year, month, day } = parseDateString(date);
	if (
		month !== 1 ||
		day !== 1 ||
		minutesOfDay < SUNRISE_CLOSE_MINUTE ||
		minutesOfDay >= SUNRISE_CLOSE_MINUTE + SUNRISE_CLOSE_WINDOW_MINUTES
	) {
		return false;
	}

	return editSunriseMessageClosed({ db: params.db, rest: params.rest, year, now });
}

/**
 * 07:30 以降かつ Cron が動く前にボタンが押された場合に、初日の出メッセージを即時クローズする。
 */
export async function closeFirstSunriseForYear(params: {
	db: ReminderDb;
	rest: Rest;
	year: number;
	now?: () => number;
}): Promise<boolean> {
	return editSunriseMessageClosed({
		db: params.db,
		rest: params.rest,
		year: params.year,
		now: params.now ?? Date.now,
	});
}

/**
 * 指定ユーザーのタイムカプセル封印状況と、その年の総封印数を取得する（本文は一切読み出さない）。
 */
export async function getTimeCapsuleStatus(params: {
	db: ReminderDb;
	year: number;
	userId: string;
}): Promise<{ alreadySealed: boolean; totalCount: number }> {
	const { db, year, userId } = params;
	await ensureSurpriseTables(db);

	const [existing, countRow] = await Promise.all([
		db
			.prepare('SELECT 1 AS found FROM time_capsules WHERE year = ? AND user_id = ?')
			.bind(year, userId)
			.first<{ found: number }>(),
		db.prepare('SELECT COUNT(*) AS count FROM time_capsules WHERE year = ?').bind(year).first<{ count: number }>(),
	]);

	return {
		alreadySealed: existing !== null,
		totalCount: countRow?.count ?? 0,
	};
}

/**
 * タイムカプセルを 1 人 1 通だけ封印する。すでに封印済みの場合は上書きしない。
 */
export async function sealTimeCapsule(params: {
	db: ReminderDb;
	year: number;
	userId: string;
	content: string;
	now: number;
}): Promise<{ status: 'sealed' | 'already_sealed'; totalCount: number }> {
	const { db, year, userId, content, now } = params;
	await ensureSurpriseTables(db);

	const inserted = await db
		.prepare(
			'INSERT INTO time_capsules (year, user_id, content, created_at, unsealed_at) VALUES (?, ?, ?, ?, NULL) ON CONFLICT (year, user_id) DO NOTHING',
		)
		.bind(year, userId, content, now)
		.run();

	const countRow = await db
		.prepare('SELECT COUNT(*) AS count FROM time_capsules WHERE year = ?')
		.bind(year)
		.first<{ count: number }>();
	const totalCount = countRow?.count ?? 0;

	return {
		status: inserted.meta.changes > 0 ? 'sealed' : 'already_sealed',
		totalCount,
	};
}

interface RawTimeCapsuleRow {
	id: number;
	user_id: string;
	content: string;
	created_at: number;
	unsealed_at: number | null;
}

async function markCapsulesUnsealed(db: ReminderDb, ids: readonly number[], unsealedAt: number): Promise<void> {
	if (ids.length === 0) {
		return;
	}
	const placeholders = ids.map(() => '?').join(', ');
	await db
		.prepare(`UPDATE time_capsules SET unsealed_at = ? WHERE id IN (${placeholders})`)
		.bind(unsealedAt, ...ids)
		.run();
}

/**
 * JST 12月31日 21:00〜21:59 の間に、その年の年始に封印されたタイムカプセルを一斉開封する。
 * その年のカプセルが 0 件の場合は何も投稿しない。
 */
export async function dispatchTimeCapsuleUnseal(params: {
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
	if (
		month !== 12 ||
		day !== 31 ||
		minutesOfDay < TIME_CAPSULE_UNSEAL_START_MINUTE ||
		minutesOfDay >= TIME_CAPSULE_UNSEAL_START_MINUTE + TIME_CAPSULE_UNSEAL_WINDOW_MINUTES
	) {
		return false;
	}

	const { db, rest } = params;
	await ensureSurpriseTables(db);

	const { results: rows } = await db
		.prepare(
			'SELECT id, user_id, content, created_at, unsealed_at FROM time_capsules WHERE year = ? ORDER BY id ASC',
		)
		.bind(year)
		.all<RawTimeCapsuleRow>();
	if (rows.length === 0) {
		return false;
	}

	const eventKey = capsuleUnsealEventKey(year);
	const nowMs = now();
	const claimed = await claimEventLock({ db, eventKey, channelId, nowMs });
	if (!claimed) {
		return false;
	}

	try {
		const { results: latestRows } = await db
			.prepare(
				'SELECT id, user_id, content, created_at, unsealed_at FROM time_capsules WHERE year = ? ORDER BY id ASC',
			)
			.bind(year)
			.all<RawTimeCapsuleRow>();

		const pending: TimeCapsuleEntry[] = latestRows
			.filter((row) => row.unsealed_at === null)
			.map((row) => ({
				id: row.id,
				userId: row.user_id,
				content: row.content,
				createdAt: row.created_at,
			}));

		if (pending.length === 0) {
			await completeEventLock({ db, eventKey, status: 'sent', lockedAt: nowMs, completedAt: now() });
			return false;
		}

		const alreadyAnyUnsealed = latestRows.some((row) => row.unsealed_at !== null);
		const chunks = buildTimeCapsuleUnsealChunks({
			year,
			capsules: pending,
			totalCount: latestRows.length,
			includeHeader: !alreadyAnyUnsealed,
		});

		let lastMessageId: string | null = null;
		for (const chunk of chunks) {
			const outcome = await postMessage(rest, channelId, chunk.payload, chunk.nonce);
			const stepAt = now();

			if (outcome.type === 'ok') {
				lastMessageId = outcome.messageId;
				await markCapsulesUnsealed(db, chunk.ids, stepAt);
				continue;
			}

			if (outcome.type === 'permanent') {
				console.error(
					`[ALERT] Time capsule unseal failed permanently: year=${year}, channelId=${channelId}, ${outcome.detail}`,
				);
				await completeEventLock({ db, eventKey, status: 'failed', lockedAt: nowMs, completedAt: stepAt });
				return false;
			}

			const detail =
				outcome.type === 'rate_limited' ? `rate_limited (${outcome.retryAfterMs}ms)` : outcome.detail;
			console.error(`Time capsule unseal failed transiently: year=${year}, channelId=${channelId}, ${detail}`);
			await completeEventLock({ db, eventKey, status: 'retry', lockedAt: nowMs, completedAt: stepAt });
			return false;
		}

		await completeEventLock({
			db,
			eventKey,
			status: 'sent',
			messageId: lastMessageId,
			lockedAt: nowMs,
			completedAt: now(),
		});
		return true;
	} catch (error) {
		console.error(`Unexpected error while unsealing time capsules (${year}):`, error);
		await completeEventLock({ db, eventKey, status: 'retry', lockedAt: nowMs, completedAt: now() }).catch(
			(releaseError) => console.error('Failed to release time capsule unseal lock:', releaseError),
		);
		return false;
	}
}

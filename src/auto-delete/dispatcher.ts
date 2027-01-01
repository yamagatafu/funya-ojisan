import { $channels$_, $guilds$_$members$_ } from 'discord-hono';
import { MINUTE_MS } from '../reminder/date.ts';
import { postMessage, type Rest } from '../reminder/dispatcher.ts';
import type { ReminderDb } from '../types.ts';
import {
	type AutoDeleteRule,
	autoDeleteCancelNonce,
	autoDeleteScheduleNonce,
	buildAutoDeleteCancelledPayload,
	buildAutoDeleteScheduledPayload,
	parseAutoDeleteRules,
} from './rules.ts';

/** Discord JSON Error Codes */
const DISCORD_ERROR_UNKNOWN_CHANNEL = 10003;
const DISCORD_ERROR_UNKNOWN_GUILD = 10004;
const DISCORD_ERROR_UNKNOWN_MEMBER = 10007;

const LOCK_TIMEOUT_MS = 2 * MINUTE_MS;
const FORBIDDEN_DELETE_RETRY_DELAY_MS = 10 * MINUTE_MS;
const DEFAULT_RATE_LIMIT_DELAY_MS = MINUTE_MS;
const NOTICE_SKIPPED_MARKER = 'skipped';

export type AutoDeleteStatus = 'watching' | 'pending_delete' | 'cancel_notify' | 'deleted';

export interface AutoDeleteRow {
	channel_id: string;
	user_id: string;
	guild_id: string | null;
	status: AutoDeleteStatus;
	delete_at: number | null;
	notice_message_id: string | null;
	retry_after: number | null;
	locked_at: number | null;
	updated_at: number;
}

const CREATE_CHANNEL_AUTO_DELETIONS_SQL = `CREATE TABLE IF NOT EXISTS channel_auto_deletions (
	channel_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	guild_id TEXT,
	status TEXT NOT NULL,
	delete_at INTEGER,
	notice_message_id TEXT,
	retry_after INTEGER,
	locked_at INTEGER,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (channel_id, user_id)
)`;

/**
 * マイグレーション未適用の環境でも動作するよう、テーブルを冪等に作成する。
 */
export async function ensureAutoDeleteTable(db: ReminderDb): Promise<void> {
	await db.prepare(CREATE_CHANNEL_AUTO_DELETIONS_SQL).run();
}

function extractDiscordErrorCode(text: string): number | null {
	try {
		const parsed: unknown = JSON.parse(text);
		if (typeof parsed === 'object' && parsed !== null && 'code' in parsed && typeof parsed.code === 'number') {
			return parsed.code;
		}
	} catch {
		// 非 JSON 応答は無視
	}
	return null;
}

function isUnknownChannelPermanentDetail(detail: string): boolean {
	if (!detail.startsWith('status=404 ')) {
		return false;
	}
	const jsonStart = detail.indexOf('{');
	if (jsonStart === -1) {
		return false;
	}
	return extractDiscordErrorCode(detail.slice(jsonStart)) === DISCORD_ERROR_UNKNOWN_CHANNEL;
}

async function parseRetryAfterMs(response: { headers: Headers; text(): Promise<string> }): Promise<{
	retryAfterMs: number;
	bodyText: string;
}> {
	const bodyText = await response.text().catch(() => '');
	const header = Number(response.headers.get('retry-after'));
	if (Number.isFinite(header) && header > 0) {
		return { retryAfterMs: Math.ceil(header * 1000), bodyText };
	}
	try {
		const parsed: unknown = JSON.parse(bodyText);
		if (typeof parsed === 'object' && parsed !== null && 'retry_after' in parsed) {
			const seconds = Number(parsed.retry_after);
			if (Number.isFinite(seconds) && seconds > 0) {
				return { retryAfterMs: Math.ceil(seconds * 1000), bodyText };
			}
		}
	} catch {
		// 非 JSON 応答は既定値
	}
	return { retryAfterMs: DEFAULT_RATE_LIMIT_DELAY_MS, bodyText };
}

type ChannelGuildOutcome =
	| { type: 'ok'; guildId: string }
	| { type: 'channel_deleted' }
	| { type: 'not_guild_channel' }
	| { type: 'error'; detail: string };

async function fetchChannelGuildId(rest: Rest, channelId: string): Promise<ChannelGuildOutcome> {
	let response: Awaited<ReturnType<Rest>>;
	try {
		response = await rest('GET', $channels$_, [channelId]);
	} catch (error) {
		return { type: 'error', detail: String(error) };
	}

	if (response.ok) {
		const body: unknown = await response.json().catch(() => null);
		if (body === null || typeof body !== 'object') {
			return { type: 'error', detail: 'Invalid channel JSON response' };
		}
		if ('guild_id' in body && typeof body.guild_id === 'string' && body.guild_id.length > 0) {
			return { type: 'ok', guildId: body.guild_id };
		}
		return { type: 'not_guild_channel' };
	}

	const text = await response.text().catch(() => '');
	if (response.status === 404 && extractDiscordErrorCode(text) === DISCORD_ERROR_UNKNOWN_CHANNEL) {
		return { type: 'channel_deleted' };
	}
	return { type: 'error', detail: `status=${response.status} ${text}`.slice(0, 500) };
}

type MemberPresenceOutcome =
	| { type: 'present' }
	| { type: 'absent' }
	| { type: 'error'; detail: string; permanent: boolean };

/**
 * サーバーに対象メンバーが在籍しているかを確認する。
 * 一時的な通信障害や 5xx / 429 で誤って削除タイマーが動かないよう、
 * HTTP 404 かつ Discord エラーコード 10007 (Unknown Member) のときのみ `absent` と判定する。
 */
async function checkGuildMemberPresence(rest: Rest, guildId: string, userId: string): Promise<MemberPresenceOutcome> {
	let response: Awaited<ReturnType<Rest>>;
	try {
		response = await rest('GET', $guilds$_$members$_, [guildId, userId]);
	} catch (error) {
		return { type: 'error', detail: String(error), permanent: false };
	}

	if (response.ok) {
		return { type: 'present' };
	}

	const text = await response.text().catch(() => '');
	const code = extractDiscordErrorCode(text);
	if (response.status === 404 && code === DISCORD_ERROR_UNKNOWN_MEMBER) {
		return { type: 'absent' };
	}

	const permanent = response.status === 403 || (response.status === 404 && code === DISCORD_ERROR_UNKNOWN_GUILD);
	return {
		type: 'error',
		detail: `status=${response.status} ${text}`.slice(0, 500),
		permanent,
	};
}

type DeleteChannelOutcome =
	| { type: 'deleted' }
	| { type: 'rate_limited'; retryAfterMs: number; detail: string }
	| { type: 'forbidden'; detail: string }
	| { type: 'transient'; detail: string };

async function deleteChannel(rest: Rest, channelId: string): Promise<DeleteChannelOutcome> {
	let response: Awaited<ReturnType<Rest>>;
	try {
		response = await rest('DELETE', $channels$_, [channelId]);
	} catch (error) {
		return { type: 'transient', detail: String(error) };
	}

	if (response.ok) {
		return { type: 'deleted' };
	}

	if (response.status === 429) {
		const { retryAfterMs, bodyText } = await parseRetryAfterMs(response);
		return {
			type: 'rate_limited',
			retryAfterMs,
			detail: `status=429 ${bodyText}`.slice(0, 500),
		};
	}

	const text = await response.text().catch(() => '');
	const code = extractDiscordErrorCode(text);
	if (response.status === 404 && code === DISCORD_ERROR_UNKNOWN_CHANNEL) {
		return { type: 'deleted' };
	}

	const detail = `status=${response.status} ${text}`.slice(0, 500);
	if (response.status === 403) {
		return { type: 'forbidden', detail };
	}
	return { type: 'transient', detail };
}

async function claimRuleRow(db: ReminderDb, rule: AutoDeleteRule, claimedAt: number): Promise<AutoDeleteRow | null> {
	await db
		.prepare(
			"INSERT INTO channel_auto_deletions (channel_id, user_id, guild_id, status, delete_at, notice_message_id, retry_after, locked_at, updated_at) VALUES (?, ?, NULL, 'watching', NULL, NULL, NULL, NULL, ?) ON CONFLICT (channel_id, user_id) DO NOTHING",
		)
		.bind(rule.channelId, rule.userId, claimedAt)
		.run();

	return db
		.prepare(
			"UPDATE channel_auto_deletions SET locked_at = ?, updated_at = ? WHERE channel_id = ? AND user_id = ? AND status != 'deleted' AND (locked_at IS NULL OR locked_at <= ?) RETURNING *",
		)
		.bind(claimedAt, claimedAt, rule.channelId, rule.userId, claimedAt - LOCK_TIMEOUT_MS)
		.first<AutoDeleteRow>();
}

async function releaseLock(
	db: ReminderDb,
	channelId: string,
	userId: string,
	claimedAt: number,
	nowMs: number,
): Promise<void> {
	await db
		.prepare(
			'UPDATE channel_auto_deletions SET locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?',
		)
		.bind(nowMs, channelId, userId, claimedAt)
		.run();
}

async function markChannelDeleted(
	db: ReminderDb,
	rule: AutoDeleteRule,
	claimedAt: number,
	nowMs: number,
): Promise<void> {
	await db
		.prepare(
			"UPDATE channel_auto_deletions SET status = 'deleted', delete_at = NULL, notice_message_id = NULL, retry_after = NULL, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?",
		)
		.bind(nowMs, rule.channelId, rule.userId, claimedAt)
		.run();
}

/** 予告メッセージを送信し、結果に応じて D1 の状態を確定・ロック解放する */
async function sendScheduledNoticeAndFinalize(params: {
	db: ReminderDb;
	rest: Rest;
	rule: AutoDeleteRule;
	deleteAt: number;
	claimedAt: number;
	now: () => number;
}): Promise<void> {
	const { db, rest, rule, deleteAt, claimedAt, now } = params;
	const outcome = await postMessage(
		rest,
		rule.channelId,
		buildAutoDeleteScheduledPayload({ userId: rule.userId, deleteAt }),
		autoDeleteScheduleNonce(rule.channelId, deleteAt),
	);
	const completedAt = now();

	if (outcome.type === 'ok') {
		await db
			.prepare(
				'UPDATE channel_auto_deletions SET notice_message_id = ?, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?',
			)
			.bind(outcome.messageId, completedAt, rule.channelId, rule.userId, claimedAt)
			.run();
		return;
	}

	if (outcome.type === 'permanent') {
		if (isUnknownChannelPermanentDetail(outcome.detail)) {
			await markChannelDeleted(db, rule, claimedAt, completedAt);
			return;
		}
		console.error(
			`[ALERT] Failed permanently to post auto-delete notice (will still delete at deadline): channelId=${rule.channelId}, userId=${rule.userId}, ${outcome.detail}`,
		);
		await db
			.prepare(
				'UPDATE channel_auto_deletions SET notice_message_id = ?, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?',
			)
			.bind(NOTICE_SKIPPED_MARKER, completedAt, rule.channelId, rule.userId, claimedAt)
			.run();
		return;
	}

	const detail = outcome.type === 'rate_limited' ? `rate_limited (${outcome.retryAfterMs}ms)` : outcome.detail;
	console.error(
		`Failed transiently to post auto-delete notice (will retry next tick): channelId=${rule.channelId}, userId=${rule.userId}, ${detail}`,
	);
	await releaseLock(db, rule.channelId, rule.userId, claimedAt, completedAt);
}

/** 再参加によるキャンセル通知を送信し、結果に応じて D1 の状態を確定・ロック解放する */
async function sendCancelNoticeAndFinalize(params: {
	db: ReminderDb;
	rest: Rest;
	rule: AutoDeleteRule;
	cancelledDeleteAt: number;
	claimedAt: number;
	now: () => number;
}): Promise<void> {
	const { db, rest, rule, cancelledDeleteAt, claimedAt, now } = params;
	const outcome = await postMessage(
		rest,
		rule.channelId,
		buildAutoDeleteCancelledPayload({ userId: rule.userId }),
		autoDeleteCancelNonce(rule.channelId, cancelledDeleteAt),
	);
	const completedAt = now();

	if (outcome.type === 'ok') {
		await db
			.prepare(
				"UPDATE channel_auto_deletions SET status = 'watching', delete_at = NULL, notice_message_id = NULL, retry_after = NULL, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?",
			)
			.bind(completedAt, rule.channelId, rule.userId, claimedAt)
			.run();
		return;
	}

	if (outcome.type === 'permanent') {
		if (isUnknownChannelPermanentDetail(outcome.detail)) {
			await markChannelDeleted(db, rule, claimedAt, completedAt);
			return;
		}
		console.error(
			`[ALERT] Failed permanently to post auto-delete cancellation notice (deletion cancelled): channelId=${rule.channelId}, userId=${rule.userId}, ${outcome.detail}`,
		);
		await db
			.prepare(
				"UPDATE channel_auto_deletions SET status = 'watching', delete_at = NULL, notice_message_id = NULL, retry_after = NULL, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?",
			)
			.bind(completedAt, rule.channelId, rule.userId, claimedAt)
			.run();
		return;
	}

	const detail = outcome.type === 'rate_limited' ? `rate_limited (${outcome.retryAfterMs}ms)` : outcome.detail;
	console.error(
		`Failed transiently to post auto-delete cancellation notice (deletion disarmed, will retry notice): channelId=${rule.channelId}, userId=${rule.userId}, ${detail}`,
	);
	await db
		.prepare(
			"UPDATE channel_auto_deletions SET status = 'cancel_notify', delete_at = ?, notice_message_id = NULL, retry_after = NULL, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?",
		)
		.bind(cancelledDeleteAt, completedAt, rule.channelId, rule.userId, claimedAt)
		.run();
}

async function scheduleDeletionOnAbsent(params: {
	db: ReminderDb;
	rest: Rest;
	rule: AutoDeleteRule;
	claimedAt: number;
	now: () => number;
}): Promise<void> {
	const { db, rest, rule, claimedAt, now } = params;
	const detectedAt = now();
	const deleteAt = detectedAt + rule.delayMs;

	const updated = await db
		.prepare(
			"UPDATE channel_auto_deletions SET status = 'pending_delete', delete_at = ?, notice_message_id = NULL, retry_after = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?",
		)
		.bind(deleteAt, detectedAt, rule.channelId, rule.userId, claimedAt)
		.run();
	if (updated.meta.changes === 0) {
		return;
	}

	await sendScheduledNoticeAndFinalize({ db, rest, rule, deleteAt, claimedAt, now });
}

async function processRule(params: {
	db: ReminderDb;
	rest: Rest;
	rule: AutoDeleteRule;
	now: () => number;
}): Promise<void> {
	const { db, rest, rule, now } = params;
	const claimedAt = now();
	const row = await claimRuleRow(db, rule, claimedAt);
	if (!row) {
		return;
	}

	try {
		let guildId = row.guild_id;
		if (!guildId) {
			const channelOutcome = await fetchChannelGuildId(rest, rule.channelId);
			if (channelOutcome.type === 'channel_deleted') {
				await markChannelDeleted(db, rule, claimedAt, now());
				return;
			}
			if (channelOutcome.type === 'not_guild_channel') {
				console.error(
					`[ALERT] Configured auto-delete channel is not a guild channel: channelId=${rule.channelId}`,
				);
				await markChannelDeleted(db, rule, claimedAt, now());
				return;
			}
			if (channelOutcome.type === 'error') {
				console.error(
					`Failed to resolve guild_id for auto-delete channel: channelId=${rule.channelId}, ${channelOutcome.detail}`,
				);
				await releaseLock(db, rule.channelId, rule.userId, claimedAt, now());
				return;
			}
			guildId = channelOutcome.guildId;
			await db
				.prepare(
					'UPDATE channel_auto_deletions SET guild_id = ?, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?',
				)
				.bind(guildId, now(), rule.channelId, rule.userId, claimedAt)
				.run();
		}

		const presence = await checkGuildMemberPresence(rest, guildId, rule.userId);
		if (presence.type === 'error') {
			const prefix = presence.permanent ? '[ALERT] ' : '';
			console.error(
				`${prefix}Failed to check guild member presence for auto-delete: guildId=${guildId}, userId=${rule.userId}, channelId=${rule.channelId}, ${presence.detail}`,
			);
			await releaseLock(db, rule.channelId, rule.userId, claimedAt, now());
			return;
		}

		switch (row.status) {
			case 'watching': {
				if (presence.type === 'present') {
					await releaseLock(db, rule.channelId, rule.userId, claimedAt, now());
					return;
				}
				await scheduleDeletionOnAbsent({ db, rest, rule, claimedAt, now });
				return;
			}

			case 'cancel_notify': {
				if (presence.type === 'absent') {
					await scheduleDeletionOnAbsent({ db, rest, rule, claimedAt, now });
					return;
				}
				await sendCancelNoticeAndFinalize({
					db,
					rest,
					rule,
					cancelledDeleteAt: row.delete_at ?? now(),
					claimedAt,
					now,
				});
				return;
			}

			case 'pending_delete': {
				if (presence.type === 'present') {
					await sendCancelNoticeAndFinalize({
						db,
						rest,
						rule,
						cancelledDeleteAt: row.delete_at ?? now(),
						claimedAt,
						now,
					});
					return;
				}

				const currentMs = now();
				const deleteAt = row.delete_at ?? currentMs + rule.delayMs;
				if (currentMs < deleteAt) {
					if (row.notice_message_id === null) {
						await sendScheduledNoticeAndFinalize({ db, rest, rule, deleteAt, claimedAt, now });
						return;
					}
					await releaseLock(db, rule.channelId, rule.userId, claimedAt, currentMs);
					return;
				}

				if (row.retry_after !== null && currentMs < row.retry_after) {
					await releaseLock(db, rule.channelId, rule.userId, claimedAt, currentMs);
					return;
				}

				const deleteOutcome = await deleteChannel(rest, rule.channelId);
				const afterDeleteMs = now();
				switch (deleteOutcome.type) {
					case 'deleted':
						await markChannelDeleted(db, rule, claimedAt, afterDeleteMs);
						return;
					case 'rate_limited':
						console.error(
							`Rate limited while auto-deleting channel: channelId=${rule.channelId}, retryAfterMs=${deleteOutcome.retryAfterMs}`,
						);
						await db
							.prepare(
								'UPDATE channel_auto_deletions SET retry_after = ?, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?',
							)
							.bind(
								afterDeleteMs + deleteOutcome.retryAfterMs,
								afterDeleteMs,
								rule.channelId,
								rule.userId,
								claimedAt,
							)
							.run();
						return;
					case 'forbidden':
						console.error(
							`[ALERT] Missing permissions or 2FA required to auto-delete channel (will retry in 10m): channelId=${rule.channelId}, ${deleteOutcome.detail}`,
						);
						await db
							.prepare(
								'UPDATE channel_auto_deletions SET retry_after = ?, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?',
							)
							.bind(
								afterDeleteMs + FORBIDDEN_DELETE_RETRY_DELAY_MS,
								afterDeleteMs,
								rule.channelId,
								rule.userId,
								claimedAt,
							)
							.run();
						return;
					case 'transient':
						console.error(
							`Failed transiently to auto-delete channel (will retry next tick): channelId=${rule.channelId}, ${deleteOutcome.detail}`,
						);
						await db
							.prepare(
								'UPDATE channel_auto_deletions SET retry_after = NULL, locked_at = NULL, updated_at = ? WHERE channel_id = ? AND user_id = ? AND locked_at = ?',
							)
							.bind(afterDeleteMs, rule.channelId, rule.userId, claimedAt)
							.run();
						return;
				}
				return;
			}

			case 'deleted':
				await releaseLock(db, rule.channelId, rule.userId, claimedAt, now());
				return;
		}
	} catch (error) {
		console.error(
			`Unexpected error while processing auto-delete rule (channelId=${rule.channelId}, userId=${rule.userId}):`,
			error,
		);
		await releaseLock(db, rule.channelId, rule.userId, claimedAt, now()).catch((releaseError) =>
			console.error('Failed to release auto-delete lock:', releaseError),
		);
	}
}

/** Cron から毎分呼ばれる対象メンバー退出監視・チャンネル自動削除処理 */
export async function runAutoDeleteCron(params: {
	db: ReminderDb | undefined;
	rest: Rest;
	rulesRaw: string | undefined;
	now?: () => number;
}): Promise<void> {
	const rules = parseAutoDeleteRules(params.rulesRaw);
	if (rules.length === 0) {
		return;
	}
	if (!params.db) {
		console.error('REMINDER_DB binding is not configured.');
		return;
	}

	await ensureAutoDeleteTable(params.db);
	const now = params.now ?? Date.now;
	for (const rule of rules) {
		await processRule({
			db: params.db,
			rest: params.rest,
			rule,
			now,
		});
	}
}

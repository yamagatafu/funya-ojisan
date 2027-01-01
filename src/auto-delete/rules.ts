import { MINUTE_MS } from '../reminder/date.ts';
import { discordTimestamp } from '../reminder/format.ts';
import type { MessagePayload } from '../reminder/message.ts';

export interface AutoDeleteRule {
	userId: string;
	channelId: string;
	delayMs: number;
}

const SNOWFLAKE_PATTERN = /^\d{15,22}$/;
const DELAY_PATTERN = /^(\d+)(s|sec|m|min|h|hr|d)$/i;

const UNIT_MS: Record<string, number> = {
	s: 1_000,
	sec: 1_000,
	m: MINUTE_MS,
	min: MINUTE_MS,
	h: 60 * MINUTE_MS,
	hr: 60 * MINUTE_MS,
	d: 24 * 60 * MINUTE_MS,
};

export function parseDelayMs(raw: string): number | null {
	const match = DELAY_PATTERN.exec(raw.trim());
	if (!match) {
		return null;
	}
	const amount = Number(match[1]);
	const unit = match[2]!.toLowerCase();
	const multiplier = UNIT_MS[unit];
	if (!Number.isSafeInteger(amount) || amount <= 0 || !multiplier) {
		return null;
	}
	const ms = amount * multiplier;
	return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * 環境変数 `AUTO_DELETE_RULES` ("<user_id>:<channel_id>:<delay>" のカンマ区切り) を解析する。
 * 不正な要素はエラーログを出してスキップし、同一 (channelId, userId) の重複は先勝ちにする。
 */
export function parseAutoDeleteRules(raw: string | undefined): AutoDeleteRule[] {
	if (!raw?.trim()) {
		return [];
	}

	const rules: AutoDeleteRule[] = [];
	const seen = new Set<string>();

	for (const entry of raw.split(',')) {
		const trimmed = entry.trim();
		if (!trimmed) {
			continue;
		}
		const parts = trimmed.split(':').map((part) => part.trim());
		if (parts.length !== 3) {
			console.error(`[ALERT] Invalid AUTO_DELETE_RULES entry (expected userId:channelId:delay): ${trimmed}`);
			continue;
		}
		const [userId, channelId, delayText] = parts as [string, string, string];
		const delayMs = parseDelayMs(delayText);
		if (!SNOWFLAKE_PATTERN.test(userId) || !SNOWFLAKE_PATTERN.test(channelId) || delayMs === null) {
			console.error(`[ALERT] Invalid AUTO_DELETE_RULES values: ${trimmed}`);
			continue;
		}
		const key = `${channelId}:${userId}`;
		if (seen.has(key)) {
			console.error(`[ALERT] Duplicate AUTO_DELETE_RULES entry ignored: ${trimmed}`);
			continue;
		}
		seen.add(key);
		rules.push({ userId, channelId, delayMs });
	}

	return rules;
}

function snowflakeToBase36(id: string): string {
	return BigInt(id).toString(36);
}

function epochSecToBase36(ms: number): string {
	return Math.max(0, Math.floor(ms / 1000)).toString(36);
}

/** 退出検知時の予告メッセージ用 nonce (25 文字以内) */
export function autoDeleteScheduleNonce(channelId: string, deleteAt: number): string {
	return `aw-${snowflakeToBase36(channelId)}-${epochSecToBase36(deleteAt)}`.slice(0, 25);
}

/** 再参加時のキャンセル通知用 nonce (25 文字以内) */
export function autoDeleteCancelNonce(channelId: string, deleteAt: number): string {
	return `ac-${snowflakeToBase36(channelId)}-${epochSecToBase36(deleteAt)}`.slice(0, 25);
}

export function buildAutoDeleteScheduledPayload(params: { userId: string; deleteAt: number }): MessagePayload {
	return {
		content: [
			'⚠️ **チャンネル自動削除予告**',
			`<@${params.userId}> がサーバーを退出したため、このチャンネルは ${discordTimestamp(params.deleteAt, 'R')}（${discordTimestamp(params.deleteAt, 'F')}）に自動で削除されます。`,
			'-# 削除予定時刻までにサーバーへ再参加すると、自動削除はキャンセルされます。',
		].join('\n'),
		allowed_mentions: { parse: [] },
	};
}

export function buildAutoDeleteCancelledPayload(params: { userId: string }): MessagePayload {
	return {
		content: [
			'✅ **チャンネル自動削除をキャンセルしました**',
			`<@${params.userId}> がサーバーに再参加したため、予定されていたこのチャンネルの自動削除はキャンセルされました。`,
		].join('\n'),
		allowed_mentions: { parse: [] },
	};
}

import { makeBooleanOption, makeMessageCommand, makeSlashCommand, makeStringOption } from 'discord-hono';
import { type DiceCalculationResult, match, roll } from 'trpg-dice-roller';
import { factory } from '../factory.ts';
import { truncate } from '../reminder/format.ts';

export const DICE_COMMAND_NAME = 'dice';
export const DICE_MESSAGE_COMMAND_NAME = 'ダイスを振る';

const EXPRESSION_OPTION = 'expression';
const SECRET_OPTION = 'secret';

/** 1回のロールで許容する式の最大長 (スラッシュコマンド向け) */
export const MAX_EXPRESSION_LENGTH = 200;
/** 1つのダイス表記で振れる個数の上限 */
export const MAX_DICE_COUNT = 100;
/** 1つのダイスの面数の上限 */
export const MAX_DICE_SIDES = 10000;
/** 入れ子ダイス (例: 1d2d3) で許容するセクション数の上限 */
export const MAX_NESTED_PARTS = 3;
/** 詳細出力の最大文字数 (Discord の 2000 文字制限に収めるため) */
const MAX_DETAIL_LENGTH = 1500;

const DICE_FORMAT_HELP = '例: `2d6`, `1d100`, `2d6 + 1d8 - 3`';

type DiceRollResult = { ok: true; content: string } | { ok: false; message: string };

/**
 * 入力文字列内のダイス表記を走査し、CPU 負荷や結果爆発を防ぐため個数・面数・入れ子段数を検証する。
 */
function validateDiceNotation(text: string): string | null {
	const nestedMatches = text.match(/\d+(?:d\d+)+/gi);
	if (!nestedMatches) {
		return null;
	}
	for (const token of nestedMatches) {
		const parts = token.split(/d/i);
		if (parts.length > MAX_NESTED_PARTS) {
			return `入れ子のダイスは ${MAX_NESTED_PARTS - 1} 段階までにしてください。`;
		}
		for (const part of parts) {
			const num = Number(part);
			if (!Number.isSafeInteger(num) || num < 1) {
				return 'ダイスの個数と面数は 1 以上で指定してください。';
			}
		}
		const count = Number(parts[0]);
		if (count > MAX_DICE_COUNT) {
			return `1 回に振れるダイスは ${MAX_DICE_COUNT} 個までです。`;
		}
		for (let i = 1; i < parts.length; i++) {
			const sides = Number(parts[i]);
			if (sides > MAX_DICE_SIDES) {
				return `ダイスの面数は ${MAX_DICE_SIDES} 面までです。`;
			}
		}
		// 入れ子ダイスでは前段の最大値だけ次段が振られるため、合計ロール数も抑える
		if (parts.length > 2) {
			const maxSecondCount = Number(parts[0]) * Number(parts[1]);
			if (maxSecondCount > MAX_DICE_COUNT) {
				return `入れ子ダイスの展開後の個数が上限 (${MAX_DICE_COUNT} 個) を超える可能性があります。`;
			}
		}
	}
	return null;
}

/**
 * ダイスロール結果を Discord メッセージ向けに整形する。
 */
function formatDiceResult(result: DiceCalculationResult, sourceUrl?: string): string {
	const rawDetail = result.output.length <= MAX_DETAIL_LENGTH ? result.output : result.output_short;
	const detail = truncate(rawDetail, MAX_DETAIL_LENGTH);
	const lines = [`🎲 \`${result.dice}\` → **${result.result}**`, detail];
	if (sourceUrl) {
		lines.push(`-# 元メッセージ: ${sourceUrl}`);
	}
	return lines.join('\n');
}

/**
 * テキストからダイス式を抽出・検証してロールを実行する共通ヘルパー。
 */
function executeDiceRoll(
	text: string,
	options: { emptyMessage: string; enforceLengthLimit: boolean; sourceUrl?: string },
): DiceRollResult {
	const trimmed = text.trim();
	if (!trimmed) {
		return { ok: false, message: options.emptyMessage };
	}
	if (options.enforceLengthLimit && trimmed.length > MAX_EXPRESSION_LENGTH) {
		return { ok: false, message: `ダイス式は ${MAX_EXPRESSION_LENGTH} 文字以内で指定してください。` };
	}
	if (!match(trimmed)) {
		return { ok: false, message: `${options.emptyMessage}\n${DICE_FORMAT_HELP}` };
	}
	const limitError = validateDiceNotation(trimmed);
	if (limitError) {
		return { ok: false, message: limitError };
	}

	let rolled: DiceCalculationResult | null;
	try {
		rolled = roll(trimmed);
	} catch {
		return { ok: false, message: `ダイス式を計算できませんでした。\n${DICE_FORMAT_HELP}` };
	}
	if (!rolled) {
		return { ok: false, message: `${options.emptyMessage}\n${DICE_FORMAT_HELP}` };
	}
	return { ok: true, content: formatDiceResult(rolled, options.sourceUrl) };
}

/** `/dice` スラッシュコマンド */
export const diceCommand = factory.command(
	makeSlashCommand(DICE_COMMAND_NAME, 'TRPG のダイスを振ります').options([
		makeStringOption(EXPRESSION_OPTION, 'ダイス式（例: 2d6 + 1d8 - 3）').required(true),
		makeBooleanOption(SECRET_OPTION, '自分だけに結果を表示する（シークレットダイス）'),
	]),
	(c) => {
		const expression = typeof c.var[EXPRESSION_OPTION] === 'string' ? c.var[EXPRESSION_OPTION] : '';
		const secret = c.var[SECRET_OPTION] === true;
		const outcome = executeDiceRoll(expression, {
			emptyMessage: 'ダイス式を読み取れませんでした。',
			enforceLengthLimit: true,
		});
		if (!outcome.ok) {
			return c.flags('EPHEMERAL').res({ content: outcome.message, allowed_mentions: { parse: [] } });
		}
		const responder = secret ? c.flags('EPHEMERAL') : c;
		return responder.res({ content: outcome.content, allowed_mentions: { parse: [] } });
	},
);

/** メッセージコンテキストメニューコマンド「ダイスを振る」 */
export const diceMessageCommand = factory.command(makeMessageCommand(DICE_MESSAGE_COMMAND_NAME), (c) => {
	const messageId = c.interaction.data.target_id;
	const message = c.interaction.data.resolved.messages[messageId];
	if (!message) {
		return c.flags('EPHEMERAL').res('対象のメッセージを取得できませんでした。');
	}
	const guildId = c.interaction.guild_id;
	const channelId = message.channel_id ?? c.interaction.channel?.id ?? c.interaction.channel_id;
	const sourceUrl =
		guildId && channelId ? `https://discord.com/channels/${guildId}/${channelId}/${messageId}` : undefined;

	const outcome = executeDiceRoll(message.content ?? '', {
		emptyMessage: 'このメッセージにはダイス式が見つかりませんでした。',
		enforceLengthLimit: false,
		sourceUrl,
	});
	if (!outcome.ok) {
		return c.flags('EPHEMERAL').res({ content: outcome.message, allowed_mentions: { parse: [] } });
	}
	return c.res({ content: outcome.content, allowed_mentions: { parse: [] } });
});

export const diceHandlers = [diceCommand, diceMessageCommand];

import {
	ApplicationCommandOptionType,
	ApplicationCommandType,
	InteractionResponseType,
	InteractionType,
	MessageFlags,
} from 'discord-api-types/v10';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { factory } from '../src/factory.ts';
import {
	DICE_COMMAND_NAME,
	DICE_MESSAGE_COMMAND_NAME,
	diceHandlers,
	MAX_DICE_COUNT,
	MAX_DICE_SIDES,
	MAX_EXPRESSION_LENGTH,
} from '../src/handlers/dice.ts';
import { createTestDb } from './helpers/d1.ts';
import {
	baseInteractionFields,
	CHANNEL_ID,
	createApp,
	createEnv,
	createExecutionContext,
	createInteractionRequest,
	GUILD_ID,
} from './helpers/interaction.ts';

const MESSAGE_ID = '500000000000000000';

interface InteractionResponseBody {
	type: number;
	data?: {
		content?: string;
		flags?: number;
		allowed_mentions?: { parse?: string[] };
	};
}

function slashDiceInteraction(expression: string, secret?: boolean) {
	const options: { name: string; type: number; value: string | boolean }[] = [
		{ name: 'expression', type: ApplicationCommandOptionType.String, value: expression },
	];
	if (secret !== undefined) {
		options.push({ name: 'secret', type: ApplicationCommandOptionType.Boolean, value: secret });
	}
	return {
		...baseInteractionFields({}),
		type: InteractionType.ApplicationCommand,
		data: {
			id: '700000000000000001',
			name: DICE_COMMAND_NAME,
			type: ApplicationCommandType.ChatInput,
			options,
		},
	};
}

function messageDiceInteraction(content: string | null, options: { guildId?: string } = {}) {
	const base = baseInteractionFields({});
	const resolvedMessages =
		content === null
			? {}
			: {
					[MESSAGE_ID]: {
						id: MESSAGE_ID,
						channel_id: CHANNEL_ID,
						content,
					},
				};
	return {
		...base,
		guild_id: 'guildId' in options ? options.guildId : base.guild_id,
		type: InteractionType.ApplicationCommand,
		data: {
			id: '700000000000000002',
			name: DICE_MESSAGE_COMMAND_NAME,
			type: ApplicationCommandType.Message,
			target_id: MESSAGE_ID,
			resolved: {
				messages: resolvedMessages,
			},
		},
	};
}

async function send(interaction: Record<string, unknown>): Promise<InteractionResponseBody> {
	const db = createTestDb();
	const app = createApp(diceHandlers);
	const { ctx } = createExecutionContext();
	const res = await app.fetch(createInteractionRequest(interaction), createEnv(db), ctx);
	expect(res.status).toBe(200);
	return (await res.json()) as InteractionResponseBody;
}

describe('dice handlers', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('registers /dice slash command and message context menu command', () => {
		const commands: unknown = JSON.parse(JSON.stringify(factory.getCommands(diceHandlers)));
		expect(commands).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					name: DICE_COMMAND_NAME,
				}),
				expect.objectContaining({
					name: DICE_MESSAGE_COMMAND_NAME,
					type: ApplicationCommandType.Message,
				}),
			]),
		);
	});

	describe('/dice', () => {
		it('rolls a dice expression and responds publicly', async () => {
			// Math.random() = 0.5 -> floor(0.5 * 6) + 1 = 4, floor(0.5 * 8) + 1 = 5
			vi.spyOn(Math, 'random').mockReturnValue(0.5);

			const body = await send(slashDiceInteraction('2d6 + 1d8 - 3'));

			expect(body.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(body.data?.flags).toBeUndefined();
			expect(body.data?.allowed_mentions).toEqual({ parse: [] });
			expect(body.data?.content).toContain('🎲 `2d6 + 1d8 - 3` → **10**');
			expect(body.data?.content).toContain('(4 + 4) + (5) - 3 = 10');
		});

		it('responds ephemerally when secret is true', async () => {
			vi.spyOn(Math, 'random').mockReturnValue(0);

			const body = await send(slashDiceInteraction('1d100', true));

			expect(body.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(body.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(body.data?.content).toContain('🎲 `1d100` → **1**');
		});

		it('evaluates nested dice, square roots, and exponentiation without new Function', async () => {
			vi.spyOn(Math, 'random').mockReturnValue(0.4); // 1d10 -> 5, 2d10 -> 5+5 = 10 -> sqrt(10) ... use 1d9? 0.4 -> floor(0.4*10)+1=5

			const nested = await send(slashDiceInteraction('1d2d3'));
			expect(nested.data?.flags).toBeUndefined();
			expect(nested.data?.content).toContain('🎲 `1d2d3` →');

			// 2d10: 5+5=10 -> (√(10)*5)**2 -> (3.162277*5)^2 = 250
			const sqrtPower = await send(slashDiceInteraction('(√(2d10)*5)**2'));
			expect(sqrtPower.data?.flags).toBeUndefined();
			expect(sqrtPower.data?.content).toContain('🎲 `(√(2d10)*5)**2` → **250**');
		});

		it('rejects text without dice expressions', async () => {
			const body = await send(slashDiceInteraction('hello world'));
			expect(body.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(body.data?.content).toContain('ダイス式を読み取れませんでした');
		});

		it.each([
			['0d6', '1 以上で指定'],
			['1d0', '1 以上で指定'],
			[`${MAX_DICE_COUNT + 1}d6`, `${MAX_DICE_COUNT} 個まで`],
			[`1d${MAX_DICE_SIDES + 1}`, `${MAX_DICE_SIDES} 面まで`],
			['1d2d3d4', '入れ子のダイスは'],
			['20d10d6', '展開後の個数'],
			['1d6'.repeat(MAX_EXPRESSION_LENGTH), `${MAX_EXPRESSION_LENGTH} 文字以内`],
			['1d6/0', '計算できませんでした'],
		])('rejects invalid or excessive expression %s', async (expr, expected) => {
			const body = await send(slashDiceInteraction(expr));
			expect(body.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(body.data?.content).toContain(expected);
		});

		it('caps long outputs within Discord message limits', async () => {
			vi.spyOn(Math, 'random').mockReturnValue(0.99);

			const body = await send(slashDiceInteraction(`${MAX_DICE_COUNT}d100`));

			expect(body.data?.flags).toBeUndefined();
			expect((body.data?.content ?? '').length).toBeLessThanOrEqual(2000);
		});
	});

	describe('message context menu', () => {
		it('extracts and rolls dice from a target message with a source link', async () => {
			vi.spyOn(Math, 'random').mockReturnValue(0);

			const body = await send(messageDiceInteraction('攻撃判定 2d6+3 よろしく @everyone'));

			expect(body.type).toBe(InteractionResponseType.ChannelMessageWithSource);
			expect(body.data?.flags).toBeUndefined();
			expect(body.data?.allowed_mentions).toEqual({ parse: [] });
			expect(body.data?.content).toContain('🎲 `2d6+3` → **5**');
			expect(body.data?.content).toContain(
				`https://discord.com/channels/${GUILD_ID}/${CHANNEL_ID}/${MESSAGE_ID}`,
			);
		});

		it('works in DMs without a guild link', async () => {
			vi.spyOn(Math, 'random').mockReturnValue(0);

			const body = await send(messageDiceInteraction('1d6', { guildId: undefined }));

			expect(body.data?.flags).toBeUndefined();
			expect(body.data?.content).toContain('🎲 `1d6` → **1**');
			expect(body.data?.content).not.toContain('https://discord.com/channels/');
		});

		it('returns an ephemeral message when the target message has no dice or is missing', async () => {
			const noDice = await send(messageDiceInteraction('雑談メッセージ'));
			expect(noDice.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(noDice.data?.content).toContain('ダイス式が見つかりませんでした');

			const empty = await send(messageDiceInteraction('   '));
			expect(empty.data?.flags).toBe(MessageFlags.Ephemeral);

			const missing = await send(messageDiceInteraction(null));
			expect(missing.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(missing.data?.content).toContain('取得できませんでした');
		});

		it('enforces dice limits on context menu targets too', async () => {
			const body = await send(messageDiceInteraction(`振ってみよう ${MAX_DICE_COUNT + 1}d6`));
			expect(body.data?.flags).toBe(MessageFlags.Ephemeral);
			expect(body.data?.content).toContain(`${MAX_DICE_COUNT} 個まで`);
		});
	});
});

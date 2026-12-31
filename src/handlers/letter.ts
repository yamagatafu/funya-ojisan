import {
	type APIModalInteractionResponseCallbackData,
	type APIUser,
	ComponentType,
	PermissionFlagsBits,
	TextInputStyle,
} from 'discord-api-types/v10';
import {
	$users$me$channels,
	makeActionRow,
	makeButton,
	makeModal,
	makeSlashCommand,
	makeSubCommand,
	makeTextInput,
	makeUserOption,
	permissionFlags,
	textInputStyle,
} from 'discord-hono';
import { factory } from '../factory.ts';
import {
	buildAlreadySentEphemeralLetterPayload,
	buildDmLetterPayload,
	buildEphemeralFallbackLetterPayload,
	DEFAULT_RECIPIENT_ID,
	deleteLetterForAuthor,
	deliverLetterToUser,
	getLetterForAuthor,
	LETTER_COMMAND_NAME,
	LETTER_CONTENT_INPUT_ID,
	LETTER_MODAL_ID,
	LETTER_OPEN_BUTTON_ID,
	type LetterDeliveryRecord,
	listLettersForAuthor,
	MAX_LETTER_LENGTH,
	type NewYearLetterRecord,
	resolveLetterForRecipient,
	resolveTargetNewYear,
	upsertLetterForAuthor,
} from '../omikuji/letter.ts';
import { postMessage, type Rest } from '../reminder/dispatcher.ts';
import { truncate } from '../reminder/format.ts';

const USER_OPTION = 'user';
const GUILD_CONTEXT = 0;
const SNOWFLAKE_PATTERN = /^\d{15,22}$/;
const LIST_SNIPPET_LENGTH = 36;
const DISCORD_MESSAGE_LIMIT = 2000;

const MESSAGES = {
	notConfigured: 'メッセージの保存先が設定されていません。管理者に連絡してください。',
	guildOnly: 'このコマンドはサーバー内でのみ使用できます。',
	forbidden: 'このコマンドはサーバー管理者のみ実行できます。',
	differentAuthor: '他の管理者が登録したメッセージは参照・変更できません。',
	invalidRecipient: '対象メンバーを正しく取得できませんでした。',
	botRecipient: 'Bot ユーザーには個別メッセージを設定できません。',
	emptyContent: 'メッセージ本文が空のため保存できませんでした。',
	tooLong: `メッセージ本文は ${MAX_LETTER_LENGTH} 文字以内で入力してください。`,
	invalidModal: '入力画面の情報が無効です。もう一度コマンドを実行してください。',
	noLetterAvailable: '現在受け取れるメッセージはまだ登録されていません。しばらくしてからもう一度お試しください。',
	userNotFound: 'ユーザー情報を取得できませんでした。',
	unexpectedError: 'エラーが発生しました。時間をおいて再度お試しください。',
} as const;

function hasAdministratorPermission(permissions: string | undefined): boolean {
	if (!permissions) {
		return false;
	}
	try {
		return (BigInt(permissions) & PermissionFlagsBits.Administrator) !== 0n;
	} catch {
		return false;
	}
}

function getInteractionUserId(interaction: {
	member?: { user: { id: string } };
	user?: { id: string };
}): string | null {
	return interaction.member?.user.id ?? interaction.user?.id ?? null;
}

function parseButtonYear(value: string | undefined, fallbackNowMs: number): number {
	if (value && /^\d{4}$/.test(value)) {
		const parsed = Number(value);
		if (parsed >= 2020 && parsed <= 2099) {
			return parsed;
		}
	}
	return resolveTargetNewYear(fallbackNowMs);
}

function parseModalCustomValue(value: string | undefined): { year: number; recipientId: string } | null {
	if (!value) {
		return null;
	}
	const [yearPart, recipientPart, ...rest] = value.split(':');
	if (rest.length > 0 || !yearPart || !recipientPart || !/^\d{4}$/.test(yearPart)) {
		return null;
	}
	const year = Number(yearPart);
	if (year < 2020 || year > 2099) {
		return null;
	}
	if (recipientPart !== DEFAULT_RECIPIENT_ID && !SNOWFLAKE_PATTERN.test(recipientPart)) {
		return null;
	}
	return { year, recipientId: recipientPart };
}

function buildLetterModal(params: {
	year: number;
	recipientId: string;
	recipientLabel: string;
	existingContent?: string;
}): APIModalInteractionResponseCallbackData {
	const title =
		params.recipientId === DEFAULT_RECIPIENT_ID
			? `${params.year}年 全員向け共通メッセージ`
			: `${params.year}年 個別: ${truncate(params.recipientLabel, 22)}`;

	return {
		custom_id: `${LETTER_MODAL_ID};${params.year}:${params.recipientId}`,
		title,
		components: [
			{
				type: ComponentType.ActionRow,
				components: [
					{
						type: ComponentType.TextInput,
						custom_id: LETTER_CONTENT_INPUT_ID,
						label: `メッセージ本文（最大${MAX_LETTER_LENGTH}文字）`,
						style: TextInputStyle.Paragraph,
						required: true,
						min_length: 1,
						max_length: MAX_LETTER_LENGTH,
						placeholder:
							params.recipientId === DEFAULT_RECIPIENT_ID
								? '個別メッセージ未設定のメンバー全員に届く新年の挨拶を入力してください'
								: 'このメンバー宛ての新年の個別メッセージを入力してください',
						...(params.existingContent ? { value: params.existingContent } : {}),
					},
				],
			},
		],
	};
}

function formatSnippet(content: string): string {
	return truncate(content.replaceAll(/\s+/g, ' ').trim(), LIST_SNIPPET_LENGTH);
}

function formatDeliveryBadge(delivery: LetterDeliveryRecord | undefined): string {
	if (!delivery) {
		return '未受取';
	}
	return delivery.dmSent ? '📩 DM送信済' : '👀 画面表示済';
}

function formatLetterList(params: {
	year: number;
	letters: NewYearLetterRecord[];
	deliveries: Map<string, LetterDeliveryRecord>;
}): string {
	const defaultLetter = params.letters.find((item) => item.recipientId === DEFAULT_RECIPIENT_ID);
	const personalLetters = params.letters.filter((item) => item.recipientId !== DEFAULT_RECIPIENT_ID);

	const lines: string[] = [`💌 **${params.year}年 新年メッセージ登録一覧**`];
	if (defaultLetter) {
		lines.push(
			`- 🌐 **全員向け共通メッセージ**: 設定済み（${defaultLetter.content.length}文字）「${formatSnippet(defaultLetter.content)}」`,
		);
	} else {
		lines.push(
			'- 🌐 **全員向け共通メッセージ**: ⚠️ 未設定（`/letter default` で設定すると、個別未登録の人にも届きます）',
		);
	}

	lines.push(`- 👤 **個別メッセージ**: ${personalLetters.length}件`);
	for (const item of personalLetters) {
		const badge = formatDeliveryBadge(params.deliveries.get(item.recipientId));
		const line = `  - <@${item.recipientId}>（${item.content.length}文字・${badge}）「${formatSnippet(item.content)}」`;
		if (lines.join('\n').length + line.length + 60 > DISCORD_MESSAGE_LIMIT) {
			lines.push('  - -# …件数が多いため以降を省略しました');
			break;
		}
		lines.push(line);
	}

	return lines.join('\n');
}

async function sendTestDmToAuthor(params: {
	rest: Rest;
	authorId: string;
	letter: NewYearLetterRecord;
}): Promise<boolean> {
	try {
		const dmRes = await params.rest('POST', $users$me$channels, [], { recipient_id: params.authorId });
		if (!dmRes.ok) {
			return false;
		}
		const dmBody: unknown = await dmRes.json().catch(() => null);
		const dmChannelId =
			typeof dmBody === 'object' && dmBody !== null && 'id' in dmBody && typeof dmBody.id === 'string'
				? dmBody.id
				: null;
		if (!dmChannelId) {
			return false;
		}
		const outcome = await postMessage(params.rest, dmChannelId, buildDmLetterPayload(params.letter));
		return outcome.type === 'ok';
	} catch {
		return false;
	}
}

export const letterCommandDefinition = makeSlashCommand(
	LETTER_COMMAND_NAME,
	'年越しメッセージでメンバーに届ける個別・共通メッセージを管理します（管理者専用）',
)
	.contexts([GUILD_CONTEXT])
	.default_member_permissions(String(permissionFlags('ADMINISTRATOR')))
	.options([
		makeSubCommand('set', '指定メンバー宛ての個別メッセージを登録・編集します').options([
			makeUserOption(USER_OPTION, 'メッセージを届ける相手のメンバー').required(true),
		]),
		makeSubCommand('default', '個別メッセージ未登録のメンバーに届ける共通メッセージを登録・編集します'),
		makeSubCommand('list', '登録済みの共通・個別メッセージの一覧と受取状況を確認します'),
		makeSubCommand('preview', '登録済みのメッセージをこの画面（自分だけ）で全文プレビューします').options([
			makeUserOption(USER_OPTION, '確認したいメンバー（省略時は共通メッセージを表示）'),
		]),
		makeSubCommand(
			'test-dm',
			'自分の DM にテスト送信して実際の見た目を確認します（相手には送信されません）',
		).options([makeUserOption(USER_OPTION, 'テスト確認したいメンバー分（省略時は共通メッセージ）')]),
		makeSubCommand('delete', '登録済みのメッセージを削除します').options([
			makeUserOption(USER_OPTION, '個別メッセージを削除するメンバー（省略時は共通メッセージを削除）'),
		]),
	]);

export const letterCommand = factory.command(letterCommandDefinition, async (c) => {
	const ephemeral = c.flags('EPHEMERAL');
	const db = c.env.REMINDER_DB;
	if (!db) {
		console.error('REMINDER_DB binding is not configured.');
		return ephemeral.res({ content: MESSAGES.notConfigured, allowed_mentions: { parse: [] } });
	}
	if (!c.interaction.guild_id || !c.interaction.member) {
		return ephemeral.res({ content: MESSAGES.guildOnly, allowed_mentions: { parse: [] } });
	}
	if (!hasAdministratorPermission(c.interaction.member.permissions)) {
		return ephemeral.res({ content: MESSAGES.forbidden, allowed_mentions: { parse: [] } });
	}

	const authorId = c.interaction.member.user.id;
	const year = resolveTargetNewYear(Date.now());
	const targetUserId = typeof c.var[USER_OPTION] === 'string' ? c.var[USER_OPTION] : undefined;
	const resolvedUsers: Record<string, APIUser> | undefined =
		'resolved' in c.interaction.data ? c.interaction.data.resolved?.users : undefined;

	switch (c.sub.command) {
		case 'set': {
			if (!targetUserId || !SNOWFLAKE_PATTERN.test(targetUserId)) {
				return ephemeral.res({ content: MESSAGES.invalidRecipient, allowed_mentions: { parse: [] } });
			}
			const targetUser = resolvedUsers?.[targetUserId];
			if (targetUser?.bot) {
				return ephemeral.res({ content: MESSAGES.botRecipient, allowed_mentions: { parse: [] } });
			}
			const existing = await getLetterForAuthor({ db, year, recipientId: targetUserId, authorId });
			if (existing.status === 'different_author') {
				return ephemeral.res({ content: MESSAGES.differentAuthor, allowed_mentions: { parse: [] } });
			}
			const label = targetUser?.global_name || targetUser?.username || targetUserId;
			return c.resModal(
				buildLetterModal({
					year,
					recipientId: targetUserId,
					recipientLabel: label,
					existingContent: existing.status === 'found' ? existing.letter.content : undefined,
				}),
			);
		}

		case 'default': {
			const existing = await getLetterForAuthor({
				db,
				year,
				recipientId: DEFAULT_RECIPIENT_ID,
				authorId,
			});
			if (existing.status === 'different_author') {
				return ephemeral.res({ content: MESSAGES.differentAuthor, allowed_mentions: { parse: [] } });
			}
			return c.resModal(
				buildLetterModal({
					year,
					recipientId: DEFAULT_RECIPIENT_ID,
					recipientLabel: '全員向け共通',
					existingContent: existing.status === 'found' ? existing.letter.content : undefined,
				}),
			);
		}

		case 'list': {
			const { letters, deliveries } = await listLettersForAuthor({ db, year, authorId });
			return ephemeral.res({
				content: formatLetterList({ year, letters, deliveries }),
				allowed_mentions: { parse: [] },
			});
		}

		case 'preview': {
			if (targetUserId) {
				const resolved = await resolveLetterForRecipient({ db, year, userId: targetUserId });
				if (!resolved) {
					return ephemeral.res({
						content: `<@${targetUserId}> さん宛ての個別メッセージも共通メッセージも未登録です。`,
						allowed_mentions: { parse: [] },
					});
				}
				if (resolved.authorId !== authorId) {
					return ephemeral.res({ content: MESSAGES.differentAuthor, allowed_mentions: { parse: [] } });
				}
				const note =
					resolved.recipientId === DEFAULT_RECIPIENT_ID
						? `-# 📋 プレビュー（<@${targetUserId}> さんは個別未登録のため **共通メッセージ** が届きます）`
						: `-# 📋 プレビュー（<@${targetUserId}> さん宛ての **個別メッセージ**）`;
				return ephemeral.res({
					content: `${note}\n\n${buildDmLetterPayload(resolved).content}`,
					allowed_mentions: { parse: [] },
				});
			}

			const defaultLookup = await getLetterForAuthor({
				db,
				year,
				recipientId: DEFAULT_RECIPIENT_ID,
				authorId,
			});
			if (defaultLookup.status === 'different_author') {
				return ephemeral.res({ content: MESSAGES.differentAuthor, allowed_mentions: { parse: [] } });
			}
			if (defaultLookup.status === 'not_found') {
				return ephemeral.res({
					content: '全員向け共通メッセージはまだ登録されていません。`/letter default` で登録できます。',
					allowed_mentions: { parse: [] },
				});
			}
			return ephemeral.res({
				content: `-# 📋 プレビュー（全員向け共通メッセージ）\n\n${buildDmLetterPayload(defaultLookup.letter).content}`,
				allowed_mentions: { parse: [] },
			});
		}

		case 'test-dm': {
			return ephemeral.resDefer(async (d) => {
				const letter = targetUserId
					? await resolveLetterForRecipient({ db, year, userId: targetUserId })
					: await (async () => {
							const res = await getLetterForAuthor({
								db,
								year,
								recipientId: DEFAULT_RECIPIENT_ID,
								authorId,
							});
							return res.status === 'found' ? res.letter : null;
						})();

				if (!letter) {
					await d.followup({
						content: 'テスト送信する対象のメッセージが登録されていません。先に登録してください。',
						allowed_mentions: { parse: [] },
					});
					return;
				}
				if (letter.authorId !== authorId) {
					await d.followup({ content: MESSAGES.differentAuthor, allowed_mentions: { parse: [] } });
					return;
				}

				const sent = await sendTestDmToAuthor({ rest: d.rest, authorId, letter });
				const targetDesc = targetUserId ? `<@${targetUserId}> さん向けの内容` : '全員向け共通メッセージ';
				await d.followup({
					content: sent
						? `✅ あなた（<@${authorId}>）の DM に **${targetDesc}** をテスト送信しました！（相手には送信されていません）`
						: '⚠️ あなたの DM にテスト送信できませんでした。サーバーのプライバシー設定で「サーバーメンバーからのダイレクトメッセージ」が許可されているか確認してください。',
					allowed_mentions: { parse: [] },
				});
			});
		}

		case 'delete': {
			const recipientId = targetUserId ?? DEFAULT_RECIPIENT_ID;
			const deleted = await deleteLetterForAuthor({ db, year, recipientId, authorId });
			if (deleted === 'different_author') {
				return ephemeral.res({ content: MESSAGES.differentAuthor, allowed_mentions: { parse: [] } });
			}
			if (deleted === 'not_found') {
				const label = targetUserId ? `<@${targetUserId}> さん宛ての個別メッセージ` : '全員向け共通メッセージ';
				return ephemeral.res({
					content: `${label}は登録されていません。`,
					allowed_mentions: { parse: [] },
				});
			}
			const label = targetUserId ? `<@${targetUserId}> さん宛ての個別メッセージ` : '全員向け共通メッセージ';
			return ephemeral.res({
				content: `🗑️ ${year}年の${label}を削除しました。`,
				allowed_mentions: { parse: [] },
			});
		}

		default:
			return ephemeral.res({ content: '不明なサブコマンドです。', allowed_mentions: { parse: [] } });
	}
});

/** メッセージ登録・編集モーダルの送信 */
export const letterModalSubmit = factory.modal(
	makeModal(LETTER_MODAL_ID, '新年メッセージ登録', [
		makeActionRow([
			makeTextInput(LETTER_CONTENT_INPUT_ID, 'メッセージ本文', textInputStyle.Paragraph).required(true),
		]),
	]),
	async (c) => {
		const ephemeral = c.flags('EPHEMERAL');
		const db = c.env.REMINDER_DB;
		if (!db) {
			return ephemeral.res({ content: MESSAGES.notConfigured, allowed_mentions: { parse: [] } });
		}
		if (!c.interaction.guild_id || !c.interaction.member) {
			return ephemeral.res({ content: MESSAGES.guildOnly, allowed_mentions: { parse: [] } });
		}
		if (!hasAdministratorPermission(c.interaction.member.permissions)) {
			return ephemeral.res({ content: MESSAGES.forbidden, allowed_mentions: { parse: [] } });
		}

		const parsed = parseModalCustomValue(c.ref.custom_value);
		if (!parsed) {
			return ephemeral.res({ content: MESSAGES.invalidModal, allowed_mentions: { parse: [] } });
		}

		const rawContent = typeof c.var[LETTER_CONTENT_INPUT_ID] === 'string' ? c.var[LETTER_CONTENT_INPUT_ID] : '';
		const content = rawContent.trim();
		if (!content) {
			return ephemeral.res({ content: MESSAGES.emptyContent, allowed_mentions: { parse: [] } });
		}
		if (content.length > MAX_LETTER_LENGTH) {
			return ephemeral.res({ content: MESSAGES.tooLong, allowed_mentions: { parse: [] } });
		}

		const authorId = c.interaction.member.user.id;
		const saved = await upsertLetterForAuthor({
			db,
			year: parsed.year,
			recipientId: parsed.recipientId,
			authorId,
			content,
			now: Date.now(),
		});
		if (!saved.ok) {
			return ephemeral.res({ content: MESSAGES.differentAuthor, allowed_mentions: { parse: [] } });
		}

		const targetLabel =
			parsed.recipientId === DEFAULT_RECIPIENT_ID
				? '🌐 **全員向け共通メッセージ**'
				: `👤 **<@${parsed.recipientId}> さん宛ての個別メッセージ**`;

		return ephemeral.res({
			content: [
				`✅ ${parsed.year}年の${targetLabel}を保存しました！（${content.length}文字）`,
				`> ${truncate(content, 200).replaceAll('\n', '\n> ')}`,
				'-# `/letter preview` で全文確認、`/letter test-dm` で自分のDMへのテスト送信、`/letter list` で登録一覧を確認できます。',
			].join('\n'),
			allowed_mentions: { parse: [] },
		});
	},
);

/** あけおめメッセージの「💌 メッセージを受け取る」ボタン */
export const letterOpenButtonComponent = factory.component(
	makeButton(LETTER_OPEN_BUTTON_ID, 'メッセージを受け取る'),
	(c) => {
		const ephemeral = c.flags('EPHEMERAL');
		const db = c.env.REMINDER_DB;
		if (!db) {
			return ephemeral.res({ content: MESSAGES.notConfigured, allowed_mentions: { parse: [] } });
		}
		const userId = getInteractionUserId(c.interaction);
		if (!userId) {
			return ephemeral.res({ content: MESSAGES.userNotFound, allowed_mentions: { parse: [] } });
		}
		const now = Date.now();
		const year = parseButtonYear(c.ref.custom_value, now);

		// DM チャンネル作成 + DM 投稿の 2 回の REST 呼び出しを行うため遅延応答にする
		return ephemeral.resDefer(async (d) => {
			try {
				const outcome = await deliverLetterToUser({
					db,
					rest: d.rest,
					year,
					userId,
					now: Date.now(),
				});

				switch (outcome.kind) {
					case 'no_letter':
						await d.followup({
							content: MESSAGES.noLetterAvailable,
							allowed_mentions: { parse: [] },
						});
						return;
					case 'dm_sent':
						await d.followup({
							content: `💌 ダイレクトメッセージ（DM）に <@${outcome.letter.authorId}> さんからの新年のメッセージをお送りしました！DM をご確認ください✨`,
							allowed_mentions: { parse: [] },
						});
						return;
					case 'already_dm_sent':
						await d.followup(buildAlreadySentEphemeralLetterPayload(outcome.letter));
						return;
					case 'ephemeral_fallback':
						await d.followup(buildEphemeralFallbackLetterPayload(outcome.letter));
						return;
				}
			} catch (error) {
				console.error('Unexpected error while delivering New Year letter:', error);
				await d.followup({
					content: MESSAGES.unexpectedError,
					allowed_mentions: { parse: [] },
				});
			}
		});
	},
);

export const letterHandlers = [letterCommand, letterModalSubmit, letterOpenButtonComponent];

import {
	AllowedMentionsTypes,
	type APIActionRowComponent,
	type APIButtonComponentWithCustomId,
	ButtonStyle,
	ComponentType,
} from 'discord-api-types/v10';
import type { MessagePayload } from '../reminder/message.ts';
import { LETTER_OPEN_BUTTON_ID } from './letter.ts';

export const OMIKUJI_COMMAND_NAME = 'omikuji';
export const OMIKUJI_DRAW_BUTTON_ID = 'omikuji_draw';
export const OMIKUJI_SHARE_BUTTON_ID = 'omikuji_share';
export const TIME_CAPSULE_OPEN_BUTTON_ID = 'capsule_open';

export const OMIKUJI_RANKS = ['大吉', '中吉', '小吉', '吉', '末吉', '凶', '大凶'] as const;
export type OmikujiRank = (typeof OMIKUJI_RANKS)[number];

export interface OmikujiResult {
	rank: OmikujiRank;
	emoji: string;
	verse: string;
	summary: string;
	wish: string;
	person: string;
	lostItem: string;
	workStudy: string;
	health: string;
	luckyColor: string;
	luckyItem: string;
}

interface FortuneTier {
	rank: OmikujiRank;
	weight: number;
	emoji: string;
	entries: { verse: string; summary: string }[];
	wishes: string[];
	persons: string[];
	lostItems: string[];
	workStudies: string[];
	healths: string[];
}

export const FORTUNE_TIERS: readonly FortuneTier[] = [
	{
		rank: '大吉',
		weight: 18,
		emoji: '🌟',
		entries: [
			{
				verse: '朝日さす峰の白雪とけそめて 春の光を身にぞ受くべき',
				summary: '何事も順風満帆に進む最高の運気です。思い立ったことは迷わず挑戦してみましょう！',
			},
			{
				verse: '久方の光のどけき春の日に 心ゆたかに花ぞ咲きける',
				summary: 'これまでの積み重ねが大きく花開くとき。周囲への感謝を忘れなければさらに運気上昇！',
			},
			{
				verse: '追い風に帆をあげ進む船のごと 行く手あかるく道ぞひらける',
				summary: '新しいことを始めるのに絶好のタイミング。積極的な行動が思わぬ幸運を呼び込みます。',
			},
			{
				verse: '鶴亀の齢を祝う松が枝に 千代のよろこび満ちあふれけり',
				summary: '心身ともに充実し、嬉しい知らせが舞い込む兆し。笑顔で過ごすほど福が集まります。',
			},
		],
		wishes: ['思いどおりに叶う', '早く叶う、迷わず進め', '周囲の助けを得て大いに叶う'],
		persons: ['良き知らせとともに来る', '間もなく現れる', '思わぬところから便りあり'],
		lostItems: ['すぐに見つかる', '身近なところから出る', '高いところ・明るい場所を探せ'],
		workStudies: ['努力が大きく実を結ぶ', '難関も突破できる好調期', '新しい挑戦で才能が開花する'],
		healths: ['気力充実、快調に過ごせる', 'すこぶる良好、規則正しい生活で万全', '活力にあふれ元気に過ごせる'],
	},
	{
		rank: '中吉',
		weight: 22,
		emoji: '✨',
		entries: [
			{
				verse: '雲はれてさやけき月の照らす道 あゆみ着実に福ぞ来たれる',
				summary: '着実な歩みが幸運につながる好運期です。焦らず一つずつ丁寧に取り組むと吉。',
			},
			{
				verse: '春風の吹くまま花はほころびて やがて実りの秋を待つべし',
				summary: '運気は上り調子。人とのつながりを大切にすると、良いチャンスが巡ってきます。',
			},
			{
				verse: '山川の清き流れに身をゆだね 素直なる心こそ福を呼ぶ',
				summary: '素直な気持ちで周囲の意見に耳を傾けると、思いがけない好結果につながります。',
			},
			{
				verse: '朝露にきらめく若葉のびやかに 今日のつとめが明日を照らさん',
				summary: '日頃の行いが評価されるとき。小さな親切や気配りが大きな幸運となって返ってきます。',
			},
		],
		wishes: ['焦らず進めば叶う', '誠意を尽くせば叶う', '少し時間はかかるが叶う'],
		persons: ['来る、楽しみに待て', '少し遅れて来る', '連絡してみれば吉報あり'],
		lostItems: ['落ち着いて探せば出る', '物の陰や袋の中を探せ', '人の手を借りて見つかる'],
		workStudies: ['地道な継続が成果につながる', '基礎を固めると大きく伸びる', '協力者と組むと好結果'],
		healths: ['おおむね良好、睡眠を大切に', '適度な運動でさらに快調', '温かい食事で元気を保てる'],
	},
	{
		rank: '小吉',
		weight: 20,
		emoji: '🌸',
		entries: [
			{
				verse: '庭の隅ちいさき花の咲きそめて ささやかなれど香りゆかしき',
				summary: '日常の中に小さな幸せが見つかる穏やかな運気です。身近な楽しみを大切にしましょう。',
			},
			{
				verse: 'せせらぎの音に心を澄ませつつ 一歩ずつ行く道ぞ確かな',
				summary: '派手さはなくとも安定した一日。欲張らず目の前のことを楽しむと運が開けます。',
			},
			{
				verse: '薄雲のすきまより差す日の光 待てばやがてぞ晴れ渡りける',
				summary: '慌てずマイペースを守ることが開運の鍵。丁寧な言葉遣いが良い縁を引き寄せます。',
			},
			{
				verse: '春浅き野辺に芽吹きの緑みて やわらかき風ほほを撫でゆく',
				summary: 'ほっと一息つける優しい運気。好きなことをしてリフレッシュすると良い閃きが生まれます。',
			},
		],
		wishes: ['控えめにすれば叶う', '順序を守れば叶う', '身近な願いから叶っていく'],
		persons: ['遅れるが来る', '便りあり、気長に待て', '夕刻以降に知らせあり'],
		lostItems: ['思いがけない場所から出る', '時間はかかるが見つかる', 'いつも使う場所を見直せ'],
		workStudies: ['コツコツ続ければ順調', '復習・見直しにツキあり', '丁寧な確認がミスを防ぐ'],
		healths: ['無理をしなければ順調', '冷えに気をつければ安泰', '早めの休息で体調維持'],
	},
	{
		rank: '吉',
		weight: 20,
		emoji: '🍀',
		entries: [
			{
				verse: '穏やかに晴れたる空を仰ぎみて 今日も変わらぬ幸を喜べ',
				summary: '安定した良運に恵まれています。当たり前のことを丁寧にこなすほど運気が盤石になります。',
			},
			{
				verse: '松風の音も静かに澄みわたり 心安らぐ時ぞ来たりぬ',
				summary: '心穏やかに過ごせる吉日。身の回りを整頓すると、さらに清々しい運気が入ってきます。',
			},
			{
				verse: '蒔きし種つちの温もり受けながら やがて芽を出す時を待つなり',
				summary: '今の努力はしっかり根を張っています。自分を信じてペースを守りましょう。',
			},
			{
				verse: '行き交う人と交わす笑顔に福やどり 和やかなる日こそ宝なり',
				summary: '周囲との和を大切にすると万事うまくいく日。挨拶や感謝の一言が開運のポイントです。',
			},
		],
		wishes: ['心正しくすれば叶う', '急がず取り組めば叶う', '周囲と調和すれば叶う'],
		persons: ['来る、静かに待て', 'やがて便りがある', '約束を確かめれば会える'],
		lostItems: ['身近なところにある', '片付けの途中で見つかる', '机や棚のまわりを探せ'],
		workStudies: ['堅実に進めれば吉', '計画を立てて臨めば順調', '地道な積み重ねが力になる'],
		healths: ['平穏、生活リズムを守れ', 'ストレッチや散歩が吉', '水分補給を心がけて快調'],
	},
	{
		rank: '末吉',
		weight: 12,
		emoji: '🌱',
		entries: [
			{
				verse: '今はまだつぼみ固きも春来れば やがて色香の花と咲くべし',
				summary: 'これから運気が育っていく「末広がり」の兆し。焦らず準備を整えておくと後半に伸びます！',
			},
			{
				verse: '夜明け前すこし冷たき風吹けど 東の空は白みそめたり',
				summary: '最初はゆっくりでも次第に調子が出てきます。慎重に足元を固めるのが吉です。',
			},
			{
				verse: '細き糸つむぎ重ねて織りなせば やがて見事な錦とはなる',
				summary: '小さな積み重ねが後から効いてきます。結果を急がず、じっくり取り組みましょう。',
			},
		],
		wishes: ['すぐには難しいが後に叶う', '根気よく続ければ叶う', '準備を整えて待てば吉'],
		persons: ['遅くなるが後日に便りあり', '気長に待てば現れる', '今は待つのみ、焦るな'],
		lostItems: ['すぐには出ないが後に見つかる', '忘れたころに出てくる', '低い場所・隅を探せ'],
		workStudies: ['後半に伸びる、粘り強く', '基礎から見直すと道が開ける', '焦らず一歩ずつ進め'],
		healths: ['夜更かしを控えれば吉', '湯船に浸かって疲れを取れ', '無理せず栄養をしっかり摂れ'],
	},
	{
		rank: '凶',
		weight: 6,
		emoji: '🌧️',
		entries: [
			{
				verse: '通り雨しばし軒端でやり過ごし 雲の切れ間を待つのも知恵ぞ',
				summary: '今日は無理をせず慎重に過ごすのが吉。一呼吸おいて行動すればトラブルを回避できます！',
			},
			{
				verse: '波高き海に出ずるは控えおき 港で船を整うるべし',
				summary: '焦りや衝動買いは禁物。身の回りの整理や充電にあてると、明日から運気が切り替わります。',
			},
			{
				verse: '霧深き山路は足を確かめて 急がず行けば迷うことなし',
				summary: '確認を丁寧にするほど安心な日。ゆったり温かいものでも飲んでリラックスしましょう。',
			},
		],
		wishes: ['今は控え、時機を待て', '欲張らず計画を練り直せ', '焦ると空回り、慎重に'],
		persons: ['今日は来にくい、連絡を確認', '都合が変わるかも、余裕を持て', '無理に待たず自分の時間を大切に'],
		lostItems: ['すぐには出にくい、記憶を辿れ', '慌てず後から探し直せ', '外出先やカバンの底を確認'],
		workStudies: ['ダブルチェックで失敗を防げる', '詰め込みすぎず優先順位を絞れ', '守りを固める意識で吉'],
		healths: ['休息第一、早めに寝よう', '体を温めて無理をしないこと', '深呼吸して肩の力を抜こう'],
	},
	{
		rank: '大凶',
		weight: 2,
		emoji: '⚡',
		entries: [
			{
				verse: '冬深き底を過ぎれば春隣り あとは昇るを待つのみと知れ',
				summary: 'レアな大凶を引いたあなたは逆に強運の持ち主！ここが底なので、ここからは運気が上がるだけです！',
			},
			{
				verse: '暗き夜もやがて東雲あけそめて 新たな光さし込むものぞ',
				summary: '厄落とし完了！今日はのんびり自分を甘やかして過ごせば、災い転じて福となす一日になります。',
			},
		],
		wishes: ['今は充電期間、次の好機に備えよ', '焦らず力を蓄えれば後に転機あり'],
		persons: ['予定変更に備えて余裕を持て', '自分から連絡してすれ違いを防げ'],
		lostItems: ['今日は深追いせず明日探せ', '思わぬ隙間に紛れているかも'],
		workStudies: ['大きな決断は控え、確認を徹底', '無理せず確実にできることから片付けよ'],
		healths: ['たっぷり休養して英気を養え', '美味しいものを食べてゆっくり休もう'],
	},
] as const;

export const LUCKY_COLORS = [
	'金色',
	'朱色',
	'藍色',
	'若草色',
	'桜色',
	'白銀',
	'瑠璃色',
	'山吹色',
	'藤色',
	'茜色',
	'翡翠色',
	'琥珀色',
	'空色',
	'萌黄色',
	'牡丹色',
	'群青色',
] as const;

export const LUCKY_ITEMS = [
	'温かい緑茶',
	'みかん',
	'お餅',
	'新しいノート',
	'お気に入りのマグカップ',
	'和菓子',
	'ハンドクリーム',
	'ブックマーク',
	'神社のお守り',
	'新しい靴下',
	'カレンダー',
	'温かいスープ',
	'お気に入りのペン',
	'ハンカチ',
	'チョコレート',
	'湯たんぽ',
	'観葉植物',
	'好きな音楽',
	'ホットココア',
	'梅干し',
] as const;

/** 西暦から十二支 (名称と絵文字) を求める (例: 2027 -> 未年🐑) */
const ETO_ENTRIES = [
	{ kanji: '申', emoji: '🐒' },
	{ kanji: '酉', emoji: '🐓' },
	{ kanji: '戌', emoji: '🐕' },
	{ kanji: '亥', emoji: '🐗' },
	{ kanji: '子', emoji: '🐁' },
	{ kanji: '丑', emoji: '🐄' },
	{ kanji: '寅', emoji: '🐅' },
	{ kanji: '卯', emoji: '🐇' },
	{ kanji: '辰', emoji: '🐉' },
	{ kanji: '巳', emoji: '🐍' },
	{ kanji: '午', emoji: '🐎' },
	{ kanji: '未', emoji: '🐑' },
] as const;

export function etoOfYear(year: number): { kanji: string; emoji: string } {
	const index = ((year % 12) + 12) % 12;
	return ETO_ENTRIES[index]!;
}

function clampUnitRandom(value: number): number {
	if (!Number.isFinite(value) || value < 0) {
		return 0;
	}
	return value >= 1 ? 0.999999999999 : value;
}

function pickRandom<T>(items: readonly T[], random: () => number): T {
	const index = Math.floor(clampUnitRandom(random()) * items.length);
	return items[index]!;
}

function pickTier(random: () => number): FortuneTier {
	const totalWeight = FORTUNE_TIERS.reduce((sum, tier) => sum + tier.weight, 0);
	let threshold = clampUnitRandom(random()) * totalWeight;
	for (const tier of FORTUNE_TIERS) {
		if (threshold < tier.weight) {
			return tier;
		}
		threshold -= tier.weight;
	}
	return FORTUNE_TIERS[0]!;
}

/** 乱数生成器からおみくじの結果を 1 件抽選する */
export function drawOmikuji(random: () => number = Math.random): OmikujiResult {
	const tier = pickTier(random);
	const entry = pickRandom(tier.entries, random);
	return {
		rank: tier.rank,
		emoji: tier.emoji,
		verse: entry.verse,
		summary: entry.summary,
		wish: pickRandom(tier.wishes, random),
		person: pickRandom(tier.persons, random),
		lostItem: pickRandom(tier.lostItems, random),
		workStudy: pickRandom(tier.workStudies, random),
		health: pickRandom(tier.healths, random),
		luckyColor: pickRandom(LUCKY_COLORS, random),
		luckyItem: pickRandom(LUCKY_ITEMS, random),
	};
}

/** `YYYY-MM-DD` を表示用の `YYYY/MM/DD` に整形する */
export function formatDisplayDate(drawDate: string): string {
	return drawDate.replaceAll('-', '/');
}

function formatFortuneBody(result: OmikujiResult): string[] {
	return [
		`## ${result.emoji} 【${result.rank}】 ${result.emoji}`,
		`> ${result.verse}`,
		result.summary,
		'',
		`- 🙏 **願事**: ${result.wish}`,
		`- 🤝 **待人**: ${result.person}`,
		`- 🔍 **失物**: ${result.lostItem}`,
		`- 📚 **学問・仕事**: ${result.workStudy}`,
		`- 💪 **健康**: ${result.health}`,
		`- 🎨 **ラッキーカラー**: ${result.luckyColor}`,
		`- 🎁 **ラッキーアイテム**: ${result.luckyItem}`,
	];
}

export function buildDrawButtonRow(year?: number): APIActionRowComponent<APIButtonComponentWithCustomId>[] {
	const buttons: APIButtonComponentWithCustomId[] = [
		{
			type: ComponentType.Button,
			style: ButtonStyle.Primary,
			label: 'おみくじを引く',
			emoji: { name: '🎍' },
			custom_id: OMIKUJI_DRAW_BUTTON_ID,
		},
	];
	if (year !== undefined) {
		buttons.push(
			{
				type: ComponentType.Button,
				style: ButtonStyle.Success,
				label: 'メッセージを受け取る',
				emoji: { name: '💌' },
				custom_id: `${LETTER_OPEN_BUTTON_ID};${year}`,
			},
			{
				type: ComponentType.Button,
				style: ButtonStyle.Secondary,
				label: 'タイムカプセルを封印する',
				emoji: { name: '⛩️' },
				custom_id: `${TIME_CAPSULE_OPEN_BUTTON_ID};${year}`,
			},
		);
	}
	return [
		{
			type: ComponentType.ActionRow,
			components: buttons,
		},
	];
}

export function buildShareButtonRow(drawDate: string): APIActionRowComponent<APIButtonComponentWithCustomId>[] {
	return [
		{
			type: ComponentType.ActionRow,
			components: [
				{
					type: ComponentType.Button,
					style: ButtonStyle.Secondary,
					label: '結果を共有する',
					emoji: { name: '📢' },
					custom_id: `${OMIKUJI_SHARE_BUTTON_ID};${drawDate}`,
				},
			],
		},
	];
}

/** 年越しに送信するあけおめメッセージ (@everyone 付き + おみくじ & メッセージ受取ボタン) */
export function buildNewYearGreetingPayload(year: number): MessagePayload {
	const eto = etoOfYear(year);
	const content = [
		'@everyone',
		'🎍✨ **あけましておめでとうございます！** ✨🎍',
		`**${year}年（${eto.kanji}年${eto.emoji}）**が始まりました！今年もよろしくお願いします🌅`,
		'',
		'- 🎍 **おみくじ**: 下のボタン（または `/omikuji`）から運試し！（1日1回）',
		'- 💌 **新年のメッセージ**: あなた宛てにメッセージが届いています！ボタンを押すと DM で受け取れます',
		'- ⛩️ **封印タイムカプセル**: 今年の抱負や予言を1人1通だけ封印できます（**1/3 23:59 まで**）。中身は大晦日（12/31 21:00）に一斉開封されるまで誰にも見られません🔒',
	].join('\n');

	return {
		content,
		components: buildDrawButtonRow(year),
		allowed_mentions: { parse: [AllowedMentionsTypes.Everyone] },
	};
}

/** 引いた本人だけに表示するおみくじ結果 (未共有なら「結果を共有する」ボタン付き) */
export function buildEphemeralOmikujiPayload(params: {
	drawDate: string;
	result: OmikujiResult;
	alreadyDrawn: boolean;
	alreadyShared: boolean;
}): MessagePayload {
	const lines = [
		`⛩️ **おみくじ結果（${formatDisplayDate(params.drawDate)}）**`,
		'',
		...formatFortuneBody(params.result),
	];
	if (params.alreadyDrawn) {
		lines.push('', '-# ※おみくじは1日1回です。本日すでに引いた結果を表示しています。');
	}
	if (params.alreadyShared) {
		lines.push('-# 📢 本日の結果は共有済みです');
	}

	return {
		content: lines.join('\n'),
		components: params.alreadyShared ? [] : buildShareButtonRow(params.drawDate),
		allowed_mentions: { parse: [] },
	};
}

/** 「結果を共有する」ボタンでチャンネルに公開投稿するおみくじ結果 */
export function buildSharedOmikujiPayload(params: {
	userId: string;
	drawDate: string;
	result: OmikujiResult;
}): MessagePayload {
	const lines = [
		`⛩️ <@${params.userId}> さんのおみくじ結果（${formatDisplayDate(params.drawDate)}）`,
		'',
		...formatFortuneBody(params.result),
	];

	return {
		content: lines.join('\n'),
		allowed_mentions: { parse: [] },
	};
}

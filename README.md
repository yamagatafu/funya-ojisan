# funya-ojisan (Anonymous Transporter Bot)

`discord-hono` を使用した、Cloudflare Workers 向けの匿名メッセージ転送・リマインダ Discord Bot です。

## 機能

### 匿名メッセージ転送

- `/panel`: 匿名メッセージ送信用のボタン付きメッセージを `TARGET_CHANNEL_ID` に投稿し、メッセージ ID を KV (`PANEL_KV`) に保存したうえで前回のボタンメッセージを削除します（`MANAGE_MESSAGES` 権限が必要）。
- ボタン押下 (`open_anonymous_modal`): 入力用のモーダルを表示します。
- モーダル送信 (`anonymous_modal`): 入力内容を Discord REST API (`POST /channels/{channel.id}/messages`) 経由で `TARGET_CHANNEL_ID` に転送します（Webhook 不使用）。転送完了後、新しいボタンメッセージを投稿して KV に保存したうえで、前回のボタンメッセージを削除します。
- `TARGET_CHANNEL_ID` 以外のチャンネルからのコマンド・ボタン・モーダル操作は無視（Ephemeral 応答）します。

> [!NOTE]
> Cloudflare Workers KV は結果整合性および同一キーへの書込み制限（1 秒あたり 1 回）があるため、短時間の連続投稿や同時送信が重なった場合に一時的にパネルが重複することがあります。KV に未追跡のパネルが残った場合は不要なパネルを手動で削除したうえで、追跡用の新規パネルを再設置するために管理者が `/panel` を実行してください。

### ダイスロール

TRPG 向けのダイスロール機能です。四則演算や累乗 (`^` / `**`)、平方根 (`√`)、入れ子ダイス (`1d2d3`) などを含む式を評価できます。

- `/dice <expression> [secret]`: 指定したダイス式（例: `2d6 + 1d8 - 3`）を振り、結果を返します。`secret: True` を指定すると自分だけに表示されます。
- メッセージを右クリック →「アプリ」→「ダイスを振る」: 対象メッセージに含まれるダイス式を抽出して振り、結果を返します。

### 年越しメッセージ & おみくじ

- **年越しあけおめメッセージ**: 日本時間 (JST) 1月1日 00:00 になると、`NEW_YEAR_CHANNEL_ID` に `@everyone` メンション付きのあけおめメッセージと「🎍 おみくじを引く」ボタンを 1 回だけ自動投稿します（00:00〜00:59 の間に毎分 Cron で確認し、D1 と Discord の `nonce` で二重送信を防止します）。
  - `@everyone` を通知するには、Bot に送信先チャンネルでの `VIEW_CHANNEL`・`SEND_MESSAGES`・`MENTION_EVERYONE` 権限が必要です。
- **おみくじ (`[🎍 おみくじを引く]` ボタン / `/omikuji`)**:
  - 運勢（大吉〜大凶の7段階）・お告げ・項目別運勢（願事・待人・失物・学問/仕事・健康）・ラッキーカラー・ラッキーアイテムを抽選し、引いた本人にだけ表示（Ephemeral）します。
  - **1日1回制限**: 日本時間の日付 (`YYYY-MM-DD`) ごとに 1 人 1 回引けます。同じ日に 2 回目以降引いた場合は、その日の結果が再表示されます（日付が変わると新しく引き直せます）。
  - **結果の共有 (`[📢 結果を共有する]` ボタン)**: Ephemeral メッセージ内のボタンを押すと、その日の結果をチャンネルに公開投稿できます（1 日 1 回まで）。

### メンバー退出時のチャンネル自動削除

`AUTO_DELETE_RULES`（`<user_id>:<channel_id>:<delay>` のカンマ区切り、例: `12h`, `10m`）で指定したメンバーのサーバー在籍を毎分の Cron で確認し、退出を検知すると一定時間後に該当チャンネルを自動削除します（スラッシュコマンド不要）。

- **退出検知時**: 対象チャンネルに削除予定時刻の Discord タイムスタンプ（相対表示 `<t:...:R>` と日時 `<t:...:F>`）付きの予告メッセージを自動投稿します。
- **再参加での自動キャンセル**: 削除予定時刻までに該当メンバーがサーバーへ再参加した場合、削除予約を取り消してキャンセル通知を投稿します。
- **必要な Bot 権限**: 対象チャンネルでの `VIEW_CHANNEL`・`SEND_MESSAGES`・`MANAGE_CHANNELS` 権限が必要です。

### リマインダ

指定した日時・繰り返し条件で、任意のチャンネルに通知します。時刻はすべて日本時間 (JST)、精度は 1 分単位です。

#### コマンド

| コマンド                                                          | 説明                                                                                                                       |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `/remind new`                                                     | 入力画面 (GUI) でリマインダを登録します                                                                                    |
| `/remind add`                                                     | リマインダを登録します                                                                                                     |
| `/remind in`                                                      | 「30 分後」のように、今からの経過時間で 1 回だけのリマインダを登録します                                                   |
| `/remind edit`                                                    | 指定した項目だけを変更します                                                                                               |
| `/remind list`                                                    | 自分のリマインダを一覧表示し、選択メニューから編集・一時停止/再開・削除します (`all:True` で全員分。`MANAGE_GUILD` が必要) |
| `/remind delete` / `pause` / `resume`                             | 削除 / 一時停止 / 再開します                                                                                               |
| メッセージを右クリック →「アプリ」→「このメッセージをリマインド」 | 元メッセージへのリンク付きで 1 回だけのリマインダを登録します                                                              |

`/remind add` の主なオプション:

| オプション                 | 説明                                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `content` (必須)           | 通知する本文 (最大 1500 文字)                                                               |
| `time` (必須)              | 通知時刻 (`09:00` など)                                                                     |
| `repeat`                   | 1回のみ (既定) / 毎日 / 平日 / 毎週 / 隔週 / 毎月n日 / 毎月末日 / 毎月第n曜日               |
| `channel`                  | 通知先 (省略時はコマンドを実行したチャンネル)                                               |
| `date`                     | 1回のみ: 通知日 (`12/1` のように年を省略すると次に来る日付) / 繰り返し: 開始日 (隔週の起点) |
| `weekdays`                 | 曜日 (`月水金` など)。毎週・隔週・第n曜日で使用                                             |
| `day` / `nth`              | 毎月n日の「n」/ 第n曜日の「n」(5 = 最終週)                                                  |
| `mention`                  | メンション先のユーザーまたはロール (省略時は自分)                                           |
| `pre_notify`               | 事前通知 (n 分前)                                                                           |
| `nag_interval` / `nag_max` | 完了ボタンが押されるまで n 分おきに再通知 (最大回数。既定 3 回)                             |
| `holidays`                 | 祝日の扱い: 通知する (既定) / スキップ / 次の平日にずらす。1回のみでは指定できません        |
| `until` / `count`          | 終了日 / 回数の上限 (繰り返しのみ)                                                          |

`/remind edit` では、`pre_notify:0`・`nag_interval:0`・`count:0` でそれぞれの設定を解除、`until:なし` で終了日を解除できます。

使用例:

```text
/remind add content:ゴミ出し time:07:30 repeat:毎週 weekdays:火金
/remind add content:定例の資料準備 time:10:00 repeat:平日 holidays:次の平日にずらす pre_notify:10
/remind add content:薬を飲む time:21:00 repeat:毎日 nag_interval:10 nag_max:5
/remind add content:月次報告 time:09:00 repeat:毎月第n曜日 nth:5 weekdays:金 mention:@チーム
/remind in content:お湯が沸く minutes:3
```

#### 入力画面 (GUI) での操作

コマンドのオプションを覚えなくても、入力画面 (ポップアップ) と選択メニュー・ボタンですべての設定を操作できます。

- **登録**: `/remind new` → 「繰り返し」を選ぶ → 種類に合わせた入力画面 (内容・時刻・曜日などと通知先) に入力して登録します
- **詳細設定**: 登録・編集の結果に表示される [通知設定] [期間・祝日] ボタンから開きます
  - 通知設定: メンション先 (未選択なら自分)・事前通知・完了まで再通知の間隔と最大回数
  - 期間・祝日 (繰り返しのみ): 開始日・祝日の扱い・終了日・回数
  - 空欄にした項目は解除されます (開始日は空欄なら変更しません)
- **管理**: `/remind list` の選択メニューでリマインダを選ぶと、[基本設定を編集] [一時停止] / [再開] [削除] と詳細設定のボタンが表示されます。削除は確認してから行います

> [!NOTE]
> 通知先の投稿権限を確認するため、編集・再開・詳細設定の保存は、そのリマインダの通知先のチャンネルで行ってください (`/remind new` の入力画面で、実行したチャンネル以外を通知先に選んだ場合に権限を確認できないときも、同じく案内が表示されます)。

#### 通知とボタン

- 通知には「✅ 完了」「⏰ 5分 / 15分 / 30分 / 指定…」のボタンが付きます
  - **完了**: 通知を完了済みにし、以降の再通知を止めます
  - **スヌーズ**: 指定した時間の後に再通知します (指定… は 1〜1440 分)
- ボタンを操作できるのは、登録者・メンション対象 (ロールの場合はそのメンバー)・`MANAGE_GUILD` を持つメンバー・通知のあるチャンネルで `MANAGE_MESSAGES` を持つメンバーです
- 次の回が通知されると、前の回の通知からはボタンが外れます

#### 祝日の扱い

| 設定             | 動作                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 通知する         | 祝日も通常どおり通知します                                                                                              |
| スキップ         | 祝日に当たる回は通知しません (回数の上限には数えません)                                                                 |
| 次の平日にずらす | 祝日に当たる回を、次の平日 (土日・祝日でない日) の同じ時刻に通知します。振替先に通常の予定がある場合は 1 回にまとめます |

> [!NOTE]
> 祝日は「国民の祝日に関する法律」に基づいて計算しています (振替休日・国民の休日を含む、2099 年まで)。祝日法が改正された場合は `src/reminder/holidays.ts` の修正が必要です。

#### 権限と上限

- 通知先チャンネルを閲覧でき、メッセージを送信できる (スレッドの場合はスレッドで送信できる) メンバーのみ登録できます
- ロールへのメンションは、メンション可能なロールか、通知先で `MENTION_EVERYONE` を持つ場合のみ指定できます。`@everyone` は指定できません
- 編集・削除・一時停止・再開は、登録者と `MANAGE_GUILD` (サーバーの管理) を持つメンバーが行えます。`MANAGE_MESSAGES` はチャンネル単位で付与できるため、他人のリマインダの管理には使いません
- 有効なリマインダは 1 人 25 件、1 サーバー 500 件までです

#### 送信に失敗した場合

- Bot には通知先チャンネルの `VIEW_CHANNEL` と `SEND_MESSAGES` (スレッドの場合は `SEND_MESSAGES_IN_THREADS`) が必要です
- 一時的なエラー (5xx・レート制限) は自動で再試行します
- チャンネルの削除や権限不足で送信できない場合、そのリマインダは `⚠️ エラー` 状態になり停止します。`/remind list` で確認し、権限を直してから `/remind resume`、または `/remind edit` で通知先を変更してください
- Cron が遅れた場合、遅れて送る通知には「（予定 HH:MM から遅延）」と表示されます。本通知の時刻を過ぎた事前通知は送りません

## セットアップ

### 1. 依存関係のインストール

```bash
pnpm install
```

### 2. 環境変数の設定

`.dev.vars.example` を参考に `.dev.vars` を作成します（ローカル開発・コマンド登録用）。

```bash
cp .dev.vars.example .dev.vars
```

| 変数名                   | 説明                                                                       |
| ------------------------ | -------------------------------------------------------------------------- |
| `DISCORD_APPLICATION_ID` | Discord アプリケーション ID                                                |
| `DISCORD_PUBLIC_KEY`     | Discord アプリケーションの Public Key                                      |
| `DISCORD_TOKEN`          | Discord Bot トークン                                                       |
| `TARGET_CHANNEL_ID`      | 転送先チャンネル ID（本番用は `wrangler.jsonc` の `vars` で管理）          |
| `NEW_YEAR_CHANNEL_ID`    | 年越しメッセージ送信先チャンネル ID（本番用は `wrangler.jsonc` の `vars`） |
| `DISCORD_GUILD_ID`       | （任意）ギルド限定で即時にコマンド登録したい場合のサーバー ID              |

### 3. D1 データベースの作成 (リマインダ)

リマインダは Cloudflare D1 (バインディング名 `REMINDER_DB`) に保存します。初回のみデータベースを作成し、表示された `database_id` を `wrangler.jsonc` の `d1_databases` (トップレベルと `previews` の 2 箇所) に設定してください。

```bash
pnpm exec wrangler d1 create funya-ojisan-reminder
pnpm cf-typegen
```

スキーマは `migrations/` で管理しています。ローカル (`pnpm dev` 用) と本番のそれぞれに適用します。

```bash
# ローカル
pnpm exec wrangler d1 migrations apply funya-ojisan-reminder --local
# 本番 (デプロイ前に実行)
pnpm exec wrangler d1 migrations apply funya-ojisan-reminder --remote
```

プレビュー環境用に D1 データベースを分離した場合 (`wrangler.jsonc` の `previews.d1_databases` に別の `database_id` を設定した場合) は、そのデータベースにも同じマイグレーションを適用してください。適用しないとテーブルが存在せず、プレビュー環境でリマインダを操作できません。

> [!WARNING]
> `wrangler d1 migrations apply` は、設定ファイルのトップレベルの `d1_databases` から対象を解決し、`previews` は参照しません。`wrangler.jsonc` のままプレビュー用のデータベース名を指定すると見つからずに失敗し、名前を変えずに ID だけを分離している場合は本番のデータベースに適用されます。

プレビュー用のデータベースをトップレベルに指定した、マイグレーション専用の設定ファイル (例: `wrangler.preview-d1.jsonc`。コミット不要) を作り、`--config` で指定して適用します。

```jsonc
// wrangler.preview-d1.jsonc
{
	"name": "funya-ojisan",
	"d1_databases": [
		{
			"binding": "REMINDER_DB",
			"database_name": "<プレビュー用のデータベース名>",
			"database_id": "<プレビュー用のデータベース ID>",
			"migrations_dir": "migrations"
		}
	]
}
```

```bash
pnpm exec wrangler d1 migrations apply <プレビュー用のデータベース名> --remote --config wrangler.preview-d1.jsonc
```

マイグレーションを追加した場合は、ローカル・本番 (・分離したプレビュー) のそれぞれに再度適用してください。適用済みのものはスキップされます。

### 4. スラッシュコマンドの登録

```bash
pnpm register
```

`main` ブランチへのマージ時（`src/handlers/**` や `scripts/register.ts` 等の変更時）には、GitHub Actions (`.github/workflows/register-commands.yml`) から自動で `pnpm register` を実行できます。利用する場合はリポジトリの Secrets（`DISCORD_GUILD_ID` は Variables でも可）に以下を設定してください。

- `DISCORD_APPLICATION_ID`
- `DISCORD_TOKEN`
- `DISCORD_GUILD_ID`（任意: ギルド限定で登録する場合）

### 5. ローカル開発・動作確認

```bash
pnpm dev
```

リマインダの送信は毎分の Cron Trigger (`* * * * *`) で行います。ローカルで Cron を手動実行する場合は `--test-scheduled` を付けて起動し、`/__scheduled` にアクセスします。

```bash
pnpm exec wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"
```

### 6. デプロイ (Cloudflare Workers)

本番環境用のシークレットを設定し、`wrangler.jsonc` の `vars.TARGET_CHANNEL_ID` と `kv_namespaces`（バインディング名 `PANEL_KV`）、`d1_databases`（バインディング名 `REMINDER_DB`）を確認し、D1 のマイグレーションを本番に適用したうえでデプロイします。

> [!IMPORTANT]
> すでに本番環境に `wrangler secret put TARGET_CHANNEL_ID` でシークレットを登録している場合、`wrangler.jsonc` の `vars.TARGET_CHANNEL_ID` と名前が衝突して `wrangler deploy` が失敗します。移行時は事前に `pnpm exec wrangler secret delete TARGET_CHANNEL_ID` を実行してください。
> また、`wrangler.jsonc` の `previews` ブロックでは Preview URL を Discord の Interactions Endpoint URL として登録しない前提で本番と同じ `TARGET_CHANNEL_ID` / `PANEL_KV` / `REMINDER_DB` の ID を指定しています。プレビュー環境で実動作テストを行う場合は、専用チャンネル・専用 KV Namespace・専用 D1 データベースに分離してください (プレビュー環境では Cron Trigger は実行されません)。

```bash
pnpm exec wrangler secret put DISCORD_APPLICATION_ID
pnpm exec wrangler secret put DISCORD_PUBLIC_KEY
pnpm exec wrangler secret put DISCORD_TOKEN
pnpm deploy
```

デプロイ後、Discord Developer Portal の **Interactions Endpoint URL** に Workers の URL を設定してください。

## 開発コマンド

- `pnpm lint`: Biome による Lint & Format チェック
- `pnpm format`: Biome によるフォーマット適用
- `pnpm typecheck`: `tsgo` による型チェック
- `pnpm test`: Vitest によるテスト実行
- `pnpm cf-typegen`: `wrangler types` による型定義生成

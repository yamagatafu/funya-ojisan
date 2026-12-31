-- 年越し個別メッセージ (recipient_id = ユーザー ID または全員向け共通メッセージ '*')
CREATE TABLE IF NOT EXISTS new_year_letters (
	year INTEGER NOT NULL,
	recipient_id TEXT NOT NULL,
	author_id TEXT NOT NULL,
	content TEXT NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (year, recipient_id)
);

-- メンバーごとのメッセージ受取・DM送信記録
CREATE TABLE IF NOT EXISTS new_year_letter_deliveries (
	year INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	resolved_recipient_id TEXT NOT NULL,
	-- 1 = DM送信成功, 0 = DM失敗(Ephemeral表示のみ)
	dm_sent INTEGER NOT NULL,
	delivered_at INTEGER NOT NULL,
	PRIMARY KEY (year, user_id)
);

-- 対象メンバー退出時のチャンネル自動削除の監視・予約状態
CREATE TABLE IF NOT EXISTS channel_auto_deletions (
	channel_id TEXT NOT NULL,
	user_id TEXT NOT NULL,
	guild_id TEXT,
	-- 'watching' | 'pending_delete' | 'cancel_notify' | 'deleted'
	status TEXT NOT NULL,
	delete_at INTEGER,
	notice_message_id TEXT,
	retry_after INTEGER,
	locked_at INTEGER,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (channel_id, user_id)
);

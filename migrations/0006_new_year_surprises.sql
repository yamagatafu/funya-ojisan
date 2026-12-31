-- 年越し・正月サプライズイベント（カウントダウン・初日の出・タイムカプセル開封）の送信記録
CREATE TABLE IF NOT EXISTS new_year_events (
	event_key TEXT PRIMARY KEY,
	channel_id TEXT NOT NULL,
	-- 'sending' | 'retry' | 'sent' | 'failed'
	status TEXT NOT NULL,
	message_id TEXT,
	locked_at INTEGER,
	updated_at INTEGER NOT NULL
);

-- 初日の出ゲリラ参拝者 (年ごとに 1 人 1 回)
CREATE TABLE IF NOT EXISTS sunrise_worshippers (
	year INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	prayed_at INTEGER NOT NULL,
	PRIMARY KEY (year, user_id)
);
CREATE INDEX IF NOT EXISTS idx_sunrise_worshippers_year ON sunrise_worshippers (year, prayed_at);

-- 封印タイムカプセル (年ごとに 1 人 1 通、開封まで閲覧・変更不可)
CREATE TABLE IF NOT EXISTS time_capsules (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	year INTEGER NOT NULL,
	user_id TEXT NOT NULL,
	content TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	unsealed_at INTEGER,
	UNIQUE (year, user_id)
);
CREATE INDEX IF NOT EXISTS idx_time_capsules_year ON time_capsules (year, id);

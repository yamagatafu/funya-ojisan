-- 年越しあけおめメッセージの送信記録 (年ごとに 1 回だけ送信する)
CREATE TABLE IF NOT EXISTS new_year_greetings (
	year INTEGER PRIMARY KEY,
	channel_id TEXT NOT NULL,
	-- 'sending' | 'retry' | 'sent' | 'failed'
	status TEXT NOT NULL,
	message_id TEXT,
	locked_at INTEGER,
	updated_at INTEGER NOT NULL
);

-- おみくじの結果記録 (JST の日付ごとに 1 人 1 回)
CREATE TABLE IF NOT EXISTS omikuji_draws (
	user_id TEXT NOT NULL,
	-- YYYY-MM-DD (JST)
	draw_date TEXT NOT NULL,
	result_json TEXT NOT NULL,
	shared_at INTEGER,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (user_id, draw_date)
);

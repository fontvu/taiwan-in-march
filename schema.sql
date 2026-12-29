CREATE TABLE IF NOT EXISTS responses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  lang TEXT NOT NULL DEFAULT 'en',
  name TEXT,
  votes_json TEXT NOT NULL DEFAULT '[]',
  votes_text TEXT NOT NULL DEFAULT '',
  destination TEXT,
  idea TEXT,
  idea_link TEXT
);
CREATE INDEX IF NOT EXISTS idx_responses_created ON responses(created_at);

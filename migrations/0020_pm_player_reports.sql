-- Player reports (the user box / battle "report" button, /session/player-flag). Each is filed as a GitHub issue on
-- the project's repository when the Worker has a GITHUB_REPORTS_TOKEN; one report per reporter and player a day.
CREATE TABLE IF NOT EXISTS pm_player_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reported_id TEXT NOT NULL,
  reported_name TEXT NOT NULL,
  opponent_type TEXT NOT NULL,
  day INTEGER NOT NULL,
  issue_url TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pm_player_reports_once_a_day ON pm_player_reports (reporter_id, reported_id, day);

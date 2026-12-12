-- Multiplayer battles: server-sent events queued per player (delivered by the /pm/session/events stream) and the
-- state of each running battle.
CREATE TABLE IF NOT EXISTS pm_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  event TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_events_user ON pm_events (user_id, id);
CREATE TABLE IF NOT EXISTS pm_battles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_battles_user ON pm_battles (user_id);

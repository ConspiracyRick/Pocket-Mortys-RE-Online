-- Bot trainers in the multiplayer world rooms (spawned like the wild Mortys, on tiles players have walked on).
CREATE TABLE IF NOT EXISTS pm_bots (
  id TEXT PRIMARY KEY,
  world_id TEXT NOT NULL,
  username TEXT NOT NULL,
  avatar_id TEXT NOT NULL,
  level INTEGER NOT NULL,
  team TEXT NOT NULL,
  x INTEGER NOT NULL,
  z INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'IDLE',
  battle_user TEXT,
  created_at INTEGER NOT NULL,
  state_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_bots_world ON pm_bots (world_id);

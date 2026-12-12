-- Wild Mortys in the multiplayer world rooms. The server doesn't have the dimensions' collision, so it learns each
-- world's walkable tiles from where players have stood (/pm/session/position) and spawns wild Mortys on those.
CREATE TABLE IF NOT EXISTS pm_world_tiles (
  world_id TEXT NOT NULL,
  x INTEGER NOT NULL,
  z INTEGER NOT NULL,
  PRIMARY KEY (world_id, x, z)
);
CREATE TABLE IF NOT EXISTS pm_wild_mortys (
  id TEXT PRIMARY KEY,
  world_id TEXT NOT NULL,
  morty_id TEXT NOT NULL,
  variant INTEGER NOT NULL DEFAULT 0,
  x INTEGER NOT NULL,
  z INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'IDLE',
  battle_user TEXT,
  created_at INTEGER NOT NULL,
  state_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_wild_mortys_world ON pm_wild_mortys (world_id);

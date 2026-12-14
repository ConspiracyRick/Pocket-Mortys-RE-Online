-- Moving Mortys passes: one per player and event (src/mpMovingMortys.ts). last_cycle is the jump the player was last
-- told about; claimed once they've beaten or caught the event's Morty.
CREATE TABLE IF NOT EXISTS pm_mm_passes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  mode_id TEXT NOT NULL,
  shard_id TEXT NOT NULL,
  claimed INTEGER NOT NULL DEFAULT 0,
  last_cycle INTEGER NOT NULL DEFAULT -1,
  phase_told TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, event_id)
);

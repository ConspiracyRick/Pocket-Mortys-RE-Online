-- The multiplayer arena (NetworkArenaAPI, original protocol under /pm/arena/*): a player's trophies per weekly event
-- with the team others battle (their active deck when they last fought), and claimed rewards.
CREATE TABLE IF NOT EXISTS pm_arena_scores (
  event_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  score INTEGER NOT NULL DEFAULT 0,
  team TEXT NOT NULL DEFAULT '[]',
  claimed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS pm_arena_scores_rank ON pm_arena_scores (event_id, score DESC);

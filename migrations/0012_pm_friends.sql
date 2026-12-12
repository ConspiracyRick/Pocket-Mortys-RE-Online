-- Multiplayer friends. One row per direction: a request is (from, to, 'pending'); an accepted friendship is two
-- 'accepted' rows. Removing deletes both directions.
CREATE TABLE IF NOT EXISTS pm_friends (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, friend_id)
);
CREATE INDEX IF NOT EXISTS pm_friends_friend ON pm_friends (friend_id);

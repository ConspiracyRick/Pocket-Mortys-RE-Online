-- Multiplayer avatars a player owns (/session/player-avatar/buy); the worn one is users.avatar_id.
CREATE TABLE IF NOT EXISTS pm_owned_avatars (
  user_id TEXT NOT NULL,
  avatar_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, avatar_id)
);

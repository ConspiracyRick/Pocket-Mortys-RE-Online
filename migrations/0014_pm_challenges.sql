-- Multiplayer challenges: each player's progress per challenge, and when a claimed one opens again.
CREATE TABLE IF NOT EXISTS pm_challenges (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  challenge_id TEXT NOT NULL,
  progress INTEGER NOT NULL DEFAULT 0,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, challenge_id)
);

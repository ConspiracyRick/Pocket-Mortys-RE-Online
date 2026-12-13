-- Multiplayer deck / storage slots (v2.40.2 rules: 3 decks to start, up to 9, 5 coupons each; 350 Morty slots, up to
-- 750, +100 for 5 coupons, +100 free once for 10 Batteries). Players from before keep the 750 storage v2.41.0 gave.
CREATE TABLE IF NOT EXISTS pm_player_slots (
  user_id TEXT PRIMARY KEY,
  decks_owned INTEGER NOT NULL,
  morty_slots INTEGER NOT NULL,
  slots_ftue INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO pm_player_slots (user_id, decks_owned, morty_slots, slots_ftue)
  SELECT id, MAX(3, (SELECT COUNT(*) FROM decks d WHERE d.user_id = users.id)), 750, 1 FROM users;

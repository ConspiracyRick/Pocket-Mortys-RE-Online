-- Multiplayer bag (MPOpponentData.items): what /session/buy-item adds to and player-details lists as owned_items.
CREATE TABLE pm_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, item_id)
);

-- Dimension first-visit (FTUE) rewards handed out once per player and dimension, and the one-time FTUE items
-- (/session/dispense-item).
CREATE TABLE IF NOT EXISTS pm_dimension_ftue (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dimension_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, dimension_id)
);
CREATE TABLE IF NOT EXISTS pm_ftue_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, item_id)
);

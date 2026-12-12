-- Multiplayer trading (the original's /trading service). A trade request lists one of the player's Mortys and the
-- species (and variant) they want for it; friends offer a matching Morty; the requester accepts one offer and the two
-- Mortys swap owners. Listed / offered Mortys carry owned_mortys.locked = 1 (the trade lock) until it's over.
CREATE TABLE IF NOT EXISTS pm_trades (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owned_morty_id TEXT NOT NULL,
  request_morty_id TEXT NOT NULL,
  request_variant INTEGER NOT NULL DEFAULT 0,
  is_free_trade INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_trades_user ON pm_trades (user_id);
CREATE TABLE IF NOT EXISTS pm_trade_offers (
  id TEXT PRIMARY KEY,
  trade_id TEXT NOT NULL REFERENCES pm_trades(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owned_morty_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_trade_offers_trade ON pm_trade_offers (trade_id);
CREATE INDEX IF NOT EXISTS pm_trade_offers_user ON pm_trade_offers (user_id);
CREATE TABLE IF NOT EXISTS pm_trades_done (
  id TEXT PRIMARY KEY,
  request_user_id TEXT NOT NULL,
  offer_user_id TEXT NOT NULL,
  morty_request_id TEXT NOT NULL,
  morty_offer_id TEXT NOT NULL,
  trade_offer_id TEXT NOT NULL,
  trade_request_id TEXT NOT NULL,
  is_free_trade INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_trades_done_req ON pm_trades_done (request_user_id);
CREATE INDEX IF NOT EXISTS pm_trades_done_off ON pm_trades_done (offer_user_id);
-- Free trades used in the current cooldown window.
CREATE TABLE IF NOT EXISTS pm_trade_cooldowns (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  trades INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);

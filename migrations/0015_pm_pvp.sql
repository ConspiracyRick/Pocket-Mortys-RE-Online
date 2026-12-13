-- Player vs player battles: invites (NetworkBattleInviteAPI: /session/battle-invite/create|response|revoke) and the
-- battles between two players (both submit a move each turn; the server resolves the turn once both are in).
CREATE TABLE IF NOT EXISTS pm_battle_invites (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  from_user TEXT NOT NULL,
  to_user TEXT NOT NULL,
  battle_type TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_battle_invites_from ON pm_battle_invites (from_user);
CREATE INDEX IF NOT EXISTS pm_battle_invites_to ON pm_battle_invites (to_user);
CREATE TABLE IF NOT EXISTS pm_pvp_battles (
  id TEXT PRIMARY KEY,
  user_a TEXT NOT NULL,
  user_b TEXT NOT NULL,
  type TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pm_pvp_a ON pm_pvp_battles (user_a);
CREATE INDEX IF NOT EXISTS pm_pvp_b ON pm_pvp_battles (user_b);

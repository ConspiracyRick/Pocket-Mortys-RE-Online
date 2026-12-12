-- The player's own lock on a multiplayer Morty (MPOpponentMortyData.isLocked, the stats screen's Lock button): a
-- locked Morty can't be released or put up for trade. owned_mortys.locked stays the trade-offer lock.
ALTER TABLE owned_mortys ADD COLUMN mp_locked INTEGER NOT NULL DEFAULT 0;

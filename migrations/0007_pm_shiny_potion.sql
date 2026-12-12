-- Multiplayer Shiny Potion (MPShinyPotionData): when the player's running potion ends (unix seconds, 0 = none).
ALTER TABLE users ADD COLUMN mp_shiny_until INTEGER NOT NULL DEFAULT 0;

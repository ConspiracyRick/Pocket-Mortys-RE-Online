# Data from outside the APK

The v2.41.0 / v2.40.2 APKs hold the game data tables, but the original servers decided some things
themselves. These notes record what other sources say, and how sure each item is.

## pocketmortys.net (game 2.41.0, asset 1011)
- `/dimensions`: the Mortys each multiplayer dimension spawns, by rarity. Used in `src/mpDimensions.ts`.
  The rarity odds aren't published; the port uses 60/28/9/3.
- `/raids`: each raid boss's special Morty and the 10-tier rank reward ladder. Used in `src/mpRaids.ts`.
- `/morty-games`: tournament trainers; the same as the APK's TournamentTrainerInfo.

## Gameplay video "How to trade Mortys in Pocket Mortys Multiplayer"
- Swap Shop: 3 slots. The free one comes back 24 h after it closes ("Cambio gratis desbloqueado
  en 23 h 59 m"); the other two cost 3 coupons each ("Comprar 3"). Used for TRADE_PREMIUM_COST.

## Project-Pocket-Mortys/NodeJS (GPLv3 community server, 2026)
Only facts are taken from it, not code. Its numbers are partly its own choices, so each one
is marked.
- Matches the original (confirmed elsewhere): trading config premium_trade_cost 3, max_trades 3,
  trade_cooldown_minutes 1440. Morty slots 350/750/+100 for 5 coupons.
- Dimension first-visit avatars: 5 AvatarFrank, 6 AvatarDrXenonBloom, 7 AvatarBethTheDestroyer
  (used in dimensionFtueDispense).
- Their own choices, not used: every dimension owned (the port does the same, since prices are lost),
  one wild pool for every room with a 1-in-5000 shiny chance, and deck slots at 10 coupons
  (the v2.40.2 APK says 5).
- Map pickups (not yet in the port): 3 per room; 20% are crates with 100-200 coins plus 2-3
  weighted items (Morty Chip 50, Serum 100, Halzinger 25, Poison/Paralysis Cure 75, Plutonic Rock
  100, attack/defence/speed Mega Seed 5). The rest are one crafting part (Battery, Fleeb, Bacteria
  Cell, Circuit Board, Dark Energy Ball, Tin Can, Cable, Turbulent Juice Tube), weighted equally.
  The weights are probably theirs.
- Moving Mortys `/moving-mortys/events/list` shape: event_data [{event_id, reward_morty_id,
  easy_mode/hard_mode {mode_id, cost_of_entry, dimensions_available, shiny_reward_chance,
  pulsing_reward_chance}, event_end}], or next_event_active while building up. Values are theirs.
- Raid `/event/brackets` shape: results [{raid_event_id, reward_bracket_start, reward_bracket_end,
  base_quantity, base_type (ITEM/COIN/COUPON/MORTY), base_parameters {ids}, bonus_quantity,
  bonus_type ...}]: the original protocol's reward rows (their values are a 2025 rerun of theirs).
- Arena events list values (energy 100, 10 min refill, free battles) are theirs.
- Endpoints the original client has that the port hasn't served yet: /session/collect-pickup,
  /session/battle-boss, /lte/fyre/events/list, /moving-mortys/*, /promos/active, /event/check,
  /event/pendingRewards, /session/incentive/reject, /session/owned_morties/learn-attacks.

## pocketmortys.net guides and update notes
- Fight Pits (the arena): 1 Isotope per fight, max 5, one back every 30 minutes; out of Isotopes a fight
  costs 2 Club Rick coupons; up to 5 Mortys; losing costs nothing; a unique Morty goes to the top-ranked players.
- Update notes: Anime dimension (2.35.0) unlocks for purchase at level 5, Anatomy Park (2.37.0) at level 10.
  2.34.0 added the storage system (expandable Morty slots up to 750, 3 more deck slots). 2.36.0 added Shiny Potions
  (two hours). The APK's IAPInfo shows dimensions 5-7 were real-money packs.
- Formulas guide: stats, XP, combination level and EV rules; these match the decompiled MortyData / MortyDefs.
  Where they differ (the XP level factor has no upper cap in the code), the code wins.

## Rick and Morty wiki: List of Pocket Mortys dimensions (checked 2026-12-13)
- Minimum player level per dimension: Mortyland 1, Plumbubo Prime 51b 5, Mortopia 15, GF Mortanic 30, Anime 5,
  Anatomy Park 10, Froopyland 15. WORLDS now uses these minimums (Mortopia was 10, GF Mortanic 20; Froopyland's 15
  is confirmed).
- The wiki's exotic / epic / rare / common Morty pools for dimensions 1-5 match src/mpDimensions.ts (from
  pocketmortys.net) once its duplicate rows are dropped (Dethklok Fan, Robot Chicken, Dethklok Morty). It has no
  pools for Anatomy Park or Froopyland.

## Project Mortys recompile (PocketVita server), checked 2026-12-13
A fan PC/PS Vita recompile of an older Pocket Mortys (Unity 2018.2, build 1.0.240) with its own server
(game.pocketvita.download). Only facts were taken from it:
- Stats: a level 5 Sailboat Morty (base 100/95/90/85) with IVs HP 4 / ATK 4 / DEF 8 / SPD 2 and no EVs showed
  25 / 14 / 14 / 13 — exactly what statFor gives; HP IV is the truncated average of the other three. EVs show as a
  percentage of the cap.
- Raid reward screen: the same coins / credits / chips / special Morty per tier as RAID_REWARD_TIERS, with rank
  brackets about 1/10 the size (1, 2, 3, 4-5, 6-10, 11-20, 21-30, 31-50, 51-75...), plus a VICTORY reward of
  2000 coins and 1 Morty chip for everyone who beats the boss (RAID_VICTORY_REWARD).
- It has no Anatomy Park or Froopyland quest code, so it doesn't help with those.

## Project-Pocket-Mortys/NodeJS and /.github, re-checked 2026-12-13 (facts only; GPLv3 code not used)
- /event/brackets in server.js holds the Killer Asteroid raid's reward rows (RaidBossKillerAsteroid_2025): per rank
  bracket a base reward and a bonus that comes when the boss is beaten. Now src/mpRaidEvents.ts.
- `events` table: the same raid's settings (world 1, tile 37,58, threat 10, 30,860,800 HP, 60,275 health bars,
  50 permits to start, buy-in 1, no ticket); also a Moving Mortys event (MortyMiami at 35,56).
- /session/battle-custom-battle is an empty stub there: no Anatomy Park FTUE battle teams.
- .github/sp/gacha-info: the campaign gacha's configuration (drop rates 80/12/6/2 for divisions 1-4, promo chance
  0.06, the three pulls' contents). Used by the client's built-in default (GachaData), with the port's own costs.

## Anatomy Park video (BUCHONA, Spanish, 37 min, 288p copy), checked 2026-12-14
A level-50 player exploring Anatomy Park after the dimension quest (no quest scenes, so no FTUE battle teams).
89 wild encounters read from the battle screen (name + rarity label): the dimension's own Mortys plus Flannel,
Fear Hole (common), Snot, Cocoon, Mushroom Pizza, Plumbus Worker (rare), Jetpack (epic) and exotics from every
other dimension. Added to MP_DIMENSIONS["6"]. Wild Mortys there were level ~72-74.

## Anatomy Park FTUE video (NNed, "Pocket Mortys New Map Anatomy Park", 6 min), checked 2026-12-14
The whole dimension quest at player level 43 with a level-81 team: "You received the Anatomy Park dimension!", Rick
and Ruben's intro at the portal, the Haunted Liver, then three fights against Dr Xenon Bloom ("You are challenged by
Dr Xenon Bloom!", no running): 1) Hepatitis A Morty L80 (rare, Rock; used Immunization), 2) Gonorrhea Morty L80
(exotic) + Hepatitis C Morty L80 (epic, Rock), after which he sends you to the Alveoli Forest, 3) in the intestines
Tuberculosis Morty L81 (exotic, Scissors; Effete Charm) + E. Coli Morty L80 (common, Paper; Aura, Vaporize) +
Bubonic Plague Morty L80 (exotic, Scissors). Then the all-access park pass and "You received the Dr. Xenon Bloom
avatar." The disease Mortys reuse other Mortys' sprites (Flu, default Morty, Hobo, Shadow, Blob, Pale) - CUSTOM_BATTLES
in pm.ts. Immunization is in no Morty's move list (server-side moves); the port uses the stand-ins' own moves.

## More gameplay videos, checked 2026-12-14
- BUCHONA, Froopyland (Spanish, 12 min): the Froopyland quest (Beth the Destroyer looking for Tommy, the wristband
  scanner, "Froopy Data 0/4" points with SCAN / STAB choices, the Froopy creature's "kneel before King Tommy"); the
  teleporter's minimum player level is 15; wild Hatchling (common), Pterodactyl (exotic) and Apeborg (epic, added).
- Paindex24, Anime Dimension (Spanish channel, English game, 24 min): the Anime quest end to end - matches
  AnimeFTUEManager (Elle's Dragon's Tear, the citizen, Frank's note, "You received the Frank avatar"). The
  dimension picker shows the unlock levels 5 / 15 / 30 / 5. Wild exotics at L49 incl. Pill Bug (added). A challenge
  reward of an avatar already owned paid 500 Flurbos instead (now the dimension FTUE rewards do the same).
- KobesMind, "Froopy Land new Mortys" (English, 11 min): Plumbubo Prime 51b in multiplayer, not the Froopyland
  dimension; Club Rick sells avatars for 10 Club Rick Credits and Morty Chips for 500 coins.

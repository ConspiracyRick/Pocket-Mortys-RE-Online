# Pocket-Mortys-RE-Online

Online backend for the **Pocket Mortys RE** fan port (Windows, and later Nintendo 3DS). It replaces the
original multiplayer servers, which are not available to the port, with a small HTTPS API on
**Cloudflare Workers** and a **Cloudflare D1** (SQLite) database.

| Piece | Name |
| --- | --- |
| Worker | `pocket-mortys-re-online-api` |
| D1 database | `pocket-mortys-re-online-db` |
| Windows client | `clients/unity/PMOnlineClient.cs` |

This is an unofficial fan project. It contains no game assets or data; clients send Morty ids and stats
from their own copy of the game.

## What works (v0.1.0)

- **Accounts** - username + password (PBKDF2-SHA256), 30-day bearer tokens, per-platform sessions.
- **Online Mortys and decks** - upload Mortys from a save, up to 5 deck slots of up to 5 Mortys.
- **Arena PvP** - energy (5, one back every 30 min), matchmaking against another player's active deck
  near your rating (or a rating-scaled bot), one-time result reports, Elo rating, leaderboard, coin rewards.
- **Trading** - offer a Morty and name the species / minimum level you want; another player accepts with a
  match and the two Mortys swap owners in one transaction. Deck Mortys can't be traded.
- **Raid bosses** - one shared HP pool per raid, damage leaderboard, coin + coupon rewards when it falls.
- **Tournaments** - timed ladders scored by arena results (+3 win, +1 loss), standings, rank rewards.
- **Admin** - create raids and tournaments with the `ADMIN_KEY` secret.

Battles run on the client and the client reports the outcome, so the server trusts results (each match can
only be reported once and expires after 30 minutes). Server-side battle validation is a later step.

## Set up and deploy

You need a Cloudflare account and Node 18+.

```bash
npm install
npx wrangler login
npx wrangler d1 create pocket-mortys-re-online-db      # copy the printed database_id into wrangler.toml
npm run db:migrate:remote
npx wrangler secret put ADMIN_KEY                     # any long random string
npm run deploy                                        # prints https://pocket-mortys-re-online-api.<you>.workers.dev
curl https://pocket-mortys-re-online-api.<you>.workers.dev/health
```

Local run: `npm run db:migrate:local && npm run dev` (http://localhost:8787).

Tests: `npm test` compiles the Worker and runs `test/smoke.mjs`, which drives every endpoint against an
in-memory SQLite database that mimics D1 (no Cloudflare account needed).

GitHub Actions (`.github/workflows/deploy.yml`) runs the tests on every push and deploys `main` when the
repository has the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.

## API

JSON in, JSON out. Authenticated calls send `Authorization: Bearer <token>`. Errors look like
`{ "ok": false, "error": "code", "message": "..." }` with a matching HTTP status. Paths reuse the original
client's endpoint names where one existed.

| Method | Path | Body / query | Notes |
| --- | --- | --- | --- |
| GET | `/health` | | DB check |
| POST | `/user/register` | `username, password, platform?` | 201 + token |
| POST | `/user/login` | `username, password, platform?` | token |
| POST | `/user/logout` | | ends this token |
| POST | `/user/delete` | `password` | deletes the account and everything it owns |
| GET/POST | `/session/state` | | profile, online Mortys, decks |
| POST | `/session/owned_morties/upload` | `mortys: [{mortyId, level, xp?, data?}]` | 1-50 at a time |
| POST | `/session/owned_morties/update` | `id, level, xp?, data?` | refreshes an uploaded Morty; refused while it is in a trade offer |
| POST | `/session/owned_morties/lock` | `id, locked` | |
| POST | `/session/deck/edit` | `slot, mortyIds[], active?` | |
| POST | `/session/avatar` | `avatarId` | |
| GET/POST | `/arena/energy/fetch` | | |
| GET/POST | `/arena/events/list` | | upcoming/active tournaments |
| POST | `/arena/battle/find` (alias `/arena/battle/bot`) | | spends 1 energy; returns `matchId`, opponent, `opponentDeck` |
| POST | `/arena/battle/report` | `matchId, result: win/loss` | once per match |
| GET/POST | `/arena/battle/history` | | last 30 matches |
| GET/POST | `/arena/scores/list` | `?limit=` | leaderboard + your rank |
| GET/POST | `/arena/rewards/pending/list`, `/arena/rewards/list` | | |
| POST | `/arena/rewards/claim` | `ids?` | |
| GET/POST | `/trading/config` | | |
| POST | `/trading/offer/create` | `ownedMortyId, wantedMortyId?, minLevel?` | max 5 open |
| GET/POST | `/trading/offer/list` | `?mortyId=&wantedMortyId=` | others' open offers |
| GET/POST | `/trading/offer/mine` | | |
| POST | `/trading/offer/accept` | `offerId, ownedMortyId` | swaps owners |
| POST | `/trading/offer/cancel` | `offerId` | |
| GET/POST | `/raid/current` | | running raid + your damage |
| POST | `/raid/attack` | `raidId, damage` | max 5000 per attack, 20 attacks |
| GET/POST | `/shard/scores` | `?raidId=` | raid leaderboard |
| POST | `/raid/rewards/claim` | `raidId` | after the raid |
| GET/POST | `/event/check`, `/event/brackets` | `?eventId=` | tournaments |
| GET/POST | `/event/pendingRewards` | | finished, unclaimed |
| POST | `/event/claimRewards` | | |
| POST | `/admin/event/create` | `name, startsAt, endsAt, rules?` | `X-Admin-Key` |
| POST | `/admin/raid/create` | `bossMortyId, bossLevel, maxHp, startsAt, endsAt` | `X-Admin-Key` |

Times are Unix seconds.

## Layout

```
src/index.ts          router
src/lib.ts            env, errors, JSON, PBKDF2 / SHA-256, sessions
src/routes/*.ts       user, session, arena, trading, raid, event
migrations/*.sql      D1 schema
test/smoke.mjs        end-to-end test (Node + node:sqlite D1 shim)
clients/unity/        C# client for the Windows port
```

## Next steps

- Hook the Windows port's multiplayer screens (arena, trade kiosk, raid, tournament) to `PMOnlineClient`.
- 3DS client (libctru `httpc`, HTTPS) using the same endpoints.
- Server-side battle validation, friends, live battle rooms (Durable Objects).

## Original-client protocol (`/pm`)

The original game's multiplayer API, rebuilt from the decompile, is served under `/pm` so the ported original
screens can talk to this server unchanged. `docs/original-protocol.md` lists every call the client makes (97) and
which ones are implemented.

| Method | Path | Notes |
|---|---|---|
| POST | `/pm/user/register` | `{username, player_avatar_ids}` -> `{secret, player_id, username, player_avatar_id}` |
| POST | `/pm/user/link` | Bearer token of a normal account -> a `secret` for the original screens |
| POST | `/pm/user/login` | `{secret, consent_identifier}` -> `{session_url}` |
| GET | `/pm/session/events` | server-sent events: `session_start`, then keep-alives |
| POST | `/pm/session/ping` | keeps the session alive |
| POST | `/pm/session/state` | `{session_id, state}` |
| POST | `/pm/session/player-details` | the original MPPlayerData shape: level/XP (port level curve), currencies, decks, Mortys, avatars, tags |
| POST | `/pm/session/heal` | heals the active deck (HP to hp_stat, ailments cleared, PP refilled) and resets the win streak |
| POST | `/pm/session/buy-item` | `{session_id, item_id}` -> coins, coupons and the new bag count; the v2.41.0 multiplayer shop (store levels from mpdata ItemInfo, all prices 0) |
| POST | `/pm/session/use-item` | `{session_id, owned_morty_id, item_id}` -> the Morty after a Serum / Halzinger / cure / Plutonic Rock (campaign rules and amounts), and the item's new count |
| POST | `/pm/session/use-shiny-potion` | `{session_id}` -> spends a Shiny Potion and starts it (30 minutes, port default); player-details lists it under `play_shiny_potion` while it runs |
| POST | `/pm/session/owned_morties/lock` | `{session_id, owned_morty_id, is_locked}` -> the player's own lock (a locked Morty can't be released or offered for trade) |
| POST | `/pm/session/owned_morties/attempt-release-multiple`, `/pm/session/owned_morties/release-multiple` | `{session_id, owned_morty_ids}` -> check / release for good (not locked, not the last Morty of the active deck); returns the decks |
| POST | `/pm/session/join-room` | `{session_id, world_id}` -> room with the other players in that world |
| POST | `/pm/session/position` | `{session_id, x, z, direction}` - the player's tile (stands in for the original's UDP room sync) |
| POST | `/pm/session/room-users` | `{session_id}` -> the other players in the room with their tiles |

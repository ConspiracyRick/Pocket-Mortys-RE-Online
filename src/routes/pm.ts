// The original Pocket Mortys multiplayer protocol, served under /pm so the ported original client can point
// NetworkDefs.GAME_ENDPOINT at "<worker>/pm" instead of https://{shard}.game.bps-pmnet.com.
//
// What the original client does (from the libil2cpp decompile, see docs/original-protocol.md):
//   POST /user/register {username, player_avatar_ids}  -> {secret, player_id, username, player_avatar_id}
//   POST /user/login    {secret, consent_identifier}   -> {session_url}
//   GET  <session_url>  (server-sent events)           -> event "session_start": {session_id, ping_url,
//                                                          ping_interval, keep_alive, worlds}
//   every other call: POST JSON with session_id in the body (e.g. /session/heal heals the active deck).
// Errors are {"error": {"code": "<ENUM_NAME>"}} with the code taken from the calling API's error enum.
import { ApiError, Ctx, Env, User, body, createSession, hashPassword, json, now, randomId, setting, sha256 } from "../lib.js";
import { MP_EVOLUTIONS } from "../mpEvolutions.js";
import { MP_GACHA_ITEMS, MP_MORTYS_BY_DIVISION } from "../mpGacha.js";
import { AttackEffect, MP_ATTACKS, MP_MORTYS } from "../mpBattleData.js";
import { MP_AVATARS } from "../mpAvatars.js";
import { raidBossesForWorld } from "../mpRaid.js";
import { currentEnergy } from "./arena.js";
import { ARENA_REWARD_BRACKETS } from "../mpArena.js";
import { pickWildMorty } from "../mpDimensions.js";
import { MM_CYCLE_SECONDS, MM_MODES, mmCycle, mmDimension, mmEventById, mmEventDict, mmEventFor, mmHash, mmPhase, type MMEvent } from "../mpMovingMortys.js";

const USERNAME = /^[A-Za-z0-9_\-]{3,20}$/;
const PING_INTERVAL = 30;   // seconds between client pings
const KEEP_ALIVE = 90;      // the client drops the session after this long without a server keep-alive
const SESSION_TTL = 6 * 3600;

// The multiplayer dimensions (MPWorldDefs.SetUp reads world_id and player_level {min, max}). The minimum levels are
// the ones the Rick and Morty wiki lists (List of Pocket Mortys dimensions): Mortyland 1, Plumbubo Prime 51b 5,
// Mortopia 15, GF Mortanic 30, Anime 5, Anatomy Park 10, Froopyland 15 (Anime and Anatomy Park also match the 2.35.0
// / 2.37.0 update notes). The maximums came from the live servers and aren't known; these are the port's.
// They were real-money packs (IAPMPDimension5/6/7Pack, $11.99 / $9.99 / $9.99); the port gives them free.
const WORLDS = [
  { world_id: "1", player_level: { min: 1, max: 10 } },
  { world_id: "2", player_level: { min: 5, max: 20 } },
  { world_id: "3", player_level: { min: 15, max: 30 } },
  { world_id: "4", player_level: { min: 30, max: 40 } },
  { world_id: "5", player_level: { min: 5, max: 100 } },
  { world_id: "6", player_level: { min: 10, max: 100 } },
  { world_id: "7", player_level: { min: 15, max: 100 } },
];
const ROOM_ACTIVE = 120; // a session counts as present in its room if it pinged within this many seconds

// Original error shape.
export function pmError(code: string, status = 400): Response {
  return json({ error: { code } }, status);
}

async function sessionUser(env: Env, sessionId: unknown): Promise<User | null> {
  if (typeof sessionId !== "string" || sessionId.length < 8 || sessionId.length > 80) return null;
  const row = await env.DB.prepare(
    `SELECT u.* FROM pm_sessions s JOIN users u ON u.id = s.user_id WHERE s.session_id = ? AND s.expires_at > ?`
  ).bind(sessionId, now()).first<User & { password_hash?: string }>();
  if (!row) return null;
  delete row.password_hash;
  return row;
}

export async function requireSession(ctx: Ctx): Promise<{ user: User; sessionId: string; b: Record<string, unknown> }> {
  const b = await body<Record<string, unknown>>(ctx);
  const sessionId = (b.session_id ?? ctx.url.searchParams.get("session_id")) as string;
  const user = await sessionUser(ctx.env, sessionId);
  if (!user) throw new ApiError(401, "SESSION_NOT_FOUND", "Session expired; log in again.");
  return { user, sessionId, b };
}

async function issueSecret(env: Env, userId: string): Promise<string> {
  const secret = randomId(32);
  await env.DB.prepare("INSERT INTO pm_secrets (secret_hash, user_id, created_at) VALUES (?, ?, ?)")
    .bind(await sha256(secret), userId, now()).run();
  return secret;
}

// POST /pm/user/register {username, player_avatar_ids: [..]}
export async function register(ctx: Ctx): Promise<Response> {
  const b = await body<{ username?: unknown; player_avatar_ids?: unknown }>(ctx);
  const username = typeof b.username === "string" ? b.username.trim() : "";
  if (!USERNAME.test(username)) return pmError(username.length < 3 || username.length > 20 ? "USERNAME_LENGTH" : "USERNAME_CHARACTERS");
  const avatars = Array.isArray(b.player_avatar_ids) ? b.player_avatar_ids.filter((a): a is string => typeof a === "string") : [];
  const avatar = avatars[0] ?? "PlayerAvatarRick";
  const t = now();
  const id = randomId();
  try {
    // No password on this path: the secret is the credential. The hash below can never match a login.
    await ctx.env.DB.prepare(
      `INSERT INTO users (id, username, password_hash, avatar_id, arena_energy, energy_updated, created_at, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, username, await hashPassword(randomId(32)), avatar, setting(ctx.env, "ARENA_ENERGY_MAX"), t, t, t).run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) return pmError("USERNAME_DUPLICATE", 409);
    throw e;
  }
  await ctx.env.DB.prepare("INSERT INTO decks (user_id, slot, morty_ids, is_active) VALUES (?, 0, '[]', 1)").bind(id).run();
  const secret = await issueSecret(ctx.env, id);
  return json({ secret, player_id: id, username, player_avatar_id: avatar });
}

// POST /pm/user/link (Authorization: Bearer <RE token>) -> {secret}: lets an account made with a password on the
// main API sign in from the original multiplayer screens too.
export async function link(ctx: Ctx): Promise<Response> {
  if (!ctx.user) throw new ApiError(401, "unauthorized", "Log in first.");
  return json({ secret: await issueSecret(ctx.env, ctx.user.id), player_id: ctx.user.id, username: ctx.user.username, player_avatar_id: ctx.user.avatar_id });
}

// POST /pm/user/login {secret, consent_identifier} -> {session_url}
export async function login(ctx: Ctx): Promise<Response> {
  const b = await body<{ secret?: unknown }>(ctx);
  if (typeof b.secret !== "string" || b.secret.length < 16 || b.secret.length > 128) return pmError("SECRET_INVALID", 401);
  const row = await ctx.env.DB.prepare("SELECT user_id FROM pm_secrets WHERE secret_hash = ?")
    .bind(await sha256(b.secret)).first<{ user_id: string }>();
  if (!row) return pmError("SECRET_INVALID", 401);
  const t = now();
  const sessionId = randomId(24);
  // One live session per player, like the original (a new login ends the old one).
  await ctx.env.DB.prepare("DELETE FROM pm_sessions WHERE user_id = ?").bind(row.user_id).run();
  await ctx.env.DB.prepare(
    "INSERT INTO pm_sessions (session_id, user_id, created_at, last_ping, expires_at) VALUES (?, ?, ?, ?, ?)"
  ).bind(sessionId, row.user_id, t, t, t + SESSION_TTL).run();
  await ctx.env.DB.prepare("UPDATE users SET last_seen = ? WHERE id = ?").bind(t, row.user_id).run();
  const base = `${ctx.url.origin}/pm`;
  return json({ session_url: `${base}/session/events?session_id=${sessionId}` });
}

// GET /pm/session/events?session_id=..  Server-sent events: session_start, then comment keep-alives.
export async function events(ctx: Ctx): Promise<Response> {
  const sessionId = ctx.url.searchParams.get("session_id") ?? "";
  const user = await sessionUser(ctx.env, sessionId);
  if (!user) return pmError("SESSION_NOT_FOUND", 401);
  const base = `${ctx.url.origin}/pm`;
  const start = {
    session_id: sessionId,
    ping_url: `${base}/session/ping`,
    ping_interval: PING_INTERVAL,
    keep_alive: KEEP_ALIVE,
    worlds: WORLDS,
  };
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(`event: session_start\ndata: ${JSON.stringify(start)}\n\n`));
      // Queued events (battles) go out within a second; a comment keeps the connection alive in between.
      let ticks = 0;
      let busy = false;
      timer = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          for (const e of await takeEvents(ctx.env, user.id)) controller.enqueue(enc.encode(`event: ${e.event}\ndata: ${e.data}\n\n`));
          if (++ticks % Math.max(1, Math.floor(KEEP_ALIVE / 3)) === 0) controller.enqueue(enc.encode(`: keep-alive ${now()}\n\n`));
        } catch { clearInterval(timer); }
        busy = false;
      }, 1000);
    },
    cancel() { if (timer) clearInterval(timer); },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "access-control-allow-origin": "*" },
  });
}

// POST /pm/session/ping {session_id}
export async function ping(ctx: Ctx): Promise<Response> {
  const { user, sessionId } = await requireSession(ctx);
  const t = now();
  await ctx.env.DB.prepare("UPDATE pm_sessions SET last_ping = ?, expires_at = ? WHERE session_id = ?")
    .bind(t, t + SESSION_TTL, sessionId).run();
  await pvpCheckTimeout(ctx.env, user.id);
  return json({});
}

// POST /pm/session/state {session_id, state}
export async function state(ctx: Ctx): Promise<Response> {
  const { sessionId, b } = await requireSession(ctx);
  const st = typeof b.state === "string" ? b.state.slice(0, 32) : "DEFAULT";
  await ctx.env.DB.prepare("UPDATE pm_sessions SET state = ? WHERE session_id = ?").bind(st, sessionId).run();
  return json({});
}

// Multiplayer level curve (port default; the original's came from the live servers): reaching level n takes
// 50 * n * (n - 1) XP, so level 2 at 100, 3 at 300, 4 at 600, ...
export function levelForXp(xp: number): { level: number; lower: number; upper: number } {
  let level = 1;
  while (50 * (level + 1) * level <= xp && level < 100) level++;
  return { level, lower: 50 * level * (level - 1), upper: 50 * (level + 1) * level };
}

// POST /pm/session/player-details {session_id, include: [..]} in the original's shape (MPPlayerData.SetFromDict
// and MPUserData.SetFromDict): player_id, username, level, streak, player_avatar_id, xp / xp_lower / xp_upper,
// coins, coupons, permits, decks [{deck_id, owned_morty_ids}], active_deck_id, decks_owned, morty_slots,
// owned_avatars, tags, the owned Mortys and the multiplayer bag (owned_items).
export async function playerDetails(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const extra = await ctx.env.DB.prepare("SELECT mp_xp, mp_streak, mp_shiny_until FROM users WHERE id = ?").bind(user.id).first<{ mp_xp: number; mp_streak: number; mp_shiny_until: number }>();
  const shinyUntil = extra?.mp_shiny_until ?? 0;
  const xp = extra?.mp_xp ?? 0;
  const lv = levelForXp(xp);
  const mortys = await ctx.env.DB.prepare("SELECT id, morty_id, level, xp, data, locked, mp_locked FROM owned_mortys WHERE user_id = ?")
    .bind(user.id).all<OwnedMortyRow>();
  const slots = await playerSlots(ctx.env, user.id);
  const decks = await ctx.env.DB.prepare("SELECT slot, morty_ids, is_active FROM decks WHERE user_id = ? ORDER BY slot")
    .bind(user.id).all<{ slot: number; morty_ids: string; is_active: number }>();
  const deckRows = decks.results ?? [];
  const active = deckRows.find((d) => d.is_active)?.slot ?? 0;
  return json({
    player_id: user.id,
    username: user.username,
    level: lv.level,
    streak: extra?.mp_streak ?? 0,
    player_avatar_id: user.avatar_id,
    xp,
    xp_lower: lv.lower,
    xp_upper: lv.upper,
    coins: user.coins,
    coupons: user.coupons,
    permits: 0,
    currency: { coins: user.coins, coupons: user.coupons },
    decks: deckRows.map((d) => ({ deck_id: d.slot, owned_morty_ids: safeJson(d.morty_ids, []), is_active: !!d.is_active })),
    active_deck_id: active,
    decks_owned: slots.decks_owned,
    morty_slots: slots.morty_slots,
    owned_avatars: (await ownedAvatars(ctx.env, user.id, user.avatar_id)).map((a) => ({ player_avatar_id: a })),
    tags: [],
    owned_items: await ownedItems(ctx.env, user.id),
    challenge_reward: await anyChallengeClaimable(ctx.env, user.id),
    // MPShinyPotionData.SetupFromDict: one entry with the end time while a potion runs, none otherwise.
    play_shiny_potion: shinyUntil > now() ? [{ end_usage_time: new Date(shinyUntil * 1000).toISOString() }] : [],
    // MPOpponentData.SetFromDict reads "owned_morties"; "morties" is kept for older clients.
    owned_morties: (mortys.results ?? []).map(ownedMortyDict),
    morties: (mortys.results ?? []).map(ownedMortyDict),
  });
}

type OwnedMortyRow = { id: string; morty_id: string; level: number; xp: number; data: string; locked: number; mp_locked?: number };

// One owned Morty in the original MPOpponentMortyData.SetFromDict shape (the data blob holds hp, stats, attacks...).
function ownedMortyDict(m: OwnedMortyRow): Record<string, unknown> {
  // is_locked is the player's own lock (Lock on the stats screen), is_trading_locked a Morty listed in a trade offer.
  return { owned_morty_id: m.id, morty_id: m.morty_id, level: m.level, xp: m.xp, ...safeJson(m.data), is_locked: !!m.mp_locked, is_trading_locked: !!m.locked };
}

// The original's HealActiveMortyDeck result: every Morty in the active deck back to full HP (hp_stat), ailments
// cleared and attack PP refilled. The server only knows a Morty's max HP when its data carries hp_stat; without
// it "hp" is dropped so the client falls back to its own full value.
function healedData(dataJson: string): string {
  const d = safeJson(dataJson);
  if (typeof d.hp_stat === "number") d.hp = d.hp_stat; else delete d.hp;
  d.is_poisoned = false;
  d.is_paralysed = false;
  if (Array.isArray(d.owned_attacks)) {
    for (const a of d.owned_attacks) if (a && typeof a === "object" && typeof a.pp_stat === "number") a.pp = a.pp_stat;
  }
  return JSON.stringify(d);
}

// POST /pm/session/heal {session_id} -> PlayerHealActiveMortyDeckResponse {streak, owned_morties}. Heals the active
// deck and, as in the original, resets the win streak (the client stores it as its XP multiplier). Error codes come
// from eHealActiveMortyDeckError (UNKOWN, FAILED).
export async function heal(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const deck = await ctx.env.DB.prepare("SELECT morty_ids FROM decks WHERE user_id = ? AND is_active = 1 ORDER BY slot LIMIT 1")
    .bind(user.id).first<{ morty_ids: string }>();
  if (!deck) return pmError("FAILED");
  const ids = (safeJson(deck.morty_ids, []) as unknown[]).filter((x): x is string => typeof x === "string").slice(0, 5);
  const healed: OwnedMortyRow[] = [];
  if (ids.length) {
    const rows = await ctx.env.DB.prepare(
      `SELECT id, morty_id, level, xp, data, locked, mp_locked FROM owned_mortys WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`
    ).bind(user.id, ...ids).all<OwnedMortyRow>();
    const stmts = [];
    for (const m of rows.results ?? []) {
      m.data = healedData(m.data);
      healed.push(m);
      // Mortys locked in a trade offer stay as listed.
      if (!m.locked) stmts.push(ctx.env.DB.prepare("UPDATE owned_mortys SET data = ? WHERE id = ? AND user_id = ? AND locked = 0").bind(m.data, m.id, user.id));
    }
    if (stmts.length) await ctx.env.DB.batch(stmts);
  }
  await ctx.env.DB.prepare("UPDATE users SET mp_streak = 0 WHERE id = ?").bind(user.id).run();
  return json({ streak: 0, owned_morties: healed.map(ownedMortyDict) });
}

function safeJson(s: string, fallback: unknown = {}): any {
  try { return JSON.parse(s); } catch { return fallback; }
}

// POST /pm/session/join-room {session_id, world_id} -> RoomJoinedResponse. One shared room per world for now; the
// other players present are listed in users. Position sync (the original's UDP room) isn't available on Workers,
// so room_udp_host is empty.
export async function joinRoom(ctx: Ctx): Promise<Response> {
  const { user, sessionId, b } = await requireSession(ctx);
  const worldId = typeof b.world_id === "string" ? b.world_id : String(b.world_id ?? "");
  if (!WORLDS.some((w) => w.world_id === worldId)) return pmError("FAILED");
  await ctx.env.DB.prepare("UPDATE pm_sessions SET world_id = ?, state = 'WORLD', last_ping = ? WHERE session_id = ?")
    .bind(worldId, now(), sessionId).run();
  const others = await ctx.env.DB.prepare(
    `SELECT u.id, u.username, u.avatar_id FROM pm_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.world_id = ? AND s.user_id != ? AND s.last_ping > ? ORDER BY s.last_ping DESC LIMIT 30`
  ).bind(worldId, user.id, now() - ROOM_ACTIVE).all<{ id: string; username: string; avatar_id: string }>();
  return json({
    room_id: `world-${worldId}`,
    room_udp_host: "",
    room_udp_port: 0,
    world_id: worldId,
    users: (others.results ?? []).map((o) => ({ player_id: o.id, username: o.username, player_avatar_id: o.avatar_id })),
    wild_morties: await wildMortys(ctx.env, worldId),
    bots: await roomBots(ctx.env, worldId, user.id),
    pickups: [],
    incentive: {},
  });
}

// POST /pm/session/position {session_id, x, z, direction} - the player's tile in its current room.
export async function position(ctx: Ctx): Promise<Response> {
  const { sessionId, b } = await requireSession(ctx);
  const x = Number(b.x), z = Number(b.z);
  if (!Number.isInteger(x) || !Number.isInteger(z) || Math.abs(x) > 10000 || Math.abs(z) > 10000) return pmError("FAILED");
  const dir = typeof b.direction === "string" ? b.direction.slice(0, 8) : "DOWN";
  const t = now();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE pm_sessions SET pos_x = ?, pos_z = ?, facing = ?, pos_at = ?, last_ping = ? WHERE session_id = ?")
      .bind(x, z, dir, t, t, sessionId),
    ctx.env.DB.prepare("INSERT OR IGNORE INTO pm_world_tiles (world_id, x, z) SELECT world_id, ?, ? FROM pm_sessions WHERE session_id = ? AND world_id IS NOT NULL")
      .bind(x, z, sessionId),
  ]);
  return json({});
}

// POST /pm/session/room-users {session_id} - everyone else present in the caller's room, with positions.
export async function roomUsers(ctx: Ctx): Promise<Response> {
  const { user, sessionId } = await requireSession(ctx);
  const me = await ctx.env.DB.prepare("SELECT world_id FROM pm_sessions WHERE session_id = ?").bind(sessionId).first<{ world_id: string | null }>();
  if (!me?.world_id) return json({ world_id: null, users: [], wild_morties: [], bots: [], raid_bosses: [] });
  const rows = await ctx.env.DB.prepare(
    `SELECT u.id, u.username, u.avatar_id, s.pos_x, s.pos_z, s.facing FROM pm_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.world_id = ? AND s.user_id != ? AND s.last_ping > ? AND s.pos_x IS NOT NULL ORDER BY s.last_ping DESC LIMIT 30`
  ).bind(me.world_id, user.id, now() - ROOM_ACTIVE).all<{ id: string; username: string; avatar_id: string; pos_x: number; pos_z: number; facing: string }>();
  return json({
    world_id: me.world_id,
    users: (rows.results ?? []).map((r) => ({ player_id: r.id, username: r.username, player_avatar_id: r.avatar_id, x: r.pos_x, z: r.pos_z, direction: r.facing })),
    wild_morties: await wildMortys(ctx.env, me.world_id),
    bots: await roomBots(ctx.env, me.world_id, user.id),
    raid_bosses: await raidBossesForWorld(ctx.env, me.world_id),
  });
}

// World emotes (MPWorldEmoteBarUI's buttons; MPEmoteDefs.p2pEmoteIds are the same ids).
const MP_EMOTES = ["battle", "friend", "thumbsUp", "thumbsDo", "peace", "poop"];
// Battle emotes (MPBattleEmoteBarUI: the UI/Multiplayer/MPBattle/emotes prefabs), sent to the opponent with emote/p2p.
const MP_BATTLE_EMOTES = ["laughing", "smug", "mad", "sad", "scared", "trauma", "sleeping", "busy"];

// POST /pm/session/emote/room {session_id, emote}: everyone else in the player's room gets the event emote_room
// {player_id, emote}. Unknown emotes and players outside a room are ignored ({}), like the original's fire-and-forget.
export async function emoteRoom(ctx: Ctx): Promise<Response> {
  const { user, b, sessionId } = await requireSession(ctx);
  const emote = typeof b.emote === "string" ? b.emote : "";
  if (!MP_EMOTES.includes(emote)) return json({});
  const me = await ctx.env.DB.prepare("SELECT world_id FROM pm_sessions WHERE session_id = ?").bind(sessionId).first<{ world_id: string | null }>();
  if (!me?.world_id) return json({});
  const others = (await ctx.env.DB.prepare("SELECT DISTINCT user_id FROM pm_sessions WHERE world_id = ? AND user_id != ? AND last_ping > ?")
    .bind(me.world_id, user.id, now() - ROOM_ACTIVE).all<{ user_id: string }>()).results ?? [];
  for (const o of others) await queueEvent(ctx.env, o.user_id, "emote_room", { player_id: user.id, emote });
  return json({});
}

// POST /pm/session/emote/p2p {session_id, player_id, emote}: one player (a battle opponent) gets emote_p2p.
export async function emoteP2p(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const emote = typeof b.emote === "string" ? b.emote : "";
  const to = typeof b.player_id === "string" ? b.player_id : "";
  if ((!MP_EMOTES.includes(emote) && !MP_BATTLE_EMOTES.includes(emote)) || !to || to === user.id) return json({});
  const there = await ctx.env.DB.prepare("SELECT 1 AS ok FROM pm_sessions WHERE user_id = ? AND last_ping > ?").bind(to, now() - ROOM_ACTIVE).first();
  if (there) await queueEvent(ctx.env, to, "emote_p2p", { player_id: user.id, emote });
  return json({});
}

// ---- Moving Mortys (NetworkMovingMortysAPI; schedule, modes and rewards in src/mpMovingMortys.ts) ----

type MMPass = { user_id: string; event_id: string; mode_id: string; shard_id: string; claimed: number; last_cycle: number; phase_told: string };

// Where the shard's Morty is this cycle: a walkable tile of its dimension, the same for everyone in the shard.
async function mmLocation(env: Env, shard: string, dimension: number, cycle: number): Promise<{ x: number; z: number }> {
  const world = String(dimension);
  const n = (await env.DB.prepare("SELECT COUNT(*) AS n FROM pm_world_tiles WHERE world_id = ?").bind(world).first<{ n: number }>())?.n ?? 0;
  if (!n) return { x: 35, z: 56 };
  const tile = await env.DB.prepare("SELECT x, z FROM pm_world_tiles WHERE world_id = ? ORDER BY x, z LIMIT 1 OFFSET ?")
    .bind(world, mmHash(`${shard}:${cycle}:tile`) % n).first<{ x: number; z: number }>();
  return tile ?? { x: 35, z: 56 };
}

// NetworkMovingMortysAPI.TeleportMessage for a pass.
async function mmTeleportMessage(env: Env, ev: MMEvent, pass: MMPass, t: number): Promise<Record<string, unknown>> {
  const mode = MM_MODES[pass.mode_id] ?? MM_MODES["moving-mortys-easy"];
  const cycle = mmCycle(ev, t);
  const dimension = mmDimension(pass.shard_id, mode, cycle);
  const location = await mmLocation(env, pass.shard_id, dimension, cycle);
  const previous = ev.start + cycle * MM_CYCLE_SECONDS;
  return {
    event_id: ev.event_id, mode_id: pass.mode_id, shard_id: pass.shard_id, dimension, location,
    previous_timestamp: previous, timestamp: Math.min(previous + MM_CYCLE_SECONDS, ev.end), has_claimed_reward: !!pass.claimed,
    next_event_active: mmPhase(ev, t) === "ACTIVE" ? null : new Date(ev.end * 1000).toISOString(),
  };
}

// Run on every event poll: tells a pass holder about each new jump (pre/teleport/post) and the event's grace and end.
async function mmTick(env: Env, userId: string): Promise<void> {
  const t = now();
  const ev = mmEventFor(t);
  const pass = await env.DB.prepare("SELECT * FROM pm_mm_passes WHERE user_id = ? AND event_id = ?").bind(userId, ev.event_id).first<MMPass>();
  if (!pass) return;
  const phase = mmPhase(ev, t);
  if (phase !== pass.phase_told) {
    await env.DB.prepare("UPDATE pm_mm_passes SET phase_told = ? WHERE user_id = ? AND event_id = ?").bind(phase, userId, ev.event_id).run();
    await queueEvent(env, userId, phase === "GRACE" ? "moving_mortys_grace" : "moving_mortys_end", mmEventDict(ev, t));
  }
  const cycle = mmCycle(ev, t);
  if (pass.claimed || cycle <= pass.last_cycle) return;
  await env.DB.prepare("UPDATE pm_mm_passes SET last_cycle = ? WHERE user_id = ? AND event_id = ?").bind(cycle, userId, ev.event_id).run();
  if (pass.last_cycle < 0) return; // the purchase answer already carried this cycle
  const msg = await mmTeleportMessage(env, ev, pass, t);
  for (const e of ["moving_mortys_pre_teleport", "moving_mortys_teleport", "moving_mortys_post_teleport"]) await queueEvent(env, userId, e, msg);
}

// POST /pm/moving-mortys/events/list {player_id} -> {event_data: [MPMovingMortysData], update_data?, next_event_active?}
export async function mmEventsList(ctx: Ctx): Promise<Response> {
  const b = await body(ctx);
  const playerId = typeof b.player_id === "string" ? b.player_id : "";
  const t = now();
  const ev = mmEventFor(t);
  const out: Record<string, unknown> = { event_data: [mmEventDict(ev, t)] };
  if (mmPhase(ev, t) !== "ACTIVE") out.next_event_active = new Date(ev.end * 1000).toISOString();
  if (playerId) {
    const pass = await ctx.env.DB.prepare("SELECT * FROM pm_mm_passes WHERE user_id = ? AND event_id = ?").bind(playerId, ev.event_id).first<MMPass>();
    if (pass) out.update_data = await mmTeleportMessage(ctx.env, ev, pass, t);
  }
  return json(out);
}

// POST /pm/moving-mortys/purchase-pass {player_id, event_id, mode_id, session_id} -> {coins, coupons, shard_id,
// update_data}. eMovingMortysError: EVENT_INACTIVE outside the active phase, INVALID_MODE, PLAYER_ALREADY_IN_EVENT,
// NOT_ENOUGH_CURRENCY.
export async function mmPurchasePass(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const t = now();
  const ev = mmEventById(typeof b.event_id === "string" ? b.event_id : "");
  if (!ev || mmPhase(ev, t) !== "ACTIVE" || t < ev.start) return pmError("EVENT_INACTIVE");
  const mode = MM_MODES[typeof b.mode_id === "string" ? b.mode_id : ""];
  if (!mode) return pmError("INVALID_MODE");
  if (await ctx.env.DB.prepare("SELECT 1 FROM pm_mm_passes WHERE user_id = ? AND event_id = ?").bind(user.id, ev.event_id).first()) return pmError("PLAYER_ALREADY_IN_EVENT");
  const col = mode.currency === "COUPON" ? "coupons" : "coins";
  const paid = await ctx.env.DB.prepare(`UPDATE users SET ${col} = ${col} - ? WHERE id = ? AND ${col} >= ?`).bind(mode.cost_of_entry, user.id, mode.cost_of_entry).run();
  if (!paid.meta.changes) return pmError("NOT_ENOUGH_CURRENCY");
  const pass: MMPass = { user_id: user.id, event_id: ev.event_id, mode_id: mode.mode_id, shard_id: `${ev.event_id}:${mode.mode_id}`, claimed: 0, last_cycle: mmCycle(ev, t), phase_told: "ACTIVE" };
  await ctx.env.DB.prepare("INSERT INTO pm_mm_passes (user_id, event_id, mode_id, shard_id, claimed, last_cycle, phase_told, created_at) VALUES (?, ?, ?, ?, 0, ?, 'ACTIVE', ?)")
    .bind(user.id, ev.event_id, mode.mode_id, pass.shard_id, pass.last_cycle, t).run();
  const money = await ctx.env.DB.prepare("SELECT coins, coupons FROM users WHERE id = ?").bind(user.id).first<{ coins: number; coupons: number }>();
  return json({ coins: money?.coins ?? 0, coupons: money?.coupons ?? 0, shard_id: pass.shard_id, update_data: await mmTeleportMessage(ctx.env, ev, pass, t) });
}

// POST /pm/moving-mortys/battle {player_id, event_id, session_id}: battle the shard's Moving Morty (battle type
// PvMM). The player has to be in its dimension and within a few tiles of it (NOT_IN_CORRECT_DIMENSION otherwise);
// the event can't have ended (EVENT_INACTIVE), and a pass that already won is done (PLAYER_ALREADY_IN_EVENT). It's a
// few levels above the player's best Morty and may be shiny or pulsing (the mode's chances).
export async function mmBattle(ctx: Ctx): Promise<Response> {
  const { user, sessionId, b } = await requireSession(ctx);
  const t = now();
  const ev = mmEventById(typeof b.event_id === "string" ? b.event_id : "");
  if (!ev || t < ev.start || mmPhase(ev, t) === "END") return pmError("EVENT_INACTIVE");
  const pass = await ctx.env.DB.prepare("SELECT * FROM pm_mm_passes WHERE user_id = ? AND event_id = ?").bind(user.id, ev.event_id).first<MMPass>();
  if (!pass) return pmError("NO_SUCH_PLAYER");
  if (pass.claimed) return pmError("PLAYER_ALREADY_IN_EVENT");
  const msg = await mmTeleportMessage(ctx.env, ev, pass, t);
  const sess = await ctx.env.DB.prepare("SELECT world_id, pos_x, pos_z FROM pm_sessions WHERE session_id = ?").bind(sessionId)
    .first<{ world_id: string | null; pos_x: number | null; pos_z: number | null }>();
  const loc = msg.location as { x: number; z: number };
  if (!sess || sess.world_id !== String(msg.dimension)) return pmError("NOT_IN_CORRECT_DIMENSION");
  if (sess.pos_x != null && sess.pos_z != null && Math.abs(sess.pos_x - loc.x) + Math.abs(sess.pos_z - loc.z) > 4) return pmError("NOT_IN_CORRECT_DIMENSION");
  const mine = await playerBattleMortys(ctx.env, user.id);
  if (!mine.some((m) => m.hp > 0)) return pmError("UNKNOWN");
  const mode = MM_MODES[pass.mode_id] ?? MM_MODES["moving-mortys-easy"];
  const lv = Math.max(...mine.map((m) => m.level));
  const enemy = battleMorty("mm-" + randomId(8), ev.reward_morty_id, Math.min(100, lv + 3), 0, {}, false);
  const r = Math.random();
  enemy.variant = r < mode.pulsing_reward_chance ? 2 : r < mode.pulsing_reward_chance + mode.shiny_reward_chance ? 1 : 0;
  const st: BState = { player: mine, pActive: Math.max(0, mine.findIndex((m) => m.hp > 0)), enemy: [enemy], eActive: 0, turn: 0, wildId: null, over: false, mm: { event_id: ev.event_id } };
  const id = randomId(16);
  await ctx.env.DB.prepare("INSERT INTO pm_battles (id, user_id, type, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, user.id, "PvMM", JSON.stringify(st), now(), now()).run();
  await queueEvent(ctx.env, user.id, "battle_start", {
    battle_id: id, battle_type: "PvMM",
    player: { player_id: user.id, owned_morties: mine.map(bMortyDict), active_owned_morty: mine[st.pActive].id, move_log: {} },
    opponent: { wild_morty_id: enemy.id, morty_id: ev.reward_morty_id, owned_morties: [bMortyDict(enemy)], active_owned_morty: enemy.id },
    meta: { event_id: ev.event_id },
  });
  return json({});
}

// POST /pm/session/player-flag {session_id, player_id, opponent_type}: the report button (NetworkSessionAPI.
// ReportProfanity). Port: the report is filed as a GitHub issue on GITHUB_REPORTS_REPO (labels "player-report") when
// the GITHUB_REPORTS_TOKEN secret is set; it's always kept in pm_player_reports. One report per player a day; the
// answer is always {} (fire-and-forget, as the original).
export async function playerFlag(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const target = typeof b.player_id === "string" ? b.player_id.slice(0, 64) : "";
  const type = typeof b.opponent_type === "string" || typeof b.opponent_type === "number" ? String(b.opponent_type).slice(0, 16) : "USER";
  if (!target || target === user.id) return json({});
  const reported = await ctx.env.DB.prepare("SELECT id, username FROM users WHERE id = ?").bind(target).first<{ id: string; username: string }>();
  if (!reported) return json({});
  const day = Math.floor(now() / 86400);
  const ins = await ctx.env.DB.prepare(`INSERT INTO pm_player_reports (reporter_id, reported_id, reported_name, opponent_type, day, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (reporter_id, reported_id, day) DO NOTHING`)
    .bind(user.id, reported.id, reported.username, type, day, now()).run();
  if (!ins.meta?.changes) return json({});
  const token = ctx.env.GITHUB_REPORTS_TOKEN;
  const repo = ctx.env.GITHUB_REPORTS_REPO;
  if (!token || !repo) return json({});
  const code = (v: string) => "`" + v.replace(/`/g, "'") + "`";
  const body = [
    "A player was reported from the game (user box / battle report button).",
    "",
    `- Reported player: ${code(reported.username)} (id ${code(reported.id)})`,
    `- Opponent type: ${code(type)}`,
    `- Reported by: ${code(user.username)} (id ${code(user.id)})`,
    `- Time: ${new Date(now() * 1000).toISOString()}`,
  ].join("\n");
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/issues`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "pocket-mortys-re-online",
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: `Player report: ${reported.username}`, body, labels: ["player-report"] }),
    });
    if (res.ok) {
      const issue = (await res.json()) as { html_url?: string };
      if (issue.html_url) await ctx.env.DB.prepare("UPDATE pm_player_reports SET issue_url = ? WHERE reporter_id = ? AND reported_id = ? AND day = ?")
        .bind(issue.html_url, user.id, reported.id, day).run();
    }
  } catch { /* kept in pm_player_reports */ }
  return json({});
}

// Bot trainers per world room (port design; the original's bots and their walking paths came from its servers).
// Up to BOT_MAX on walked tiles away from players and other nodes, with a name, an avatar, a level near the player
// who was there when it appeared, and a team of 1-3 Mortys (species fixed; levels set at the battle's start).
// Beaten bots leave; idle ones move on after BOT_TTL.
const BOT_MAX = 2;
const BOT_TTL = 20 * 60;
const BOT_NAMES = ["Glip Glop", "Squanchy Jr.", "Krombopulos Kevin", "Gearhead Gary", "Morty Wrangler", "Portal Pete", "Plumbus Paula",
  "Schwifty Sam", "Gazorpazorp Gail", "Bird Brian", "Cromulon Carl", "Meeseeks Mo", "Blips Betty", "Flurbo Frank", "Unity Una", "Tammy T."];
const BOT_AVATARS = ["AvatarRickDefault", "AvatarRickBeard", "AvatarRickFlatTop", "AvatarRickFourEyes", "AvatarRickMustache", "AvatarRickBald",
  "AvatarRickSwimmer", "AvatarRickAlien", "AvatarRickAqua", "AvatarRickBubblegum", "AvatarRickNovelist", "AvatarRickDude",
  "AvatarRickConstruction", "AvatarRickCowboy", "AvatarRickCyclops", "AvatarRickSmooth", "AvatarRickDandy", "AvatarRickEvil"];

type BotRow = { id: string; username: string; avatar_id: string; level: number; team: string; x: number; z: number; state: string };

function botDict(b: BotRow): Record<string, unknown> {
  return { player_id: b.id, username: b.username, player_avatar_id: b.avatar_id, level: b.level, type: "BOT",
    state: b.state === "BATTLE" ? "BATTLE" : "WORLD", placement: { coord: [b.x, b.z], direction: "DOWN" }, x: b.x, z: b.z };
}

export async function roomBots(env: Env, worldId: string, userId: string): Promise<Record<string, unknown>[]> {
  const t = now();
  await env.DB.prepare("DELETE FROM pm_bots WHERE world_id = ? AND ((state = 'IDLE' AND created_at < ?) OR (state = 'BATTLE' AND state_at < ?))")
    .bind(worldId, t - BOT_TTL, t - WILD_BATTLE_TTL).run();
  const cur = (await env.DB.prepare("SELECT id, username, avatar_id, level, team, x, z, state FROM pm_bots WHERE world_id = ?").bind(worldId).all<BotRow>()).results ?? [];
  if (cur.length < BOT_MAX) {
    const tiles = (await env.DB.prepare("SELECT x, z FROM pm_world_tiles WHERE world_id = ? ORDER BY RANDOM() LIMIT 200").bind(worldId).all<{ x: number; z: number }>()).results ?? [];
    if (tiles.length >= WILD_MIN_TILES) {
      const players = (await env.DB.prepare("SELECT pos_x, pos_z FROM pm_sessions WHERE world_id = ? AND last_ping > ? AND pos_x IS NOT NULL")
        .bind(worldId, t - ROOM_ACTIVE).all<{ pos_x: number; pos_z: number }>()).results ?? [];
      const wild = (await env.DB.prepare("SELECT x, z FROM pm_wild_mortys WHERE world_id = ?").bind(worldId).all<{ x: number; z: number }>()).results ?? [];
      const taken = [...cur.map((b) => [b.x, b.z]), ...wild.map((w) => [w.x, w.z])];
      const pool = [...(MP_MORTYS_BY_DIVISION[1] ?? []), ...(MP_MORTYS_BY_DIVISION[2] ?? []), ...(MP_MORTYS_BY_DIVISION[3] ?? [])].filter((id) => MP_MORTYS[id]);
      const lv = await playerLevel(env, userId);
      const added: BotRow[] = [];
      const ins = [];
      for (const tile of tiles) {
        if (cur.length + added.length >= BOT_MAX || !pool.length) break;
        const near = (pts: number[][], d: number) => pts.some(([px, pz]) => Math.abs(px - tile.x) + Math.abs(pz - tile.z) < d);
        if (near(taken, 3) || near(players.map((p) => [p.pos_x, p.pos_z]), 4)) continue;
        const team = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => pool[Math.floor(Math.random() * pool.length)]);
        const b: BotRow = { id: "bot-" + randomId(12), username: BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)],
          avatar_id: BOT_AVATARS[Math.floor(Math.random() * BOT_AVATARS.length)], level: Math.max(1, lv - 1 + Math.floor(Math.random() * 3)),
          team: JSON.stringify(team), x: tile.x, z: tile.z, state: "IDLE" };
        taken.push([tile.x, tile.z]);
        added.push(b);
        ins.push(env.DB.prepare("INSERT INTO pm_bots (id, world_id, username, avatar_id, level, team, x, z, state, created_at, state_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'IDLE', ?, ?)")
          .bind(b.id, worldId, b.username, b.avatar_id, b.level, b.team, b.x, b.z, t, t));
      }
      if (ins.length) await env.DB.batch(ins);
      cur.push(...added);
    }
  }
  return cur.map(botDict);
}

// Wild Mortys per world room (port design; the original's spawn rules lived on its servers). Up to WILD_MAX at a time
// on tiles players have walked on, at least 3 tiles from anyone present; idle ones move on after WILD_TTL seconds and
// a battle that was left hanging frees its Morty after WILD_BATTLE_TTL. Species come from divisions 1-2.
const WILD_MAX = 6;
const WILD_MIN_TILES = 25;
const WILD_TTL = 15 * 60;
const WILD_BATTLE_TTL = 10 * 60;

type WildRow = { id: string; morty_id: string; variant: number; x: number; z: number; state: string };

function wildDict(w: WildRow): Record<string, unknown> {
  // MPOpponentData keys: player_id is the node's net id, morty_id the species, placement.coord its tile.
  return { player_id: w.id, wild_morty_id: w.id, morty_id: w.morty_id, variant: w.variant, type: "WILD_MORTY",
    state: w.state === "BATTLE" ? "BATTLE" : "WORLD", placement: { coord: [w.x, w.z], direction: "DOWN" }, x: w.x, z: w.z };
}

export async function wildMortys(env: Env, worldId: string): Promise<Record<string, unknown>[]> {
  const t = now();
  await env.DB.prepare("DELETE FROM pm_wild_mortys WHERE world_id = ? AND ((state = 'IDLE' AND created_at < ?) OR (state = 'BATTLE' AND state_at < ?))")
    .bind(worldId, t - WILD_TTL, t - WILD_BATTLE_TTL).run();
  const cur = (await env.DB.prepare("SELECT id, morty_id, variant, x, z, state FROM pm_wild_mortys WHERE world_id = ?").bind(worldId).all<WildRow>()).results ?? [];
  if (cur.length < WILD_MAX) {
    const tiles = (await env.DB.prepare("SELECT x, z FROM pm_world_tiles WHERE world_id = ? ORDER BY RANDOM() LIMIT 200").bind(worldId).all<{ x: number; z: number }>()).results ?? [];
    if (tiles.length >= WILD_MIN_TILES) {
      const players = (await env.DB.prepare("SELECT pos_x, pos_z FROM pm_sessions WHERE world_id = ? AND last_ping > ? AND pos_x IS NOT NULL")
        .bind(worldId, t - ROOM_ACTIVE).all<{ pos_x: number; pos_z: number }>()).results ?? [];
      const fallback = [...(MP_MORTYS_BY_DIVISION[1] ?? []), ...(MP_MORTYS_BY_DIVISION[2] ?? [])].filter((id) => MP_MORTYS[id]);
      // Each dimension spawns its own Mortys (mpDimensions); the common/rare pool is only for an unknown world.
      const pick = () => { const id = pickWildMorty(worldId); return id && MP_MORTYS[id] ? id : fallback[Math.floor(Math.random() * fallback.length)]; };
      const pool = fallback;
      const taken = cur.map((w) => [w.x, w.z]);
      const ins = [];
      const added: WildRow[] = [];
      for (const tile of tiles) {
        if (cur.length + ins.length >= WILD_MAX || !pool.length) break;
        const near = (pts: number[][], d: number) => pts.some(([px, pz]) => Math.abs(px - tile.x) + Math.abs(pz - tile.z) < d);
        if (near(taken, 3) || near(players.map((p) => [p.pos_x, p.pos_z]), 3)) continue;
        const w: WildRow = { id: "wild-" + randomId(12), morty_id: pick(), variant: Math.random() < 1 / 100 ? 1 : 0, x: tile.x, z: tile.z, state: "IDLE" };
        taken.push([tile.x, tile.z]);
        added.push(w);
        ins.push(env.DB.prepare("INSERT INTO pm_wild_mortys (id, world_id, morty_id, variant, x, z, state, created_at, state_at) VALUES (?, ?, ?, ?, ?, ?, 'IDLE', ?, ?)")
          .bind(w.id, worldId, w.morty_id, w.variant, w.x, w.z, t, t));
      }
      if (ins.length) await env.DB.batch(ins);
      cur.push(...added);
    }
  }
  return cur.map(wildDict);
}

// POST /pm/session/token {session_id} -> {ok, token, user}: a normal API token for the session's account, so the
// RE Online screens (Arena, trading, raids) opened from the multiplayer world act as the same player.
export async function sessionToken(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const token = await createSession(ctx.env, user.id, "windows");
  return json({ ok: true, token, user: { id: user.id, username: user.username, avatar_id: user.avatar_id, coins: user.coins, coupons: user.coupons } });
}

// The multiplayer shop, from mpdata ItemInfo: the items with store_level >= 0, the player level that unlocks each,
// and its price (cost in coins, mp_premium_cost in coupons; negative = not sold for that currency, charged as 0).
// v2.41.0 ships every price as 0; these are the v2.40.2 APK's.
const MP_SHOP: Record<string, { storeLevel: number; cost: number; premiumCost: number }> = {
  ItemShinyPotion: { storeLevel: 0, cost: 0, premiumCost: 5 },
  ItemMortyChip: { storeLevel: 0, cost: 500, premiumCost: 0 },
  ItemSerum: { storeLevel: 0, cost: 250, premiumCost: 0 },
  ItemGreatSerum: { storeLevel: 4, cost: 500, premiumCost: 0 },
  ItemSensationalSerum: { storeLevel: 10, cost: 1000, premiumCost: 0 },
  ItemPoisonCure: { storeLevel: 0, cost: 500, premiumCost: 0 },
  ItemParalysisCure: { storeLevel: 0, cost: 500, premiumCost: 0 },
  ItemPlutonicRock: { storeLevel: 0, cost: 200, premiumCost: 0 },
  ItemPurePlutonicRock: { storeLevel: 7, cost: 800, premiumCost: 0 },
};
const MP_ITEM_LIMIT = 10; // MPItemDefs.kMaxIndividualItemCountInBag (the client refuses an 11th too)

// What an item is worth when it doesn't fit in the bag: its mpdata ItemInfo cost (v2.40.2). Gameplay footage shows
// "Your bag has no space for another Serum. You received 250 Flurbos instead." (Great Serum 500, Sensational Serum
// 1000, Mega Seeds 800, parts 200): the overflow is paid out at full cost, as the reward's COIN substitute.
const MP_ITEM_VALUE: Record<string, number> = {"ItemMortyChip": 500, "ItemSerum": 250, "ItemGreatSerum": 500, "ItemSensationalSerum": 1000, "ItemPureSerum": 1500, "ItemEasterEgg": 300, "ItemPumpkin": 300, "ItemHalzinger": 650, "ItemPureHalzinger": 1800, "ItemPoisonCure": 500, "ItemParalysisCure": 500, "ItemFullRecover": 2000, "ItemPlutonicRock": 200, "ItemPurePlutonicRock": 800, "ItemMrMeeseek": 800, "ItemMegaSeedAttack": 800, "ItemMegaSeedDefence": 800, "ItemMegaSeedSpeed": 800, "ItemMegaSeedLevelUp": 800, "ItemSpicyBBQPizza": 1900, "ItemBreakfastMedley": 1900, "ItemToxicBundle": 800, "ItemBattery": 200, "ItemSuperchargedBattery": 200, "ItemFleeb": 200, "ItemPureFleeb": 500, "ItemBacteriaCell": 200, "ItemMutantBacteriaCell": 500, "ItemCircuitBoard": 200, "ItemDarkEnergyBall": 200, "ItemTinCan": 200, "ItemCable": 200, "ItemTurbulentJuiceTube": 200, "ItemBBQSauce": 200, "ItemJalapeno": 200, "ItemPizzaSlice": 200, "ItemChickenBiscuit": 200, "ItemIcedCoffee": 200, "ItemBreakfastBurger": 200, "ItemBenzene": 200, "ItemAcetaldehyde": 200, "ItemFormaldehyde": 200, "ItemBigTube": 200, "ItemTrafficCone": 200, "ItemRocketFuel": 200, "ItemVapeIncineratingRocket": 800};

// Adds up to `amount` of an item (capped at the bag limit) and pays the rest out in coins. Returns the ITEM reward
// dict; when something didn't fit it carries substitute {type COIN, amount_received}, which MPRewardData turns into
// MP_REWARD_TYPE_ITEM_MAX_COINS.
async function grantItem(env: Env, userId: string, itemId: string, amount: number): Promise<Record<string, unknown>> {
  const have = (await env.DB.prepare("SELECT quantity FROM pm_items WHERE user_id = ? AND item_id = ?").bind(userId, itemId).first<{ quantity: number }>())?.quantity ?? 0;
  const got = Math.max(0, Math.min(amount, MP_ITEM_LIMIT - have));
  if (got > 0) await env.DB.prepare(`INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, ?, ?)
    ON CONFLICT (user_id, item_id) DO UPDATE SET quantity = quantity + ?`).bind(userId, itemId, got, got).run();
  const reward: Record<string, unknown> = { type: "ITEM", id: itemId, item_id: itemId, amount, amount_received: got, quantity: have + got };
  const coins = (amount - got) * (MP_ITEM_VALUE[itemId] ?? 0);
  if (coins > 0) {
    await env.DB.prepare("UPDATE users SET coins = coins + ? WHERE id = ?").bind(coins, userId).run();
    reward.substitute = { type: "COIN", amount: coins, amount_received: coins };
  }
  return reward;
}

async function ownedItems(env: Env, userId: string): Promise<{ item_id: string; quantity: number }[]> {
  const rows = await env.DB.prepare("SELECT item_id, quantity FROM pm_items WHERE user_id = ? AND quantity > 0 ORDER BY item_id")
    .bind(userId).all<{ item_id: string; quantity: number }>();
  return rows.results ?? [];
}

// POST /pm/session/owned_morties/learn_attacks {session_id, owned_morties: [{owned_morty_id, attack_ids}],
// morty_labs} -> PlayerEditAttacksResponse {coupons, owned_morties}. Sets each Morty's attacks (by slot, 1-4 different
// ones it has reached the level for); attacks it already knew keep their PP, new ones start full. Saving in the Morty
// Lab (morty_labs) costs one Club Rick Credit (coupon), as the v2.41.0 text MP_MORTY_LAB_SAVE_CHANGES says; without
// one it's refused. Errors from eEditAttacksError: OWNED_MORTIES_INVALID, MORTY_LABS_INVALID.
const MORTY_LAB_COST = 1; // one Club Rick Credit per save (MP_MORTY_LAB_SAVE_CHANGES / _BUY)

export async function learnAttacks(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const list: any[] = Array.isArray(b.owned_morties) ? b.owned_morties : [];
  if (!list.length || list.length > 6) return pmError("OWNED_MORTIES_INVALID");
  const out: Record<string, unknown>[] = [];
  const stmts: ReturnType<Env["DB"]["prepare"]>[] = [];
  const labs = !!b.morty_labs;
  if (labs && user.coupons < MORTY_LAB_COST) return pmError("MORTY_LABS_INVALID");
  for (const e of list) {
    const id = e && typeof e.owned_morty_id === "string" ? e.owned_morty_id : "";
    const ids: unknown[] = e && Array.isArray(e.attack_ids) ? e.attack_ids : [];
    const m = await ctx.env.DB.prepare("SELECT id, morty_id, level, xp, data, locked, mp_locked FROM owned_mortys WHERE id = ? AND user_id = ?")
      .bind(id, user.id).first<OwnedMortyRow>();
    if (!m) return pmError("OWNED_MORTIES_INVALID");
    const learnable = new Set((MP_MORTYS[m.morty_id]?.[6] ?? []).filter(([, l]) => l <= m.level).map(([a]) => a));
    if (!ids.length || ids.length > 4 || ids.some((a) => typeof a !== "string" || !learnable.has(a)) || new Set(ids).size !== ids.length)
      return pmError(b.morty_labs ? "MORTY_LABS_INVALID" : "OWNED_MORTIES_INVALID");
    const d = safeJson(m.data);
    const old = new Map<string, any>((Array.isArray(d.owned_attacks) ? d.owned_attacks : []).filter((a: any) => a && a.attack_id).map((a: any) => [a.attack_id, a]));
    d.owned_attacks = (ids as string[]).map((a, i) => {
      const ps = MP_ATTACKS[a]?.[1] ?? 10;
      const prev = old.get(a);
      return { attack_id: a, pp: prev && typeof prev.pp === "number" ? Math.min(prev.pp, ps) : ps, pp_stat: ps, position: i };
    });
    m.data = JSON.stringify(d);
    stmts.push(ctx.env.DB.prepare("UPDATE owned_mortys SET data = ? WHERE id = ? AND user_id = ?").bind(m.data, m.id, user.id));
    out.push(ownedMortyDict(m));
  }
  if (labs) {
    // The payment re-checks the balance, so two saves at once can't overspend.
    const [paid] = await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE users SET coupons = coupons - ? WHERE id = ? AND coupons >= ?").bind(MORTY_LAB_COST, user.id, MORTY_LAB_COST),
    ]);
    if (!paid.meta.changes) return pmError("MORTY_LABS_INVALID");
    await challengeProgress(ctx.env, user.id, "SpendPremium", MORTY_LAB_COST);
  }
  await ctx.env.DB.batch(stmts);
  const c = await ctx.env.DB.prepare("SELECT coupons FROM users WHERE id = ?").bind(user.id).first<{ coupons: number }>();
  return json({ coupons: c?.coupons ?? 0, owned_morties: out });
}

// POST /pm/session/buy-item {session_id, item_id} -> BuyItemResponse {coins, coupons, result: {item_id, quantity}}.
// Errors from eBuyItemError: ITEM_ID_INVALID, PLAYER_LEVEL, INSUFFICIENT_COINS, INSUFFICIENT_COUPONS, ITEM_LIMIT.
export async function buyItem(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const itemId = typeof b.item_id === "string" ? b.item_id : "";
  const shop = Object.prototype.hasOwnProperty.call(MP_SHOP, itemId) ? MP_SHOP[itemId] : undefined;
  if (!shop) return pmError("ITEM_ID_INVALID");
  const extra = await ctx.env.DB.prepare("SELECT mp_xp FROM users WHERE id = ?").bind(user.id).first<{ mp_xp: number }>();
  if (levelForXp(extra?.mp_xp ?? 0).level < shop.storeLevel) return pmError("PLAYER_LEVEL");
  if (user.coins < shop.cost) return pmError("INSUFFICIENT_COINS");
  if (user.coupons < shop.premiumCost) return pmError("INSUFFICIENT_COUPONS");
  const have = await ctx.env.DB.prepare("SELECT quantity FROM pm_items WHERE user_id = ? AND item_id = ?")
    .bind(user.id, itemId).first<{ quantity: number }>();
  const quantity = (have?.quantity ?? 0) + 1;
  if (quantity > MP_ITEM_LIMIT) return pmError("ITEM_LIMIT");
  // The balance checks are repeated in the UPDATE so two buys at once can't overspend.
  const [paid] = await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE users SET coins = coins - ?, coupons = coupons - ? WHERE id = ? AND coins >= ? AND coupons >= ?")
      .bind(shop.cost, shop.premiumCost, user.id, shop.cost, shop.premiumCost),
  ]);
  if (!paid.meta.changes) return pmError("INSUFFICIENT_COINS");
  await challengeProgress(ctx.env, user.id, "PurchaseItemNumber");
  await challengeProgress(ctx.env, user.id, "SpendGrind", shop.cost);
  await challengeProgress(ctx.env, user.id, "SpendPremium", shop.premiumCost);
  await ctx.env.DB.prepare(
    `INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, ?, 1)
     ON CONFLICT (user_id, item_id) DO UPDATE SET quantity = quantity + 1`
  ).bind(user.id, itemId).run();
  const after = await ctx.env.DB.prepare("SELECT coins, coupons FROM users WHERE id = ?").bind(user.id).first<{ coins: number; coupons: number }>();
  const row = await ctx.env.DB.prepare("SELECT quantity FROM pm_items WHERE user_id = ? AND item_id = ?").bind(user.id, itemId).first<{ quantity: number }>();
  return json({ coins: after?.coins ?? 0, coupons: after?.coupons ?? 0, result: { item_id: itemId, quantity: row?.quantity ?? quantity } });
}

// The multiplayer crafting table, from the v2.41.0 mpdata RecipeInfo: each recipe's ingredients (one of each slot)
// and the item it makes.
const MP_RECIPES: Record<string, { items: string[]; result: string }> = {
  RecipeMortyChip: { items: ["ItemSuperchargedBattery", "ItemCircuitBoard", "ItemTinCan"], result: "ItemMortyChip" },
  RecipeSerum: { items: ["ItemBattery", "ItemFleeb"], result: "ItemSerum" },
  RecipeGreatSerum: { items: ["ItemBattery", "ItemPureFleeb"], result: "ItemGreatSerum" },
  RecipeSensationalSerum: { items: ["ItemSuperchargedBattery", "ItemSerum"], result: "ItemSensationalSerum" },
  RecipePureSerum: { items: ["ItemSuperchargedBattery", "ItemGreatSerum"], result: "ItemPureSerum" },
  RecipeHalzinger: { items: ["ItemBattery", "ItemFleeb", "ItemBacteriaCell"], result: "ItemHalzinger" },
  RecipePureHalzinger: { items: ["ItemBattery", "ItemPureFleeb", "ItemMutantBacteriaCell"], result: "ItemPureHalzinger" },
  RecipePoisonCure: { items: ["ItemTinCan", "ItemBacteriaCell", "ItemDarkEnergyBall"], result: "ItemPoisonCure" },
  RecipeParalysisCure: { items: ["ItemTinCan", "ItemTurbulentJuiceTube", "ItemDarkEnergyBall"], result: "ItemParalysisCure" },
  RecipeFullRecover: { items: ["ItemPureFleeb", "ItemMutantBacteriaCell", "ItemSuperchargedBattery"], result: "ItemFullRecover" },
  RecipePlutonicRock: { items: ["ItemBattery", "ItemBacteriaCell"], result: "ItemPlutonicRock" },
  RecipePurePlutonicRock: { items: ["ItemBattery", "ItemMutantBacteriaCell"], result: "ItemPurePlutonicRock" },
  RecipeMegaSeedLevelUp: { items: ["ItemMegaSeedAttack", "ItemMegaSeedDefence", "ItemMegaSeedSpeed"], result: "ItemMegaSeedLevelUp" },
  RecipeBattery: { items: ["ItemTinCan", "ItemCable", "ItemFleeb"], result: "ItemBattery" },
  RecipeSuperchargedBattery: { items: ["ItemBattery", "ItemTurbulentJuiceTube"], result: "ItemSuperchargedBattery" },
  RecipePureSqueezedFleeb: { items: ["ItemFleeb", "ItemTurbulentJuiceTube"], result: "ItemPureFleeb" },
  RecipeMutantBacteriaCell: { items: ["ItemBacteriaCell", "ItemTurbulentJuiceTube"], result: "ItemMutantBacteriaCell" },
  RecipeDarkEnergyBall: { items: ["ItemFleeb", "ItemBacteriaCell"], result: "ItemDarkEnergyBall" },
  RecipeBreakfastMedley: { items: ["ItemChickenBiscuit", "ItemIcedCoffee", "ItemBreakfastBurger"], result: "ItemBreakfastMedley" },
  RecipeSpicyBBQPizza: { items: ["ItemPizzaSlice", "ItemBBQSauce", "ItemJalapeno"], result: "ItemSpicyBBQPizza" },
  RecipeToxicBundle: { items: ["ItemBenzene", "ItemAcetaldehyde", "ItemFormaldehyde"], result: "ItemToxicBundle" },
  RecipeVapeIncineratingRocket: { items: ["ItemBigTube", "ItemTrafficCone", "ItemRocketFuel"], result: "ItemVapeIncineratingRocket" },
};

// POST /pm/session/recipe/use {session_id, recipe_id} -> PlayerCraftRecipeResponse {owned_items: [each ingredient's
// new count], result: the reward {type ITEM, item_id, amount, amount_received, quantity}}. Errors from eCraftRecipeError: RECIPE_ID_INVALID, RECIPE_ITEM_NOT_OWNED,
// RECIPE_ITEM_RESULT_LIMIT (the made item is already at the bag limit).
export async function useRecipe(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const recipeId = typeof b.recipe_id === "string" ? b.recipe_id : "";
  const recipe = Object.prototype.hasOwnProperty.call(MP_RECIPES, recipeId) ? MP_RECIPES[recipeId] : undefined;
  if (!recipe) return pmError("RECIPE_ID_INVALID");
  const need = new Map<string, number>();
  for (const it of recipe.items) need.set(it, (need.get(it) ?? 0) + 1);
  const ids = [...new Set([...need.keys(), recipe.result])];
  const rows = (await ctx.env.DB.prepare(`SELECT item_id, quantity FROM pm_items WHERE user_id = ? AND item_id IN (${ids.map(() => "?").join(",")})`)
    .bind(user.id, ...ids).all<{ item_id: string; quantity: number }>()).results ?? [];
  const have = new Map(rows.map((r) => [r.item_id, r.quantity]));
  for (const [it, n] of need) if ((have.get(it) ?? 0) < n) return pmError("RECIPE_ITEM_NOT_OWNED");
  if ((have.get(recipe.result) ?? 0) >= MP_ITEM_LIMIT) return pmError("RECIPE_ITEM_RESULT_LIMIT");
  // Each take re-checks the count, so two crafts at once can't use the same items twice.
  const takes = await ctx.env.DB.batch([...need].map(([it, n]) =>
    ctx.env.DB.prepare("UPDATE pm_items SET quantity = quantity - ? WHERE user_id = ? AND item_id = ? AND quantity >= ?").bind(n, user.id, it, n)));
  if (takes.some((t) => !t.meta.changes)) {
    // Give back what was taken before the shortfall.
    await ctx.env.DB.batch([...need].filter((_, i) => takes[i].meta.changes).map(([it, n]) =>
      ctx.env.DB.prepare("UPDATE pm_items SET quantity = quantity + ? WHERE user_id = ? AND item_id = ?").bind(n, user.id, it)));
    return pmError("RECIPE_ITEM_NOT_OWNED");
  }
  await ctx.env.DB.prepare(
    `INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, ?, 1)
     ON CONFLICT (user_id, item_id) DO UPDATE SET quantity = quantity + 1`
  ).bind(user.id, recipe.result).run();
  await challengeProgress(ctx.env, user.id, "Craft");
  const after = (await ctx.env.DB.prepare(`SELECT item_id, quantity FROM pm_items WHERE user_id = ? AND item_id IN (${ids.map(() => "?").join(",")})`)
    .bind(user.id, ...ids).all<{ item_id: string; quantity: number }>()).results ?? [];
  const count = new Map(after.map((r) => [r.item_id, r.quantity]));
  return json({
    owned_items: [...need.keys()].filter((it) => it !== recipe.result).map((it) => ({ item_id: it, quantity: count.get(it) ?? 0 })),
    result: { type: "ITEM", item_id: recipe.result, amount: 1, amount_received: 1, quantity: count.get(recipe.result) ?? 1 },
  });
}

// Items usable on an owned Morty outside battle (mpdata ItemInfo use_world + use_self). effect_type and effect_stat
// come from mpdata; the amounts from the v2.41.0 spdata ItemInfo, as the campaign uses them (RestoreHP: HP,
// 0 = full; Revive and RestorePP: percent of the maximum).
const MP_USE_ITEMS: Record<string, { effect: string; stat?: string; value: number }> = {
  ItemSerum: { effect: "RestoreHP", value: 20 },
  ItemGreatSerum: { effect: "RestoreHP", value: 50 },
  ItemSensationalSerum: { effect: "RestoreHP", value: 200 },
  ItemPureSerum: { effect: "RestoreHP", value: 0 },
  ItemHalzinger: { effect: "Revive", value: 50 },
  ItemPureHalzinger: { effect: "Revive", value: 100 },
  ItemPoisonCure: { effect: "Cure", stat: "Poison", value: 0 },
  ItemParalysisCure: { effect: "Cure", stat: "Paralysis", value: 0 },
  ItemFullRecover: { effect: "Cure", stat: "All", value: 0 },
  ItemPlutonicRock: { effect: "RestorePP", value: 50 },
  ItemPurePlutonicRock: { effect: "RestorePP", value: 100 },
};

// Battle items used on the foe (mpdata ItemInfo use_battle without use_self): the Morty Chip's capture value is the
// campaign's effect value (12). The Toxic Bundle (FDAItem) isn't usable yet.
const MP_BATTLE_FOE_ITEMS: Record<string, { effect: string; value: number }> = {
  ItemMortyChip: { effect: "Capture", value: 12 },
  ItemMrMeeseek: { effect: "DamageHP", value: -1 },
};

// Applies one item to a Morty's data blob; returns false when it would do nothing (the campaign's
// ItemDefs.CanApplyItemToMorty rules: no healing a fainted or full Morty, no reviving a live one, ...).
// The server can only judge HP when the data carries hp and hp_stat, and PP when attacks carry pp and pp_stat.
function applyItem(d: any, item: { effect: string; stat?: string; value: number }): boolean {
  const hp = typeof d.hp === "number" ? d.hp : undefined;
  const max = typeof d.hp_stat === "number" ? d.hp_stat : undefined;
  if (hp === undefined || max === undefined) return false;
  const attacks: any[] = Array.isArray(d.owned_attacks) ? d.owned_attacks.filter((a: any) => a && typeof a.pp === "number" && typeof a.pp_stat === "number") : [];
  switch (item.effect) {
    case "RestoreHP":
      if (hp < 1 || hp >= max) return false;
      d.hp = Math.min(max, hp + (item.value < 1 ? max : item.value));
      return true;
    case "Revive":
      if (hp >= 1) return false;
      d.hp = Math.max(1, Math.floor(item.value * (max / 100)));
      return true;
    case "Cure":
      if (hp < 1) return false;
      if (item.stat === "All") {
        if (hp >= max && !d.is_poisoned && !d.is_paralysed) return false;
        d.hp = max; d.is_poisoned = false; d.is_paralysed = false;
        return true;
      }
      if (item.stat === "Poison") { if (!d.is_poisoned) return false; d.is_poisoned = false; return true; }
      if (item.stat === "Paralysis") { if (!d.is_paralysed) return false; d.is_paralysed = false; return true; }
      return false;
    case "RestorePP":
      if (hp < 1 || !attacks.some((a) => a.pp < a.pp_stat)) return false;
      for (const a of attacks) a.pp = Math.max(0, Math.min(a.pp_stat, a.pp + Math.floor(a.pp_stat * (item.value / 100))));
      return true;
  }
  return false;
}

// POST /pm/session/use-item {session_id, owned_morty_id, item_id} -> PlayerUseItemResponse {owned_morty_id,
// item_id, is_success, effect_value, owned_morties: [the Morty], owned_items: [the item's new count],
// attacks_to_learn: []}. eUseItemError FAILED when the Morty or item isn't owned or the item would do nothing.
export async function useItem(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const itemId = typeof b.item_id === "string" ? b.item_id : "";
  const mortyId = typeof b.owned_morty_id === "string" ? b.owned_morty_id : "";
  const item = Object.prototype.hasOwnProperty.call(MP_USE_ITEMS, itemId) ? MP_USE_ITEMS[itemId] : undefined;
  if (!item || !mortyId) return pmError("FAILED");
  const have = await ctx.env.DB.prepare("SELECT quantity FROM pm_items WHERE user_id = ? AND item_id = ?")
    .bind(user.id, itemId).first<{ quantity: number }>();
  if (!have || have.quantity < 1) return pmError("FAILED");
  const m = await ctx.env.DB.prepare("SELECT id, morty_id, level, xp, data, locked, mp_locked FROM owned_mortys WHERE id = ? AND user_id = ?")
    .bind(mortyId, user.id).first<OwnedMortyRow>();
  if (!m || m.locked) return pmError("FAILED");
  const d = safeJson(m.data);
  if (!applyItem(d, item)) return pmError("FAILED");
  m.data = JSON.stringify(d);
  // The quantity check is repeated in the UPDATE so the same item can't be spent twice.
  const [spent] = await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE pm_items SET quantity = quantity - 1 WHERE user_id = ? AND item_id = ? AND quantity > 0").bind(user.id, itemId),
  ]);
  if (!spent.meta.changes) return pmError("FAILED");
  await ctx.env.DB.prepare("UPDATE owned_mortys SET data = ? WHERE id = ? AND user_id = ? AND locked = 0").bind(m.data, m.id, user.id).run();
  await challengeProgress(ctx.env, user.id, "UseItemNumber");
  return json({
    owned_morty_id: m.id,
    item_id: itemId,
    is_success: true,
    effect_value: item.value,
    owned_morties: [ownedMortyDict(m)],
    owned_items: [{ item_id: itemId, quantity: have.quantity - 1 }],
    attacks_to_learn: [],
  });
}

// How long a Shiny Potion lasts (ItemShinyPotion description; also on the item screen in gameplay footage).
const SHINY_POTION_SECONDS = 2 * 3600; // the item's description: "Increases your chance to encounter Shiny Mortys for 2 hours."

// POST /pm/session/use-shiny-potion {session_id} -> PlayerUseShinyPotionResponse {quantity, shiny_potion_active,
// end_usage_time, shiny_potion_item_id}. eUseShinyPotionError: NOT_ENOUGH_SHINY_POTIONS, ALREADY_ACTIVE_SHINY_POTION.
export async function useShinyPotion(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const t = now();
  const row = await ctx.env.DB.prepare("SELECT mp_shiny_until FROM users WHERE id = ?").bind(user.id).first<{ mp_shiny_until: number }>();
  if ((row?.mp_shiny_until ?? 0) > t) return pmError("ALREADY_ACTIVE_SHINY_POTION");
  const until = t + SHINY_POTION_SECONDS;
  // Spend one potion (guarded so it can't go below 0), then start the timer (guarded against a parallel use,
  // which gets its potion back).
  const spent = await ctx.env.DB.prepare("UPDATE pm_items SET quantity = quantity - 1 WHERE user_id = ? AND item_id = 'ItemShinyPotion' AND quantity > 0")
    .bind(user.id).run();
  if (!spent.meta.changes) return pmError("NOT_ENOUGH_SHINY_POTIONS");
  const started = await ctx.env.DB.prepare("UPDATE users SET mp_shiny_until = ? WHERE id = ? AND mp_shiny_until <= ?").bind(until, user.id, t).run();
  if (!started.meta.changes) {
    await ctx.env.DB.prepare("UPDATE pm_items SET quantity = quantity + 1 WHERE user_id = ? AND item_id = 'ItemShinyPotion'").bind(user.id).run();
    return pmError("ALREADY_ACTIVE_SHINY_POTION");
  }
  const left = await ctx.env.DB.prepare("SELECT quantity FROM pm_items WHERE user_id = ? AND item_id = 'ItemShinyPotion'").bind(user.id).first<{ quantity: number }>();
  return json({ quantity: left?.quantity ?? 0, shiny_potion_active: true, end_usage_time: new Date(until * 1000).toISOString(), shiny_potion_item_id: "ItemShinyPotion" });
}

// Decks in the PlayerReleaseMortyResponse / player-details shape.
async function deckState(env: Env, userId: string): Promise<{ active_deck_id: number; decks: { deck_id: number; owned_morty_ids: string[] }[] }> {
  const rows = await env.DB.prepare("SELECT slot, morty_ids, is_active FROM decks WHERE user_id = ? ORDER BY slot")
    .bind(userId).all<{ slot: number; morty_ids: string; is_active: number }>();
  const list = rows.results ?? [];
  return {
    active_deck_id: list.find((d) => d.is_active)?.slot ?? 0,
    decks: list.map((d) => ({ deck_id: d.slot, owned_morty_ids: safeJson(d.morty_ids, []) })),
  };
}

// POST /pm/session/owned_morties/lock {session_id, owned_morty_id, is_locked} -> PlayerReleaseMortyResponse
// {active_deck_id, decks}. eReleaseMortyError OWNED_MORTY_ID_INVALID for a Morty the player doesn't own.
export async function lockMorty(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const id = typeof b.owned_morty_id === "string" ? b.owned_morty_id : "";
  const r = await ctx.env.DB.prepare("UPDATE owned_mortys SET mp_locked = ? WHERE id = ? AND user_id = ?")
    .bind(b.is_locked ? 1 : 0, id, user.id).run();
  if (!r.meta.changes) return pmError("OWNED_MORTY_ID_INVALID");
  return json(await deckState(ctx.env, user.id));
}

// Checks a release of owned_morty_ids: all owned, none locked (by the player or in a trade offer), and the active
// deck keeps at least one Morty.
async function checkRelease(env: Env, userId: string, ids: unknown): Promise<{ ids: string[] } | { error: string }> {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50 || !ids.every((x) => typeof x === "string")) return { error: "OWNED_MORTY_ID_INVALID" };
  const list = [...new Set(ids as string[])];
  const rows = await env.DB.prepare(`SELECT id, locked, mp_locked FROM owned_mortys WHERE user_id = ? AND id IN (${list.map(() => "?").join(",")})`)
    .bind(userId, ...list).all<{ id: string; locked: number; mp_locked: number }>();
  const found = rows.results ?? [];
  if (found.length !== list.length) return { error: "OWNED_MORTY_ID_INVALID" };
  if (found.some((m) => m.locked || m.mp_locked)) return { error: "FAILED" };
  const active = await env.DB.prepare("SELECT morty_ids FROM decks WHERE user_id = ? AND is_active = 1").bind(userId).first<{ morty_ids: string }>();
  const left = (safeJson(active?.morty_ids ?? "[]", []) as string[]).filter((x) => !list.includes(x));
  if (active && left.length === 0) return { error: "FAILED" };
  return { ids: list };
}

// POST /pm/session/owned_morties/attempt-release-multiple {session_id, owned_morty_ids}: the checks only.
export async function attemptReleaseMortys(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const c = await checkRelease(ctx.env, user.id, b.owned_morty_ids);
  if ("error" in c) return pmError(c.error);
  return json(await deckState(ctx.env, user.id));
}

// POST /pm/session/owned_morties/release-multiple {session_id, owned_morty_ids} -> PlayerReleaseMortyResponse:
// the Mortys are deleted for good and taken out of every deck.
export async function releaseMortys(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const c = await checkRelease(ctx.env, user.id, b.owned_morty_ids);
  if ("error" in c) return pmError(c.error);
  const decks = await ctx.env.DB.prepare("SELECT slot, morty_ids FROM decks WHERE user_id = ?").bind(user.id).all<{ slot: number; morty_ids: string }>();
  const stmts = [];
  for (const d of decks.results ?? []) {
    const ids = safeJson(d.morty_ids, []) as string[];
    const kept = ids.filter((x) => !c.ids.includes(x));
    if (kept.length !== ids.length)
      stmts.push(ctx.env.DB.prepare("UPDATE decks SET morty_ids = ? WHERE user_id = ? AND slot = ?").bind(JSON.stringify(kept), user.id, d.slot));
  }
  for (const id of c.ids)
    stmts.push(ctx.env.DB.prepare("DELETE FROM owned_mortys WHERE id = ? AND user_id = ? AND locked = 0 AND mp_locked = 0").bind(id, user.id));
  await ctx.env.DB.batch(stmts);
  return json(await deckState(ctx.env, user.id));
}

// POST /pm/session/deck/set-active {session_id, deck_id} -> PlayerSetActiveDeckResponse {active_deck_id, decks}:
// the daycare's Withdraw. eSetActiveDeckError DECK_ID_INVALID for a deck the player doesn't own, FAILED for an
// empty deck or one whose Mortys have all fainted (a Morty without hp in its data counts as alive).
export async function setActiveDeck(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const slot = Number(b.deck_id);
  if (!Number.isInteger(slot) || slot < 0) return pmError("DECK_ID_INVALID");
  const deck = await ctx.env.DB.prepare("SELECT morty_ids FROM decks WHERE user_id = ? AND slot = ?").bind(user.id, slot).first<{ morty_ids: string }>();
  if (!deck) return pmError("DECK_ID_INVALID");
  const ids = (safeJson(deck.morty_ids, []) as unknown[]).filter((x): x is string => typeof x === "string");
  if (ids.length === 0) return pmError("FAILED");
  const rows = await ctx.env.DB.prepare(`SELECT data FROM owned_mortys WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(user.id, ...ids).all<{ data: string }>();
  const alive = (rows.results ?? []).some((r) => {
    const d = safeJson(r.data, {}) as { hp?: unknown };
    return typeof d.hp !== "number" || d.hp > 0;
  });
  if (!alive) return pmError("FAILED");
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE decks SET is_active = 0 WHERE user_id = ?").bind(user.id),
    ctx.env.DB.prepare("UPDATE decks SET is_active = 1 WHERE user_id = ? AND slot = ?").bind(user.id, slot),
  ]);
  return json(await deckState(ctx.env, user.id));
}

// POST /pm/session/deck/edit {session_id, deck_id, owned_morty_ids} -> PlayerEditDeckResponse {active_deck_id, decks}:
// saves a deck from the daycare's deck editor. eEditDeckError DECK_ID_INVALID for a deck the player doesn't own,
// OWNED_MORTY_IDS_LENGTH for 0 or more than 5 Mortys, OWNED_MORTY_IDS_INVALID for duplicates or Mortys the player
// doesn't own, FAILED for a Morty listed in a trade offer or an active deck with no living Morty.
export async function editDeck(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const slot = Number(b.deck_id);
  if (!Number.isInteger(slot) || slot < 0) return pmError("DECK_ID_INVALID");
  const deck = await ctx.env.DB.prepare("SELECT is_active FROM decks WHERE user_id = ? AND slot = ?").bind(user.id, slot).first<{ is_active: number }>();
  if (!deck) return pmError("DECK_ID_INVALID");
  const ids = b.owned_morty_ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 5) return pmError("OWNED_MORTY_IDS_LENGTH");
  if (!ids.every((x) => typeof x === "string") || new Set(ids).size !== ids.length) return pmError("OWNED_MORTY_IDS_INVALID");
  const rows = await ctx.env.DB.prepare(`SELECT id, locked, data FROM owned_mortys WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(user.id, ...ids).all<{ id: string; locked: number; data: string }>();
  const found = rows.results ?? [];
  if (found.length !== ids.length) return pmError("OWNED_MORTY_IDS_INVALID");
  if (found.some((m) => m.locked)) return pmError("FAILED");
  if (deck.is_active && !found.some((r) => {
    const d = safeJson(r.data, {}) as { hp?: unknown };
    return typeof d.hp !== "number" || d.hp > 0;
  })) return pmError("FAILED");
  await ctx.env.DB.prepare("UPDATE decks SET morty_ids = ? WHERE user_id = ? AND slot = ?").bind(JSON.stringify(ids), user.id, slot).run();
  return json(await deckState(ctx.env, user.id));
}

// MPMortyDefs.CanBeBlended: Normal takes any variant, Shiny takes Normal/Shiny, Pulsing takes Normal/Pulsing.
function canBlend(target: number, absorb: number): boolean {
  if (target === 0) return absorb <= 2;
  if (target === 1) return absorb <= 1;
  if (target === 2) return absorb === 0 || absorb === 2;
  return false;
}

// POST /pm/session/owned_morties/absorb {session_id, owned_morty_id, absorb_owned_morty_ids} -> AbsorbMortiesResponse
// {removed, modified | created, decks}: the daycare's Combine. Each absorbed Morty (same kind, blendable variant,
// not locked or in a trade offer) is one evolution point. Reaching the kind's evolution_req evolves it into the next
// Morty: a new owned Morty (same level, xp and variant; stats and attacks left for the client) replaces it in every
// deck. Errors: OWNED_MORTY_ID_INVALID, ABSORB_OWNED_MORTY_IDS_INVALID, ABSORB_NO_EVOLUTION, ABSORB_TOO_MANY,
// ABSORB_INVALID_MORTY, FAILED (the active deck would have no living Morty left).
export async function absorbMortys(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const targetId = typeof b.owned_morty_id === "string" ? b.owned_morty_id : "";
  const target = await ctx.env.DB.prepare("SELECT id, morty_id, level, xp, data, locked, mp_locked FROM owned_mortys WHERE id = ? AND user_id = ?")
    .bind(targetId, user.id).first<OwnedMortyRow>();
  if (!target) return pmError("OWNED_MORTY_ID_INVALID");
  const ids = b.absorb_owned_morty_ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((x) => typeof x === "string") || new Set(ids).size !== ids.length || ids.includes(targetId))
    return pmError("ABSORB_OWNED_MORTY_IDS_INVALID");
  const evo = MP_EVOLUTIONS[target.morty_id];
  if (!evo) return pmError("ABSORB_NO_EVOLUTION");
  const td = safeJson(target.data, {});
  const points = typeof td.evolution_points === "number" ? td.evolution_points : 0;
  if (points + ids.length > evo[0]) return pmError("ABSORB_TOO_MANY");
  const rows = await ctx.env.DB.prepare(`SELECT id, morty_id, data, locked, mp_locked FROM owned_mortys WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(user.id, ...ids).all<{ id: string; morty_id: string; data: string; locked: number; mp_locked: number }>();
  const found = rows.results ?? [];
  if (found.length !== ids.length) return pmError("ABSORB_OWNED_MORTY_IDS_INVALID");
  const tv = typeof td.variant === "number" ? td.variant : 0;
  for (const m of found) {
    const v = safeJson(m.data, {}).variant;
    if (m.morty_id !== target.morty_id || m.locked || m.mp_locked || !canBlend(tv, typeof v === "number" ? v : 0)) return pmError("ABSORB_INVALID_MORTY");
  }
  // The active deck must keep a living Morty once the absorbed ones are gone.
  const active = await ctx.env.DB.prepare("SELECT morty_ids FROM decks WHERE user_id = ? AND is_active = 1").bind(user.id).first<{ morty_ids: string }>();
  const left = (safeJson(active?.morty_ids ?? "[]", []) as string[]).filter((x) => !ids.includes(x));
  if (active) {
    if (left.length === 0) return pmError("FAILED");
    const lr = await ctx.env.DB.prepare(`SELECT data FROM owned_mortys WHERE user_id = ? AND id IN (${left.map(() => "?").join(",")})`).bind(user.id, ...left).all<{ data: string }>();
    if (!(lr.results ?? []).some((r) => { const h = safeJson(r.data, {}).hp; return typeof h !== "number" || h > 0; })) return pmError("FAILED");
  }
  const total = points + ids.length;
  const stmts = [ctx.env.DB.prepare(`DELETE FROM owned_mortys WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`).bind(user.id, ...ids)];
  const removed: string[] = [...ids];
  let replaceWith: string | null = null;
  let result: OwnedMortyRow;
  if (total >= evo[0]) {
    const nd: Record<string, unknown> = { variant: tv, evolution_points: 0 };
    const newId = crypto.randomUUID();
    stmts.push(ctx.env.DB.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(newId, user.id, evo[1], target.level, target.xp, JSON.stringify(nd), now()));
    stmts.push(ctx.env.DB.prepare("DELETE FROM owned_mortys WHERE user_id = ? AND id = ?").bind(user.id, targetId));
    removed.push(targetId);
    replaceWith = newId;
    result = { id: newId, morty_id: evo[1], level: target.level, xp: target.xp, data: JSON.stringify(nd), locked: 0, mp_locked: 0 };
  } else {
    td.evolution_points = total;
    stmts.push(ctx.env.DB.prepare("UPDATE owned_mortys SET data = ? WHERE id = ? AND user_id = ?").bind(JSON.stringify(td), targetId, user.id));
    result = { ...target, data: JSON.stringify(td) };
  }
  const decks = await ctx.env.DB.prepare("SELECT slot, morty_ids FROM decks WHERE user_id = ?").bind(user.id).all<{ slot: number; morty_ids: string }>();
  for (const d of decks.results ?? []) {
    const list = safeJson(d.morty_ids, []) as string[];
    const next = list.filter((x) => !ids.includes(x)).map((x) => (x === targetId && replaceWith ? replaceWith : x));
    if (JSON.stringify(next) !== JSON.stringify(list)) stmts.push(ctx.env.DB.prepare("UPDATE decks SET morty_ids = ? WHERE user_id = ? AND slot = ?").bind(JSON.stringify(next), user.id, d.slot));
  }
  await ctx.env.DB.batch(stmts);
  if (replaceWith) await challengeProgress(ctx.env, user.id, "EvolveMorty");
  const state = await deckState(ctx.env, user.id);
  const dict = ownedMortyDict(result);
  return json({ removed, ...(replaceWith ? { created: dict } : { modified: dict }), decks: state.decks });
}

// Multiplayer Blips & Chitz products (the original's live configuration is gone; these mirror the campaign's three
// tiers): GachaMPProduct1 = 1 rare, GachaMPProduct2 = 1 epic + 1 rare, GachaMPProduct3 = 1 exotic + 2 rare + 2
// items. Any Morty not covered by a guarantee rolls its division from drop_rates (rare / epic / exotic).
const MP_GACHA_DROP_RATES = [60, 30, 10];
const MP_GACHA_PRODUCTS: { id: string; cost: number; content: { quantity: number; reward: "MORTY" | "ITEM"; division?: number }[] }[] = [
  { id: "GachaMPProduct1", cost: 5, content: [{ quantity: 1, reward: "MORTY", division: 2 }] },
  { id: "GachaMPProduct2", cost: 10, content: [{ quantity: 1, reward: "MORTY", division: 3 }, { quantity: 1, reward: "MORTY", division: 2 }] },
  { id: "GachaMPProduct3", cost: 20, content: [{ quantity: 1, reward: "MORTY", division: 4 }, { quantity: 2, reward: "MORTY", division: 2 }, { quantity: 2, reward: "ITEM" }] },
];

function gachaLevels(playerLevel: number): [number, number] {
  const lo = Math.max(1, playerLevel - 2);
  return [lo, Math.min(100, lo + 4)];
}

async function playerLevel(env: Env, userId: string): Promise<number> {
  const extra = await env.DB.prepare("SELECT mp_xp FROM users WHERE id = ?").bind(userId).first<{ mp_xp: number }>();
  return levelForXp(extra?.mp_xp ?? 0).level;
}

// POST /pm/session/gacha/info {session_id} -> the GachaData JSON (drop_rates, gacha [{gacha_id, cost, level,
// gacha_content [{quantity, reward, parameters {division_guarantee}}]}]).
export async function gachaInfo(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const level = gachaLevels(await playerLevel(ctx.env, user.id));
  return json({
    drop_rates: MP_GACHA_DROP_RATES,
    gacha: MP_GACHA_PRODUCTS.map((p) => ({
      gacha_id: p.id,
      cost: p.cost,
      level,
      gacha_content: p.content.map((c) => ({ quantity: c.quantity, reward: c.reward, parameters: c.division ? { division_guarantee: c.division } : null })),
    })),
  });
}

function pick<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)];
}

// POST /pm/session/gacha {session_id, gacha_id} -> PlayerUseGachaResponse {coupons, result [MPRewardData dicts]}:
// pays the coupons and gives the rolled Mortys (into storage) and items. ePullMultiplayerGachaError
// INSUFFICIENT_COUPONS / FAILED (unknown product).
export async function gachaPull(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const product = MP_GACHA_PRODUCTS.find((p) => p.id === b.gacha_id);
  if (!product) return pmError("FAILED");
  const paid = await ctx.env.DB.prepare("UPDATE users SET coupons = coupons - ? WHERE id = ? AND coupons >= ?").bind(product.cost, user.id, product.cost).run();
  if (!paid.meta.changes) return pmError("INSUFFICIENT_COUPONS");
  await challengeProgress(ctx.env, user.id, "SpendPremium", product.cost);
  const [lo, hi] = gachaLevels(await playerLevel(ctx.env, user.id));
  const result: Record<string, unknown>[] = [];
  const stmts = [];
  const itemGains: Record<string, number> = {};
  for (const c of product.content) {
    for (let i = 0; i < c.quantity; i++) {
      if (c.reward === "ITEM") {
        const item = pick(MP_GACHA_ITEMS);
        itemGains[item] = (itemGains[item] ?? 0) + 1;
        continue;
      }
      let division = c.division ?? 2;
      if (!c.division) {
        const r = Math.random() * 100;
        division = r < MP_GACHA_DROP_RATES[0] ? 2 : r < MP_GACHA_DROP_RATES[0] + MP_GACHA_DROP_RATES[1] ? 3 : 4;
      }
      const mortyId = pick(MP_MORTYS_BY_DIVISION[division] ?? MP_MORTYS_BY_DIVISION[2]);
      const level = lo + Math.floor(Math.random() * (hi - lo + 1));
      const id = crypto.randomUUID();
      const data = { variant: 0, evolution_points: 0 };
      stmts.push(ctx.env.DB.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)")
        .bind(id, user.id, mortyId, level, JSON.stringify(data), now()));
      result.push({
        type: "MORTY", morty_id: mortyId, level, variant: "Normal", amount: 1, amount_received: 1, added_to_active_deck: false,
        owned_morty: ownedMortyDict({ id, morty_id: mortyId, level, xp: 0, data: JSON.stringify(data), locked: 0, mp_locked: 0 }),
      });
    }
  }
  if (stmts.length) await ctx.env.DB.batch(stmts);
  for (const [item, n] of Object.entries(itemGains)) result.push(await grantItem(ctx.env, user.id, item, n));
  const after = await ctx.env.DB.prepare("SELECT coupons FROM users WHERE id = ?").bind(user.id).first<{ coupons: number }>();
  return json({ coupons: after?.coupons ?? 0, result });
}

// ---------------------------------------------------------------------------------------------------------------
// Multiplayer battles (port server). The original pushed battle events over the session's event stream; here they
// are queued in pm_events and the /pm/session/events stream delivers them. A battle: POST /session/battle/wild_morty
// (or /battle/bot) -> event battle_start; POST /session/battle/ready -> battle_move_timer_started; POST
// /session/battle/move -> battle_turn_result (outcome, turn_datas acts, player_datas), until the outcome isn't
// CONTINUE / ASK_SWITCH / FORCE_SWITCH. The rules are the port's own (the original's lived on its servers):
// Pokemon-style stats and damage, rock > scissors > paper > rock (x1.5 / x0.67), 1/16 criticals, stat stages,
// poison (1/8 max HP a turn) and paralysis (1/4 chance to lose the turn).

export async function queueEvent(env: Env, userId: string, event: string, data: unknown): Promise<void> {
  await env.DB.prepare("INSERT INTO pm_events (user_id, event, data, created_at) VALUES (?, ?, ?, ?)")
    .bind(userId, event, JSON.stringify(data), now()).run();
}

// Takes (and deletes) a player's queued events, oldest first.
export async function takeEvents(env: Env, userId: string): Promise<{ event: string; data: string }[]> {
  await mmTick(env, userId);
  const rows = await env.DB.prepare("SELECT id, event, data FROM pm_events WHERE user_id = ? ORDER BY id LIMIT 50").bind(userId).all<{ id: number; event: string; data: string }>();
  const list = rows.results ?? [];
  if (list.length) await env.DB.prepare(`DELETE FROM pm_events WHERE id IN (${list.map(() => "?").join(",")})`).bind(...list.map((r) => r.id)).run();
  return list;
}

type BMorty = {
  id: string; morty_id: string; level: number; xp: number; hp: number; max: number; atk: number; def: number; spd: number;
  attacks: { attack_id: string; pp: number; pp_stat: number }[]; poisoned: boolean; paralysed: boolean;
  stages: Record<string, number>; variant: number; owned: boolean;
  ivs?: MortyStatBlock; evs?: MortyStatBlock;
};
type MortyStatBlock = { hp: number; atk: number; def: number; spd: number };
type BState = { player: BMorty[]; pActive: number; enemy: BMorty[]; eActive: number; turn: number; wildId: string | null; over: boolean; mm?: { event_id: string } };

// The stat names the attack data uses (MortyDefs.ApplyStatModifier); "Crit" stages add 10% crit chance each.
const STAT_KEYS = ["Attack", "Defence", "Speed", "Accuracy", "Evade", "Crit"];

// MortyData.SetLevel (RVA 0x1670..): HP = level*(base+IV+floor(sqrt(EV)/4)+50)/50 + 10, the rest
// level*(base+IV+floor(sqrt(EV)/4))/50 + 5, in integer maths. Multiplayer Mortys start with 0 EVs.
function statFor(base: number, level: number, hp: boolean, iv = 0, ev = 0): number {
  const evBonus = Math.floor(Math.sqrt(Math.max(0, ev)) * 0.25);
  return hp ? Math.floor((level * (iv + base + evBonus + 50)) / 50) + 10 : Math.floor((level * (base + iv + evBonus)) / 50) + 5;
}

// MortyData.GenerateIVs: attack, defence and speed 0..16 at random, HP their average (truncated); MortyDefault 16s.
// A Morty stored before the port kept IVs gets stable ones from its id.
function ivsFor(mortyId: string, ownedId: string, data: Record<string, any>): MortyStatBlock {
  const v = data.ivs;
  if (v && typeof v === "object" && ["hp", "atk", "def", "spd"].every((k) => typeof v[k] === "number")) return { hp: v.hp, atk: v.atk, def: v.def, spd: v.spd };
  if (mortyId === "MortyDefault") return { hp: 16, atk: 16, def: 16, spd: 16 };
  let h = 2166136261;
  for (let i = 0; i < ownedId.length; i++) h = Math.imul(h ^ ownedId.charCodeAt(i), 16777619) >>> 0;
  const atk = h % 17, def = Math.floor(h / 17) % 17, spd = Math.floor(h / 289) % 17;
  return { hp: Math.floor((atk + def + spd) / 3), atk, def, spd };
}

function evsFor(data: Record<string, any>): MortyStatBlock {
  const v = data.evs ?? {};
  const n = (x: unknown) => (typeof x === "number" && x > 0 ? Math.min(x, 0x10000) : 0);
  return { hp: n(v.hp), atk: n(v.atk), def: n(v.def), spd: n(v.spd) };
}

// Recomputes a battle Morty's stats for its level; HP keeps the same missing amount (MortyDefs.IncrementLevel).
function restat(m: BMorty): void {
  const base = MP_MORTYS[m.morty_id];
  if (!base) return;
  const iv = m.ivs ?? { hp: 0, atk: 0, def: 0, spd: 0 }, ev = m.evs ?? { hp: 0, atk: 0, def: 0, spd: 0 };
  const nm = statFor(base[0], m.level, true, iv.hp, ev.hp);
  if (m.hp > 0) m.hp = Math.max(1, m.hp + nm - m.max);
  m.max = nm;
  m.atk = statFor(base[1], m.level, false, iv.atk, ev.atk);
  m.def = statFor(base[2], m.level, false, iv.def, ev.def);
  m.spd = statFor(base[3], m.level, false, iv.spd, ev.spd);
}

// MortyData.ApplyEVs: the defeated Morty's base stats, each EV capped at 0x10000.
function gainEvs(m: BMorty, defeatedId: string): void {
  const b = MP_MORTYS[defeatedId];
  if (!b) return;
  const e = m.evs ?? { hp: 0, atk: 0, def: 0, spd: 0 };
  m.evs = { hp: Math.min(e.hp + b[0], 0x10000), atk: Math.min(e.atk + b[1], 0x10000), def: Math.min(e.def + b[2], 0x10000), spd: Math.min(e.spd + b[3], 0x10000) };
}

// MortyDefs.GetXPEarned: base XP x level / 7, x1.5 from trainers (not wild), scaled by
// max(1 - 0.25 x (attacker level - defeated level), 0.2), which has no upper cap.
function xpEarned(att: BMorty, foe: BMorty, wild: boolean): number {
  const levelFactor = Math.max((att.level - foe.level) * -0.25 + 1, 0.2);
  return Math.floor((wild ? 1 : 1.5) * (MP_MORTYS[foe.morty_id]?.[5] ?? 50) * foe.level / 7 * levelFactor);
}

// Levels a Morty up while its XP reaches level^3, recomputing stats each time.
function levelUp(m: BMorty): void {
  while (m.level < 100 && m.xp >= m.level * m.level * m.level) { m.level++; restat(m); }
}

// The last four attacks a Morty has learned by its level.
function learnedAttacks(mortyId: string, level: number): string[] {
  const learn = (MP_MORTYS[mortyId]?.[6] ?? []).filter(([, l]) => l <= level).map(([id]) => id);
  return learn.slice(-4);
}

function battleMorty(id: string, mortyId: string, level: number, xp: number, data: Record<string, any>, owned: boolean): BMorty {
  const base = MP_MORTYS[mortyId] ?? [45, 45, 45, 45, "", 50, []];
  const ivs = ivsFor(mortyId, id, data), evs = evsFor(data);
  const max = statFor(base[0], level, true, ivs.hp, evs.hp);
  let attacks: BMorty["attacks"] = [];
  if (Array.isArray(data.owned_attacks) && data.owned_attacks.length) {
    attacks = data.owned_attacks.filter((a: any) => a && MP_ATTACKS[a.attack_id]).map((a: any) => {
      const ps = typeof a.pp_stat === "number" ? a.pp_stat : MP_ATTACKS[a.attack_id][1];
      return { attack_id: a.attack_id, pp: typeof a.pp === "number" ? a.pp : ps, pp_stat: ps };
    });
  }
  if (!attacks.length) attacks = learnedAttacks(mortyId, level).map((a) => ({ attack_id: a, pp: MP_ATTACKS[a]?.[1] ?? 10, pp_stat: MP_ATTACKS[a]?.[1] ?? 10 }));
  if (!attacks.length) attacks = [{ attack_id: "AttackStruggle", pp: -1, pp_stat: -1 }];
  return {
    id, morty_id: mortyId, level, xp, hp: typeof data.hp === "number" ? Math.min(data.hp, max) : max, max,
    atk: statFor(base[1], level, false, ivs.atk, evs.atk),
    def: statFor(base[2], level, false, ivs.def, evs.def),
    spd: statFor(base[3], level, false, ivs.spd, evs.spd),
    attacks, poisoned: !!data.is_poisoned, paralysed: !!data.is_paralysed, stages: {}, variant: typeof data.variant === "number" ? data.variant : 0, owned, ivs, evs,
  };
}

// A battle Morty in the MPOpponentMortyData dict shape.
function bMortyDict(m: BMorty): Record<string, unknown> {
  return {
    owned_morty_id: m.id, morty_id: m.morty_id, level: m.level, xp: m.xp, hp: m.hp, hp_stat: m.max,
    attack_stat: m.atk, defence_stat: m.def, speed_stat: m.spd, is_poisoned: m.poisoned, is_paralysed: m.paralysed,
    variant: m.variant, owned_attacks: m.attacks.map((a, i) => ({ attack_id: a.attack_id, pp: a.pp, pp_stat: a.pp_stat, position: i })),
  };
}

// MortyDefs.GetBasicStatStepValue: stage +n = (n+4)/4, -n = 4/(n+4), clamped to +-6.
function stageMul(stage: number): number {
  const st = Math.max(-6, Math.min(6, Math.trunc(stage)));
  return st >= 0 ? (st + 4) * 0.25 : 4 / (-st + 4);
}

// MortyDefs.GetAccuracyAndEvadeStepValue on (accuracy stage - evade stage).
function accuracyMul(step: number): number {
  const s = Math.trunc(step);
  if (s < -6) return 15 / 21;
  if (s > 6) return 21 / 15;
  return s >= 0 ? (s + 15) / 15 : 15 / (-s + 15);
}

// MortyDefs.ApplyDamage (without the campaign's badge boosts): a crit counts the attacker 1.75 levels higher; a
// lower-level attacker gets diff/(diff+0.5) levels back; 0.85..1 roll; at least 1.
function hitDamage(att: BMorty, def: BMorty, power: number, elMod: number, crit: boolean, rnd: () => number): number {
  let level = att.level * (crit ? 1.75 : 1);
  if (level < def.level) { const diff = def.level - level; level += diff / (diff + 0.5); }
  const ratio = att.atk / Math.max(1, def.def);
  const roll = 0.85 + rnd() * 0.15;
  const step = stageMul(att.stages.Attack ?? 0) / stageMul(def.stages.Defence ?? 0);
  const raw = elMod * roll * ((ratio * 0.5 + 1) * ((level * 2 + 10) / 250) * step * power + 2);
  const dmg = Math.trunc(raw);
  return dmg < 2 ? 1 : dmg;
}

function elementMod(attack: string, defender: string): number {
  const beats: Record<string, string> = { Rock: "Scissors", Scissors: "Paper", Paper: "Rock" };
  if (!attack || !defender) return 1;
  if (beats[attack] === defender) return 1.75;
  if (beats[defender] === attack) return 0.75;
  return 1;
}

// One attack, as an MPBattleActAttackData dict; changes the Mortys in place. Follows the campaign's battle code
// (BattleUI.ApplyAllAttackEffects): each effect rolls accuracy x the accuracy-vs-evade step (a self buff just its
// accuracy; no accuracy = always); a miss stops the chain unless the effect continues on a miss, and so does a KO.
// Crit chance is 10% per crit stage (from 1); stat effects apply their power as given (debuffs are negative).
function doAttack(att: BMorty, def: BMorty, attackId: string, attackerId: string, defenderId: string, rnd: () => number): Record<string, unknown> {
  const info = MP_ATTACKS[attackId] ?? MP_ATTACKS.AttackStruggle;
  const slot = att.attacks.find((a) => a.attack_id === attackId);
  if (slot && slot.pp > 0) slot.pp--;
  const elMod = elementMod(info[0], MP_MORTYS[def.morty_id]?.[4] ?? "");
  const effects: Record<string, unknown>[] = [];
  let stopped = false;
  for (const e of info[2] as AttackEffect[]) {
    const toSelf = !!(e.to_self ?? e.toself);
    const target = toSelf ? att : def;
    const acc = typeof e.accuracy === "number" ? e.accuracy : -1;
    let chance = accuracyMul((att.stages.Accuracy ?? 0) - (target.stages.Evade ?? 0)) * acc;
    if (toSelf && e.type === "Stat") chance = acc;
    const accurate = !stopped && (acc === -1 || rnd() < chance);
    const fx: Record<string, unknown> = { type: e.type.toUpperCase(), to_self: toSelf, is_accurate: accurate, is_critical: false, damage: 0, amount: 0 };
    if (!stopped && !accurate && !e.continue_on_miss) stopped = true;
    if (accurate && target.hp > 0) {
      if (e.type === "Hit" || e.type === "Absorb") {
        const crit = target !== att && rnd() < 0.1 * (1 + (att.stages.Crit ?? 0));
        const dmg = Math.min(hitDamage(att, target, e.power ?? 40, toSelf ? elementMod(info[0], MP_MORTYS[att.morty_id]?.[4] ?? "") : elMod, crit, rnd), target.hp);
        target.hp -= dmg;
        fx.is_critical = crit;
        fx.damage = dmg;
        if (e.type === "Absorb" && dmg > 0) att.hp = Math.min(att.max, att.hp + Math.trunc((e.percent ?? 0) * dmg));
      } else if (e.type === "Stat" && e.stat && STAT_KEYS.includes(e.stat)) {
        const amt = e.power ?? e.amount ?? 0;
        target.stages[e.stat] = Math.max(e.stat === "Crit" ? -1.5 : -6, (target.stages[e.stat] ?? 0) + amt);
        fx.stat = e.stat;
        fx.amount = amt;
      } else if (e.type === "Poison") {
        if (!target.poisoned) target.poisoned = true;
      } else if (e.type === "Paralyse") {
        if (!target.paralysed) target.paralysed = true;
      }
      if (target.hp <= 0) stopped = true;
    }
    fx.attacker_morty_datas = [bMortyDict(att)];
    fx.defender_morty_datas = [bMortyDict(def)];
    effects.push(fx);
  }
  return {
    type: "ATTACK", attacker_player_id: attackerId, defender_player_id: defenderId, attack_id: attackId, element_modifier: elMod,
    effect_datas: effects, attacker_morty_datas: [bMortyDict(att)], defender_morty_datas: [bMortyDict(def)],
  };
}

function pickEnemyAttack(m: BMorty, rnd: () => number): string {
  const usable = m.attacks.filter((a) => a.pp !== 0);
  return usable.length ? usable[Math.floor(rnd() * usable.length)].attack_id : "AttackStruggle";
}

async function loadBattle(env: Env, userId: string, battleId: unknown): Promise<{ id: string; type: string; st: BState } | null> {
  const row = await env.DB.prepare("SELECT id, type, state FROM pm_battles WHERE id = ? AND user_id = ?").bind(String(battleId ?? ""), userId).first<{ id: string; type: string; state: string }>();
  return row ? { id: row.id, type: row.type, st: JSON.parse(row.state) } : null;
}

// The active deck as battle Mortys (only the ones that can still fight count for the start).
async function playerBattleMortys(env: Env, userId: string): Promise<BMorty[]> {
  const deck = await env.DB.prepare("SELECT morty_ids FROM decks WHERE user_id = ? AND is_active = 1").bind(userId).first<{ morty_ids: string }>();
  const ids = (safeJson(deck?.morty_ids ?? "[]", []) as string[]).filter((x) => typeof x === "string");
  if (!ids.length) return [];
  const rows = await env.DB.prepare(`SELECT id, morty_id, level, xp, data FROM owned_mortys WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`)
    .bind(userId, ...ids).all<{ id: string; morty_id: string; level: number; xp: number; data: string }>();
  const byId = new Map((rows.results ?? []).map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is NonNullable<typeof r> => !!r).map((r) => battleMorty(r.id, r.morty_id, r.level, r.xp, safeJson(r.data), true));
}

// POST /pm/session/battle/wild_morty {session_id, wild_morty_id} (and /battle/bot {session_id, player_id}): starts a
// battle against a wild Morty of the player's level band; answers {} and queues battle_start. eSendInviteError
// FAILED when the deck has no Morty that can fight.
export async function battleWild(ctx: Ctx): Promise<Response> {
  const { user, sessionId, b } = await requireSession(ctx);
  const mine = await playerBattleMortys(ctx.env, user.id);
  if (!mine.some((m) => m.hp > 0)) return pmError("FAILED");
  const lv = Math.max(...mine.map((m) => m.level));
  const wildKey = typeof b.wild_morty_id === "string" && b.wild_morty_id ? b.wild_morty_id : null;
  const pool = [...(MP_MORTYS_BY_DIVISION[1] ?? []), ...(MP_MORTYS_BY_DIVISION[2] ?? [])].filter((id) => MP_MORTYS[id]);
  const sess = await ctx.env.DB.prepare("SELECT world_id FROM pm_sessions WHERE session_id = ?").bind(sessionId).first<{ world_id: string | null }>();
  const dimPick = sess?.world_id ? pickWildMorty(sess.world_id) : null;
  let mortyId = (dimPick && MP_MORTYS[dimPick] ? dimPick : pool[Math.floor(Math.random() * pool.length)]) ?? "MortyDefault";
  let variant = 0;
  if (wildKey && wildKey.startsWith("wild-")) {
    // A wild Morty from the room: it has to be free; it's held for this player until the battle ends.
    const taken = await ctx.env.DB.prepare("UPDATE pm_wild_mortys SET state = 'BATTLE', battle_user = ?, state_at = ? WHERE id = ? AND state = 'IDLE'")
      .bind(user.id, now(), wildKey).run();
    if (!taken.meta.changes) return pmError("FAILED");
    const row = await ctx.env.DB.prepare("SELECT morty_id, variant FROM pm_wild_mortys WHERE id = ?").bind(wildKey).first<{ morty_id: string; variant: number }>();
    if (row && MP_MORTYS[row.morty_id]) { mortyId = row.morty_id; variant = Number(row.variant) || 0; }
  }
  const level = Math.max(1, lv - 2 + Math.floor(Math.random() * 3));
  const enemy = battleMorty("wild-" + randomId(8), mortyId, level, 0, {}, false);
  enemy.variant = variant;
  const st: BState = { player: mine, pActive: Math.max(0, mine.findIndex((m) => m.hp > 0)), enemy: [enemy], eActive: 0, turn: 0, wildId: wildKey, over: false };
  const id = randomId(16);
  await ctx.env.DB.prepare("INSERT INTO pm_battles (id, user_id, type, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, user.id, "PvWM", JSON.stringify(st), now(), now()).run();
  await queueEvent(ctx.env, user.id, "battle_start", {
    battle_id: id, battle_type: "PvWM",
    player: { player_id: user.id, owned_morties: mine.map(bMortyDict), active_owned_morty: mine[st.pActive].id, move_log: {} },
    opponent: { wild_morty_id: wildKey ?? enemy.id, morty_id: mortyId, owned_morties: [bMortyDict(enemy)], active_owned_morty: enemy.id },
    meta: {},
  });
  await challengeProgress(ctx.env, user.id, "WildMorty");
  return json({});
}

// POST /pm/session/battle/bot {session_id, player_id}: a battle against a room's bot trainer (battle type PvB). Its
// Mortys are around the level of the player's best Morty. eSendInviteError FAILED when the bot is busy or gone, or
// the deck has no Morty that can fight.
export async function battleBot(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const botId = typeof b.player_id === "string" ? b.player_id : "";
  if (!botId.startsWith("bot-")) return pmError("FAILED");
  const mine = await playerBattleMortys(ctx.env, user.id);
  if (!mine.some((m) => m.hp > 0)) return pmError("FAILED");
  const taken = await ctx.env.DB.prepare("UPDATE pm_bots SET state = 'BATTLE', battle_user = ?, state_at = ? WHERE id = ? AND state = 'IDLE'")
    .bind(user.id, now(), botId).run();
  if (!taken.meta.changes) return pmError("FAILED");
  const bot = await ctx.env.DB.prepare("SELECT id, username, avatar_id, level, team, x, z, state FROM pm_bots WHERE id = ?").bind(botId).first<BotRow>();
  if (!bot) return pmError("FAILED");
  const lv = Math.max(...mine.map((m) => m.level));
  const team = (safeJson(bot.team, []) as string[]).filter((id) => MP_MORTYS[id]);
  const enemy = (team.length ? team : ["MortyDefault"]).map((id) => battleMorty("botm-" + randomId(8), id, Math.max(1, lv - 2 + Math.floor(Math.random() * 3)), 0, {}, false));
  const st: BState = { player: mine, pActive: Math.max(0, mine.findIndex((m) => m.hp > 0)), enemy, eActive: 0, turn: 0, wildId: botId, over: false };
  const id = randomId(16);
  await ctx.env.DB.prepare("INSERT INTO pm_battles (id, user_id, type, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, user.id, "PvB", JSON.stringify(st), now(), now()).run();
  await queueEvent(ctx.env, user.id, "battle_start", {
    battle_id: id, battle_type: "PvB",
    player: { player_id: user.id, owned_morties: mine.map(bMortyDict), active_owned_morty: mine[st.pActive].id, move_log: {} },
    opponent: { player_id: bot.id, username: bot.username, player_avatar_id: bot.avatar_id, level: bot.level, type: "BOT",
      owned_morties: enemy.map(bMortyDict), active_owned_morty: enemy[0].id },
    meta: {},
  });
  return json({});
}

// Scripted battles (NetworkBattleInviteAPI.SendInviteCustomBattle, battle type PvCB). The Anatomy Park FTUE fights
// against Dr. Xenon Bloom, as a gameplay video shows them (NNed, "Pocket Mortys New Map Anatomy Park"; the client
// only knows the ids AnatomyParkFTUE1..3). The disease Mortys there wear other Mortys' sprites under their own
// names, so they're those Mortys here: Hepatitis A = Flu (Rock, rare), Gonorrhea = plain Morty (exotic; the sprite
// looked like the default Morty - a guess), Hepatitis C = Hobo (Rock, epic), Tuberculosis = Shadow (Scissors, exotic;
// it used Effete Charm, a Shadow Morty move), E. Coli = Blob (Paper, common; Aura and Vaporize), Bubonic Plague = Pale
// (Scissors, exotic). With the player's best Morty at level 81 they were level 80, Tuberculosis 81: offsets from the
// player's best level.
const CUSTOM_BATTLES: Record<string, { username: string; avatar_id: string; team: [string, number][] }> = {
  AnatomyParkFTUE1: { username: "Dr Xenon Bloom", avatar_id: "AvatarDrXenonBloom", team: [["MortyFlu", -1]] },
  AnatomyParkFTUE2: { username: "Dr Xenon Bloom", avatar_id: "AvatarDrXenonBloom", team: [["MortyDefault", -1], ["MortyHobo", -1]] },
  AnatomyParkFTUE3: { username: "Dr Xenon Bloom", avatar_id: "AvatarDrXenonBloom", team: [["MortyShadow", 0], ["MortyBlob", -1], ["MortyPale", -1]] },
};

// POST /pm/session/battle-custom-battle {session_id, battle_config_id}: starts the scripted battle; answers {} and
// queues battle_start (PvCB). eSendInviteError FAILED for an unknown config or a deck with no Morty that can fight.
export async function battleCustom(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const cfg = CUSTOM_BATTLES[typeof b.battle_config_id === "string" ? b.battle_config_id : ""];
  if (!cfg) return pmError("FAILED");
  const mine = await playerBattleMortys(ctx.env, user.id);
  if (!mine.some((m) => m.hp > 0)) return pmError("FAILED");
  const lv = Math.max(...mine.map((m) => m.level));
  const enemy = cfg.team.map(([id, off]) => battleMorty("cbm-" + randomId(8), id, Math.max(1, Math.min(100, lv + off)), 0, {}, false));
  const npcId = "npc-" + String(b.battle_config_id);
  const st: BState = { player: mine, pActive: Math.max(0, mine.findIndex((m) => m.hp > 0)), enemy, eActive: 0, turn: 0, wildId: npcId, over: false };
  const id = randomId(16);
  await ctx.env.DB.prepare("INSERT INTO pm_battles (id, user_id, type, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, user.id, "PvCB", JSON.stringify(st), now(), now()).run();
  await queueEvent(ctx.env, user.id, "battle_start", {
    battle_id: id, battle_type: "PvCB",
    player: { player_id: user.id, owned_morties: mine.map(bMortyDict), active_owned_morty: mine[st.pActive].id, move_log: {} },
    opponent: { player_id: npcId, username: cfg.username, player_avatar_id: cfg.avatar_id, level: lv, type: "BOT",
      owned_morties: enemy.map(bMortyDict), active_owned_morty: enemy[0].id },
    meta: { battle_config_id: b.battle_config_id },
  });
  return json({});
}

// POST /pm/session/battle/ready {session_id, battle_id}: queues battle_move_timer_started.
export async function battleReady(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const pvp = await loadPvp(ctx.env, user.id, b.battle_id);
  if (pvp) {
    await queueEvent(ctx.env, user.id, "battle_move_timer_started", { battle_id: pvp.row.id, phase_time_remaining: PVP_MOVE_TIMEOUT, phase_time_total: PVP_MOVE_TIMEOUT });
    await pvpCheckTimeout(ctx.env, user.id);
    return json({});
  }
  const bt = await loadBattle(ctx.env, user.id, b.battle_id);
  if (!bt || bt.st.over) return pmError("BATTLE_ID_INVALID");
  await queueEvent(ctx.env, user.id, "battle_move_timer_started", { battle_id: bt.id, phase_time_remaining: 60, phase_time_total: 60 });
  return json({});
}

// Saves the player's Mortys (hp, pp, ailments, level / xp) back to owned_mortys.
async function persistBattleMortys(env: Env, userId: string, list: BMorty[]): Promise<void> {
  const stmts = [];
  for (const m of list) {
    const row = await env.DB.prepare("SELECT data FROM owned_mortys WHERE id = ? AND user_id = ?").bind(m.id, userId).first<{ data: string }>();
    if (!row) continue;
    const d = safeJson(row.data);
    Object.assign(d, { hp: m.hp, hp_stat: m.max, attack_stat: m.atk, defence_stat: m.def, speed_stat: m.spd, is_poisoned: m.poisoned, is_paralysed: m.paralysed,
      ...(m.ivs ? { ivs: m.ivs } : {}), ...(m.evs ? { evs: m.evs } : {}),
      owned_attacks: m.attacks.map((a, i) => ({ attack_id: a.attack_id, pp: a.pp, pp_stat: a.pp_stat, position: i })) });
    stmts.push(env.DB.prepare("UPDATE owned_mortys SET level = ?, xp = ?, data = ? WHERE id = ? AND user_id = ?").bind(m.level, m.xp, JSON.stringify(d), m.id, userId));
  }
  if (stmts.length) await env.DB.batch(stmts);
}

// POST /pm/session/battle/move {session_id, battle_id, type (ATTACK|SWITCH|RUN|ITEM), owned_morty_id, move_id}:
// (for ITEM, move_id is the item and owned_morty_id the player's Morty it's used on; Morty Chips catch wild Mortys:
// outcome CAUGHT with the new Morty as the reward) resolves one turn and queues battle_turn_result. Faster Morty first; poison and paralysis apply; a fainted
// player Morty asks for a switch (FORCE_SWITCH) while others can fight; WIN gives the active Morty and the player XP.
export async function battleMove(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const pvp = await loadPvp(ctx.env, user.id, b.battle_id);
  if (pvp) return pvpMove(ctx, user, b, pvp);
  const bt = await loadBattle(ctx.env, user.id, b.battle_id);
  if (!bt || bt.st.over) return pmError("BATTLE_ID_INVALID");
  const st = bt.st;
  const rnd = Math.random;
  const type = String(b.type ?? "").toUpperCase();
  const acts: Record<string, unknown>[] = [];
  const enemyId = st.wildId ?? st.enemy[0].id;
  let me = st.player[st.pActive];
  const foe = st.enemy[st.eActive];
  let outcome = "CONTINUE";
  let itemsLeft: { item_id: string; quantity: number } | null = null;
  let caught: BMorty | null = null;
  if (type === "RUN" && (bt.type === "PvB" || bt.type === "PvCB")) {
    return pmError("TYPE");
  } else if (type === "RUN") {
    acts.push({ type: "RUN", attacker_player_id: user.id, defender_player_id: enemyId, attacker_morty_datas: [bMortyDict(me)], defender_morty_datas: [bMortyDict(foe)] });
    outcome = "RUN";
  } else if (type === "SWITCH") {
    const idx = st.player.findIndex((m) => m.id === b.owned_morty_id);
    if (idx < 0 || st.player[idx].hp <= 0) return pmError("MOVE_ID_OWNED_MORTY_INVALID");
    const forced = me.hp <= 0;
    st.pActive = idx;
    me = st.player[idx];
    acts.push({ type: "SWITCH", owned_morty_id: me.id, attacker_player_id: user.id, defender_player_id: enemyId, attacker_morty_datas: [bMortyDict(me)], defender_morty_datas: [bMortyDict(foe)] });
    if (!forced) acts.push(doAttack(foe, me, pickEnemyAttack(foe, rnd), enemyId, user.id, rnd));
  } else if (type === "ATTACK") {
    if (me.hp <= 0) return pmError("OWNED_MORTY_ID_INVALID");
    const moveId = String(b.move_id ?? "");
    const slot = me.attacks.find((a) => a.attack_id === moveId);
    // Struggle is the move when every attack is out of PP.
    const struggle = moveId === "AttackStruggle" && me.attacks.every((a) => a.pp === 0);
    if (!struggle && (!slot || slot.pp === 0)) return pmError("MOVE_ID_ATTACK_INVALID");
    const meFirst = Math.trunc(me.spd * stageMul(me.stages.Speed ?? 0)) >= Math.trunc(foe.spd * stageMul(foe.stages.Speed ?? 0));
    const order: [BMorty, BMorty, string, string, string][] = meFirst
      ? [[me, foe, moveId, user.id, enemyId], [foe, me, pickEnemyAttack(foe, rnd), enemyId, user.id]]
      : [[foe, me, pickEnemyAttack(foe, rnd), enemyId, user.id], [me, foe, moveId, user.id, enemyId]];
    for (const [att, def, atk, aId, dId] of order) {
      if (att.hp <= 0 || def.hp <= 0) continue;
      if (att.paralysed && rnd() < 0.2) {
        acts.push({ type: "PARALYSED", attack_id: atk, attacker_player_id: aId, defender_player_id: dId, attacker_morty_datas: [bMortyDict(att)], defender_morty_datas: [bMortyDict(def)] });
        continue;
      }
      acts.push(doAttack(att, def, atk, aId, dId, rnd));
    }
  } else if (type === "ITEM") {
    const itemId = String(b.move_id ?? "");
    const self = Object.prototype.hasOwnProperty.call(MP_USE_ITEMS, itemId) ? MP_USE_ITEMS[itemId] : undefined;
    const foeItem = Object.prototype.hasOwnProperty.call(MP_BATTLE_FOE_ITEMS, itemId) ? MP_BATTLE_FOE_ITEMS[itemId] : undefined;
    if (!self && !foeItem) return pmError("MOVE_ID_ITEM_INVALID");
    const have = await ctx.env.DB.prepare("SELECT quantity FROM pm_items WHERE user_id = ? AND item_id = ?").bind(user.id, itemId).first<{ quantity: number }>();
    if (!have) return pmError("NO_ITEM");
    if (have.quantity < 1) return pmError("ZERO_QUANTITY");
    let target = me;
    let success = true;
    let effectValue = 0;
    if (self) {
      // On one of the player's Mortys (the active one, or a benched one: revives, heals).
      const idx = st.player.findIndex((m) => m.id === b.owned_morty_id);
      if (idx < 0) return pmError("MOVE_ID_OWNED_MORTY_INVALID");
      target = st.player[idx];
      const before = target.hp;
      const d: any = { hp: target.hp, hp_stat: target.max, is_poisoned: target.poisoned, is_paralysed: target.paralysed, owned_attacks: target.attacks.map((a) => ({ ...a })) };
      if (!applyItem(d, self)) return pmError("ITEM_UNUSABLE");
      target.hp = d.hp; target.poisoned = d.is_poisoned; target.paralysed = d.is_paralysed;
      target.attacks = d.owned_attacks.map((a: any) => ({ attack_id: a.attack_id, pp: a.pp, pp_stat: a.pp_stat }));
      effectValue = self.effect === "RestorePP" ? self.value : Math.max(0, target.hp - before);
      // A revived Morty doesn't come in by itself; the active one stays.
    } else if (foeItem!.effect === "Capture") {
      if (bt.type !== "PvWM") return pmError("ONLY_AGAINST_WILD_MORTY");
      target = foe;
      // The campaign's roll (ItemDefs.ApplyCaptureItemToMorty): 0-254 against hpStat * 1020 / (effect value * hp).
      success = Math.floor(rnd() * 255) <= Math.floor((foe.max * 1020) / (foeItem!.value * Math.max(1, foe.hp)));
    } else {
      // DamageHP (Mr. Meeseeks): takes the foe down to 1 HP (port rule; the item's value is -1 in the data).
      if (foe.hp <= 1) return pmError("ITEM_UNUSABLE");
      target = foe;
      effectValue = foe.hp - 1;
      foe.hp = 1;
    }
    await ctx.env.DB.prepare("UPDATE pm_items SET quantity = quantity - 1 WHERE user_id = ? AND item_id = ? AND quantity > 0").bind(user.id, itemId).run();
    itemsLeft = { item_id: itemId, quantity: have.quantity - 1 };
    await challengeProgress(ctx.env, user.id, "UseItemNumber");
    const act: Record<string, unknown> = {
      type: "ITEM", item_id: itemId, owned_morty_id: target.id, success, effect_value: effectValue,
      attacker_player_id: user.id, defender_player_id: enemyId, attacker_morty_datas: [bMortyDict(target === foe ? me : target)], defender_morty_datas: [bMortyDict(foe)],
    };
    acts.push(act);
    if (foeItem?.effect === "Capture" && success) {
      outcome = "CAUGHT";
      caught = foe;
    } else if (foe.hp > 0 && me.hp > 0) {
      // Using an item takes the turn; the foe attacks.
      if (foe.paralysed && rnd() < 0.2) acts.push({ type: "PARALYSED", attack_id: "", attacker_player_id: enemyId, defender_player_id: user.id, attacker_morty_datas: [bMortyDict(foe)], defender_morty_datas: [bMortyDict(me)] });
      else acts.push(doAttack(foe, me, pickEnemyAttack(foe, rnd), enemyId, user.id, rnd));
    }
  } else {
    return pmError("TYPE");
  }
  // Poison at the end of the turn.
  for (const [m, aId, dId] of [[me, user.id, enemyId], [foe, enemyId, user.id]] as [BMorty, string, string][]) {
    if (outcome === "RUN" || outcome === "CAUGHT" || !m.poisoned || m.hp <= 0) continue;
    m.hp = Math.max(0, m.hp - Math.max(1, Math.trunc(m.max / 10)));
    acts.push({ type: "POISONED", attacker_player_id: aId, defender_player_id: dId, attacker_morty_datas: [bMortyDict(m)], defender_morty_datas: [] });
  }
  const playerData: Record<string, unknown> = {};
  if (itemsLeft) playerData.owned_items = [itemsLeft];
  // A Morty joins the player's collection (not the deck) with its battle HP and attacks: a caught one, or the Moving
  // Mortys reward. It keeps the IVs it fought with and starts with no EVs.
  const grantMorty = async (m: BMorty) => {
    const id = crypto.randomUUID();
    const d = { ...bMortyDict(m), evolution_points: 0, ivs: m.ivs, evs: { hp: 0, atk: 0, def: 0, spd: 0 } } as Record<string, unknown>;
    delete d.owned_morty_id; delete d.morty_id; delete d.level; delete d.xp;
    await ctx.env.DB.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, user.id, m.morty_id, m.level, m.level ** 3, JSON.stringify(d), now()).run();
    const owned = ownedMortyDict({ id, morty_id: m.morty_id, level: m.level, xp: m.level ** 3, data: JSON.stringify(d), locked: 0, mp_locked: 0 });
    return { type: "MORTY", morty_id: m.morty_id, level: m.level, variant: m.variant, amount: 1, amount_received: 1, added_to_active_deck: false, owned_morty: owned };
  };
  if (caught) {
    const reward = await grantMorty(caught);
    (acts[acts.length - 1] as Record<string, unknown>).reward = reward;
    playerData.rewards = [reward];
    await challengeProgress(ctx.env, user.id, "BattleCatchPvWM");
  }
  if (outcome !== "RUN" && outcome !== "CAUGHT") {
    const nextFoe = st.enemy.findIndex((m) => m.hp > 0);
    if (foe.hp <= 0) {
      outcome = nextFoe < 0 ? "WIN" : "CONTINUE";
      const xp = xpEarned(me, foe, bt.type !== "PvB" && bt.type !== "PvCB");
      me.xp += xp;
      const levelAtStart = me.level;
      gainEvs(me, foe.morty_id);
      levelUp(me);
      const lvBefore = levelForXp((await ctx.env.DB.prepare("SELECT mp_xp FROM users WHERE id = ?").bind(user.id).first<{ mp_xp: number }>())?.mp_xp ?? 0).level;
      await ctx.env.DB.prepare("UPDATE users SET mp_xp = mp_xp + ? WHERE id = ?").bind(xp, user.id).run();
      await challengeProgress(ctx.env, user.id, "MortyLevelUp", me.level - levelAtStart);
      await challengeProgress(ctx.env, user.id, "PlayerLevelUp", levelForXp((await ctx.env.DB.prepare("SELECT mp_xp FROM users WHERE id = ?").bind(user.id).first<{ mp_xp: number }>())?.mp_xp ?? 0).level - lvBefore);
      playerData.xp_datas = [{ owned_morty_id: me.id, xp_gained: xp, level: me.level, xp: me.xp }];
      playerData.player_xp_datas = { xp_gained: xp };
      if (nextFoe >= 0) {
        // A trainer sends out its next Morty.
        st.eActive = nextFoe;
        const next = st.enemy[nextFoe];
        acts.push({ type: "SWITCH", owned_morty_id: next.id, attacker_player_id: enemyId, defender_player_id: user.id, attacker_morty_datas: [bMortyDict(next)], defender_morty_datas: [bMortyDict(me)] });
        if (me.hp <= 0) outcome = st.player.some((m) => m.hp > 0) ? "FORCE_SWITCH" : "LOSE";
      }
    } else if (me.hp <= 0) {
      outcome = st.player.some((m) => m.hp > 0) ? "FORCE_SWITCH" : "LOSE";
    }
  }
  // Beating the Moving Morty also gives it (a caught one is already the player's).
  if (st.mm && outcome === "WIN") playerData.rewards = [await grantMorty(foe)];
  st.turn++;
  st.over = outcome === "WIN" || outcome === "LOSE" || outcome === "RUN" || outcome === "CAUGHT";
  await ctx.env.DB.prepare("UPDATE pm_battles SET state = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(st), now(), bt.id).run();
  await persistBattleMortys(ctx.env, user.id, st.player);
  if (st.over) {
    await ctx.env.DB.prepare("DELETE FROM pm_battles WHERE id = ?").bind(bt.id).run();
    // Trainer battles (other players and bot trainers) count for the PvP challenges.
    if (bt.type === "PvA") await arenaBattleOver(ctx.env, user.id, outcome, st.wildId?.startsWith("arena:") ? st.wildId.slice(6) : undefined);
    if (bt.type === "PvWM" && outcome === "WIN") await challengeProgress(ctx.env, user.id, "BattleWinPvWM");
    if (st.mm && (outcome === "WIN" || outcome === "CAUGHT")) {
      await ctx.env.DB.prepare("UPDATE pm_mm_passes SET claimed = 1 WHERE user_id = ? AND event_id = ?").bind(user.id, st.mm.event_id).run();
      await queueEvent(ctx.env, user.id, "moving_mortys_claimed_reward", { player_id: user.id, event_id: st.mm.event_id });
    }
    if (bt.type === "PvP" || bt.type === "PvB" || bt.type === "PvA") {
      if (outcome !== "RUN") await challengeProgress(ctx.env, user.id, "BattleCompletePvP");
      if (outcome === "WIN") await challengeProgress(ctx.env, user.id, "BattleWinPvP");
    }
    // The room's wild Morty: beaten ones leave the world, otherwise it's free again.
    if (st.wildId && st.wildId.startsWith("bot-")) {
      await (outcome === "WIN"
        ? ctx.env.DB.prepare("DELETE FROM pm_bots WHERE id = ?").bind(st.wildId)
        : ctx.env.DB.prepare("UPDATE pm_bots SET state = 'IDLE', battle_user = NULL, state_at = ? WHERE id = ?").bind(now(), st.wildId)).run();
    }
    if (st.wildId && st.wildId.startsWith("wild-")) {
      await (outcome === "WIN" || outcome === "CAUGHT"
        ? ctx.env.DB.prepare("DELETE FROM pm_wild_mortys WHERE id = ?").bind(st.wildId)
        : ctx.env.DB.prepare("UPDATE pm_wild_mortys SET state = 'IDLE', battle_user = NULL, state_at = ? WHERE id = ?").bind(now(), st.wildId)).run();
    }
  }
  await queueEvent(ctx.env, user.id, "battle_turn_result", {
    battle_id: bt.id, outcome, battle_abandoned: false, turn_datas: acts,
    player_datas: { [user.id]: { ...playerData, owned_morties: st.player.map(bMortyDict) }, [enemyId]: { owned_morties: st.enemy.map(bMortyDict) } },
  });
  return json({});
}

// POST /pm/session/battle/events {session_id} -> {events: [{event, data}]}: takes the queued events without the event
// stream (port helper, used by the tests and by clients that can't keep a stream open).
export async function battleEvents(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const list = await takeEvents(ctx.env, user.id);
  return json({ events: list.map((e) => ({ event: e.event, data: JSON.parse(e.data) })) });
}

// ---------------------------------------------------------------------------------------------------------------
// Friends (NetworkFriendAPI). Friend dicts are MPFriendData: player_id, username, player_avatar_id, level,
// online (a session that pinged in the last ROOM_ACTIVE seconds), wins, losses (the port keeps no PvP record yet: 0).
const FRIEND_LIMIT = 50;

type FriendRow = { id: string; username: string; avatar_id: string; mp_xp: number; online: number };

const FRIEND_COLS = `u.id, u.username, u.avatar_id, u.mp_xp,
  EXISTS (SELECT 1 FROM pm_sessions s WHERE s.user_id = u.id AND s.last_ping > ?) AS online`;

function friendDict(r: FriendRow): Record<string, unknown> {
  return { player_id: r.id, username: r.username, player_avatar_id: r.avatar_id, level: levelForXp(r.mp_xp ?? 0).level,
    online: !!r.online, wins: 0, losses: 0 };
}

async function friendCount(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM pm_friends WHERE user_id = ? AND status = 'accepted'").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}

// POST /pm/session/friend/list {session_id} -> FriendRefreshDataResponse {donation_request, requests_received,
// requests_sent, friends, limit_friends, poll_period}.
export async function friendList(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const since = now() - ROOM_ACTIVE;
  const q = (sql: string) => ctx.env.DB.prepare(sql).bind(since, user.id).all<FriendRow>();
  const friends = await q(`SELECT ${FRIEND_COLS} FROM pm_friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ? AND f.status = 'accepted' ORDER BY u.username`);
  const sent = await q(`SELECT ${FRIEND_COLS} FROM pm_friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ? AND f.status = 'pending' ORDER BY f.created_at`);
  const received = await q(`SELECT ${FRIEND_COLS} FROM pm_friends f JOIN users u ON u.id = f.user_id WHERE f.friend_id = ? AND f.status = 'pending' ORDER BY f.created_at`);
  return json({
    donation_request: null,
    requests_received: (received.results ?? []).map(friendDict),
    requests_sent: (sent.results ?? []).map(friendDict),
    friends: (friends.results ?? []).map(friendDict),
    limit_friends: FRIEND_LIMIT,
    poll_period: 30,
  });
}

// POST /pm/session/friend/search {session_id, username} -> FriendSearchForUserResponse {player_id, username,
// player_avatar_id, level}. eFriendSearchForUserError QUERY_INVALID (empty or yourself), FAILED (no such player).
export async function friendSearch(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const name = typeof b.username === "string" ? b.username.trim() : "";
  if (!name || name.length > 64) return pmError("QUERY_INVALID");
  const r = await ctx.env.DB.prepare("SELECT id, username, avatar_id, mp_xp FROM users WHERE username = ? COLLATE NOCASE").bind(name).first<FriendRow>();
  if (!r) return pmError("FAILED");
  if (r.id === user.id) return pmError("QUERY_INVALID");
  return json({ player_id: r.id, username: r.username, player_avatar_id: r.avatar_id, level: levelForXp(r.mp_xp ?? 0).level });
}

// POST /pm/session/friend/request {session_id, player_id}: sends a friend request (or accepts theirs, if they asked
// first). eFriendSendRequestError PLAYER_ID_INVALID, FRIEND_DUPLICATE, FRIEND_LIMIT_SELF, FRIEND_LIMIT_OTHER.
export async function friendRequest(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const to = typeof b.player_id === "string" ? b.player_id : "";
  if (!to || to === user.id) return pmError("PLAYER_ID_INVALID");
  const other = await ctx.env.DB.prepare("SELECT id FROM users WHERE id = ?").bind(to).first();
  if (!other) return pmError("PLAYER_ID_INVALID");
  const mine = await ctx.env.DB.prepare("SELECT status FROM pm_friends WHERE user_id = ? AND friend_id = ?").bind(user.id, to).first<{ status: string }>();
  if (mine) return pmError("FRIEND_DUPLICATE");
  if (await friendCount(ctx.env, user.id) >= FRIEND_LIMIT) return pmError("FRIEND_LIMIT_SELF");
  if (await friendCount(ctx.env, to) >= FRIEND_LIMIT) return pmError("FRIEND_LIMIT_OTHER");
  const theirs = await ctx.env.DB.prepare("SELECT status FROM pm_friends WHERE user_id = ? AND friend_id = ?").bind(to, user.id).first<{ status: string }>();
  if (theirs) {
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE pm_friends SET status = 'accepted' WHERE user_id = ? AND friend_id = ?").bind(to, user.id),
      ctx.env.DB.prepare("INSERT INTO pm_friends (user_id, friend_id, status, created_at) VALUES (?, ?, 'accepted', ?)").bind(user.id, to, now()),
    ]);
    await challengeProgress(ctx.env, user.id, "FriendAdd");
    await challengeProgress(ctx.env, to, "FriendAdd");
  } else {
    await ctx.env.DB.prepare("INSERT INTO pm_friends (user_id, friend_id, status, created_at) VALUES (?, ?, 'pending', ?)").bind(user.id, to, now()).run();
  }
  return json({});
}

// POST /pm/session/friend/response {session_id, player_id, approve}: accepts or declines a request received.
// eFriendRespondToRequestError PLAYER_ID_INVALID (no such request), APPROVE_INVALID, FRIEND_LIMIT_SELF.
export async function friendResponse(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const from = typeof b.player_id === "string" ? b.player_id : "";
  if (typeof b.approve !== "boolean") return pmError("APPROVE_INVALID");
  const req = await ctx.env.DB.prepare("SELECT 1 AS ok FROM pm_friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'").bind(from, user.id).first();
  if (!req) return pmError("PLAYER_ID_INVALID");
  if (!b.approve) {
    await ctx.env.DB.prepare("DELETE FROM pm_friends WHERE user_id = ? AND friend_id = ?").bind(from, user.id).run();
    return json({});
  }
  if (await friendCount(ctx.env, user.id) >= FRIEND_LIMIT) return pmError("FRIEND_LIMIT_SELF");
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE pm_friends SET status = 'accepted' WHERE user_id = ? AND friend_id = ?").bind(from, user.id),
    ctx.env.DB.prepare(`INSERT INTO pm_friends (user_id, friend_id, status, created_at) VALUES (?, ?, 'accepted', ?)
      ON CONFLICT (user_id, friend_id) DO UPDATE SET status = 'accepted'`).bind(user.id, from, now()),
  ]);
  await challengeProgress(ctx.env, user.id, "FriendAdd");
  await challengeProgress(ctx.env, from, "FriendAdd");
  return json({});
}

// POST /pm/session/friend/remove {session_id, player_id}: ends a friendship (or cancels a request sent) both ways.
// eFriendRemoveError PLAYER_ID_INVALID when there's nothing to remove.
export async function friendRemove(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const other = typeof b.player_id === "string" ? b.player_id : "";
  const [a, c] = await ctx.env.DB.batch([
    ctx.env.DB.prepare("DELETE FROM pm_friends WHERE user_id = ? AND friend_id = ?").bind(user.id, other),
    ctx.env.DB.prepare("DELETE FROM pm_friends WHERE user_id = ? AND friend_id = ? AND status = 'accepted'").bind(other, user.id),
  ]);
  if (!a.meta.changes && !c.meta.changes) return pmError("PLAYER_ID_INVALID");
  return json({});
}

// ---------------------------------------------------------------------------------------------------------------
// Trading (NetworkFriendAPI's /trading/* calls). The original sent offer-response / cancel-trade /
// cancel-trade-offer without a session id (its trading service had its own auth); the port's client adds
// session_id to every call. As the v2.41.0 Swap Shop tutorial says: one free trade "until a trade is completed or
// canceled, then you'll have to wait 24 hours" (the cooldown starts when the free trade closes; TradeCooldownData
// counts it used), and paid trades "with a limit of two listed trades" (TRADE_SLOTS = the free one + two). The paid
// price is 3 coupons: the original Swap Shop shows "Comprar 3" on both paid slots (trading gameplay video), and
// Project-Pocket-Mortys/NodeJS serves premium_trade_cost 3, max_trades 3, trade_cooldown_minutes 1440.
const TRADE_PREMIUM_COST = 3;
const TRADE_SLOTS = 3;
const TRADE_FREE_PER_WINDOW = 1;
const TRADE_COOLDOWN_MINUTES = 24 * 60;

type TradeRow = { id: string; user_id: string; owned_morty_id: string; request_morty_id: string; request_variant: number; is_free_trade: number };
type OfferRow = { id: string; trade_id: string; user_id: string; owned_morty_id: string };

function tradeDict(t: TradeRow): Record<string, unknown> {
  return { trade_id: t.id, player_id: t.user_id, morty_trade_id: t.owned_morty_id, morty_request: t.request_morty_id, request_variant: t.request_variant, is_free_trade: !!t.is_free_trade };
}

async function tradeCooldown(env: Env, userId: string): Promise<{ trades: number; expiry: string; windowStart: number }> {
  const t = now();
  const row = await env.DB.prepare("SELECT trades, window_start FROM pm_trade_cooldowns WHERE user_id = ?").bind(userId).first<{ trades: number; window_start: number }>();
  const fresh = !row || row.window_start + TRADE_COOLDOWN_MINUTES * 60 <= t;
  const start = fresh ? t : row!.window_start;
  return { trades: fresh ? 0 : row!.trades, expiry: new Date((start + TRADE_COOLDOWN_MINUTES * 60) * 1000).toISOString(), windowStart: start };
}

// A Morty in the MPTradeMortyData shape (+ the attacks as MPTradeMortyAttackData, net_id = the Morty's).
function tradeMortyDict(m: OwnedMortyRow): { morty: Record<string, unknown>; attacks: Record<string, unknown>[] } {
  const d = safeJson(m.data);
  const attacks = (Array.isArray(d.owned_attacks) ? d.owned_attacks : []).filter((a: any) => a && a.attack_id)
    .map((a: any, i: number) => ({ net_id: m.id, attack_id: a.attack_id, position: typeof a.position === "number" ? a.position : i, pp: a.pp ?? 0, pp_stat: a.pp_stat ?? 0 }));
  return {
    morty: { net_id: m.id, morty_id: m.morty_id, xp: m.xp, level: m.level, level_confirmed: m.level, hp: d.hp ?? 0, hp_stat: d.hp_stat ?? 0,
      attack_stat: d.attack_stat ?? 0, defence_stat: d.defence_stat ?? 0, speed_stat: d.speed_stat ?? 0, xp_lower: m.level ** 3, xp_upper: (m.level + 1) ** 3,
      variant: d.variant ?? 0, owned_attacks: attacks },
    attacks,
  };
}

async function friendIds(env: Env, userId: string): Promise<string[]> {
  const r = await env.DB.prepare("SELECT friend_id FROM pm_friends WHERE user_id = ? AND status = 'accepted'").bind(userId).all<{ friend_id: string }>();
  return (r.results ?? []).map((x) => x.friend_id);
}

async function inAnyDeck(env: Env, userId: string, ownedId: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS ok FROM decks WHERE user_id = ? AND EXISTS (SELECT 1 FROM json_each(decks.morty_ids) WHERE value = ?)").bind(userId, ownedId).first());
}

// POST /pm/trading/config -> TradeConfig {premium_trade_cost, max_trades, trade_cooldown_minutes}.
export async function tradingConfig(ctx: Ctx): Promise<Response> {
  await requireSession(ctx);
  return json({ premium_trade_cost: TRADE_PREMIUM_COST, max_trades: TRADE_SLOTS, trade_cooldown_minutes: TRADE_COOLDOWN_MINUTES });
}

// POST /pm/trading/request-morty {session_id, player_id, owned_morty_id, requested_morty_id, request_variant,
// is_free_trade} -> TradeRequestCreateResponse {trade, cooldown, coupons}. eSubmitTradeRequestError
// TRADE_MORTY_LOCKED (locked, already listed or in a deck), TRADE_REQUEST_MORTY_DOES_NOT_BELONG_TO_PLAYER, FAILED
// (unknown species, all slots taken, the free trade cooling down, not enough coupons).
export async function tradingRequestMorty(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const ownedId = typeof b.owned_morty_id === "string" ? b.owned_morty_id : "";
  const wanted = typeof b.requested_morty_id === "string" ? b.requested_morty_id : "";
  const variant = Number(b.request_variant) || 0;
  const free = b.is_free_trade !== false;
  if (!wanted || !MP_MORTYS[wanted]) return pmError("FAILED");
  const m = await ctx.env.DB.prepare("SELECT id, locked, mp_locked FROM owned_mortys WHERE id = ? AND user_id = ?").bind(ownedId, user.id).first<{ id: string; locked: number; mp_locked: number }>();
  if (!m) return pmError("TRADE_REQUEST_MORTY_DOES_NOT_BELONG_TO_PLAYER");
  if (m.locked || m.mp_locked || await inAnyDeck(ctx.env, user.id, ownedId)) return pmError("TRADE_MORTY_LOCKED");
  const cd = await tradeCooldown(ctx.env, user.id);
  const open = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM pm_trades WHERE user_id = ?").bind(user.id).first<{ n: number }>();
  if ((open?.n ?? 0) >= TRADE_SLOTS) return pmError("FAILED");
  if (free) {
    if (cd.trades >= TRADE_FREE_PER_WINDOW) return pmError("FAILED");
    const openFree = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM pm_trades WHERE user_id = ? AND is_free_trade = 1").bind(user.id).first<{ n: number }>();
    if ((openFree?.n ?? 0) > 0) return pmError("FAILED");
  } else {
    const paid = await ctx.env.DB.prepare("UPDATE users SET coupons = coupons - ? WHERE id = ? AND coupons >= ?").bind(TRADE_PREMIUM_COST, user.id, TRADE_PREMIUM_COST).run();
    if (!paid.meta.changes) return pmError("FAILED");
    await challengeProgress(ctx.env, user.id, "SpendPremium", TRADE_PREMIUM_COST);
  }
  const id = "trade-" + randomId(12);
  const lock = await ctx.env.DB.prepare("UPDATE owned_mortys SET locked = 1 WHERE id = ? AND user_id = ? AND locked = 0").bind(ownedId, user.id).run();
  if (!lock.meta.changes) {
    if (!free) await ctx.env.DB.prepare("UPDATE users SET coupons = coupons + ? WHERE id = ?").bind(TRADE_PREMIUM_COST, user.id).run();
    return pmError("TRADE_MORTY_LOCKED");
  }
  const stmts = [ctx.env.DB.prepare("INSERT INTO pm_trades (id, user_id, owned_morty_id, request_morty_id, request_variant, is_free_trade, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, user.id, ownedId, wanted, variant, free ? 1 : 0, now())];
  await ctx.env.DB.batch(stmts);
  for (const f of await friendIds(ctx.env, user.id)) await queueEvent(ctx.env, f, "trade_request_submit", { trade_id: id, player_id: user.id });
  const after = await tradeCooldown(ctx.env, user.id);
  const coupons = await ctx.env.DB.prepare("SELECT coupons FROM users WHERE id = ?").bind(user.id).first<{ coupons: number }>();
  return json({
    trade: tradeDict({ id, user_id: user.id, owned_morty_id: ownedId, request_morty_id: wanted, request_variant: variant, is_free_trade: free ? 1 : 0 }),
    cooldown: { trades: after.trades, expiry: after.expiry },
    coupons: coupons?.coupons ?? 0,
  });
}

// POST /pm/trading/offer-morty {session_id, player_id, offered_morty_id, trade_request_id} ->
// TradeOfferCreateResponse {offer}. A friend's trade only; the Morty must be the species and variant asked for.
export async function tradingOfferMorty(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const tradeId = typeof b.trade_request_id === "string" ? b.trade_request_id : "";
  const ownedId = typeof b.offered_morty_id === "string" ? b.offered_morty_id : "";
  const t = await ctx.env.DB.prepare("SELECT id, user_id, owned_morty_id, request_morty_id, request_variant, is_free_trade FROM pm_trades WHERE id = ?").bind(tradeId).first<TradeRow>();
  if (!t || t.user_id === user.id || !(await friendIds(ctx.env, user.id)).includes(t.user_id)) return pmError("TRADE_NO_TRADE_EXISTS");
  const m = await ctx.env.DB.prepare("SELECT id, user_id, morty_id, data, locked, mp_locked FROM owned_mortys WHERE id = ?").bind(ownedId).first<{ id: string; user_id: string; morty_id: string; data: string; locked: number; mp_locked: number }>();
  if (!m) return pmError("TRADE_NO_SUCH_MORTY");
  if (m.user_id !== user.id) return pmError("TRADE_OFFER_MORTY_DOES_NOT_BELONG_TO_OFFERING_PLAYER");
  if (m.morty_id !== t.request_morty_id || (Number(safeJson(m.data).variant) || 0) !== t.request_variant) return pmError("TRADE_MORTY_NOT_MATCH_CRITERIA");
  if (m.locked || m.mp_locked || await inAnyDeck(ctx.env, user.id, ownedId)) return pmError("FAILED");
  const lock = await ctx.env.DB.prepare("UPDATE owned_mortys SET locked = 1 WHERE id = ? AND user_id = ? AND locked = 0").bind(ownedId, user.id).run();
  if (!lock.meta.changes) return pmError("FAILED");
  const id = "offer-" + randomId(12);
  await ctx.env.DB.prepare("INSERT INTO pm_trade_offers (id, trade_id, user_id, owned_morty_id, created_at) VALUES (?, ?, ?, ?, ?)").bind(id, tradeId, user.id, ownedId, now()).run();
  await queueEvent(ctx.env, t.user_id, "trade_offer_submit", { trade_id: tradeId, trade_offer_id: id, player_id: user.id });
  return json({ offer: { trade_offer_id: id, player_id: user.id, morty_offer_id: ownedId, trade_id: tradeId, request_user_name: user.username, offering_morty_id: m.morty_id, request_morty_id: t.request_morty_id } });
}

// POST /pm/trading/get-trades {session_id, player_id} -> TradeDataResponse: the trade requests of the player and
// their friends, the player's own offers and the offers on the player's requests, the Mortys in all of them (with
// their attacks), the player's last 20 completed trades and their free-trade cooldown.
export async function tradingGetTrades(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const ids = [user.id, ...(await friendIds(ctx.env, user.id))];
  const ph = ids.map(() => "?").join(",");
  const trades = (await ctx.env.DB.prepare(`SELECT id, user_id, owned_morty_id, request_morty_id, request_variant, is_free_trade FROM pm_trades WHERE user_id IN (${ph}) ORDER BY created_at`)
    .bind(...ids).all<TradeRow>()).results ?? [];
  const offers = (await ctx.env.DB.prepare(`SELECT o.id, o.trade_id, o.user_id, o.owned_morty_id, u.username, m.morty_id AS offering_morty_id, t.request_morty_id, t.user_id AS trade_user
      FROM pm_trade_offers o JOIN pm_trades t ON t.id = o.trade_id JOIN users u ON u.id = o.user_id LEFT JOIN owned_mortys m ON m.id = o.owned_morty_id
      WHERE o.user_id = ? OR t.user_id = ? ORDER BY o.created_at`).bind(user.id, user.id)
    .all<OfferRow & { username: string; offering_morty_id: string; request_morty_id: string; trade_user: string }>()).results ?? [];
  const mortyIds = [...new Set([...trades.map((t) => t.owned_morty_id), ...offers.map((o) => o.owned_morty_id)])];
  const mortys: Record<string, unknown>[] = [];
  const attacks: Record<string, unknown>[] = [];
  if (mortyIds.length) {
    const rows = (await ctx.env.DB.prepare(`SELECT id, morty_id, level, xp, data, locked, mp_locked FROM owned_mortys WHERE id IN (${mortyIds.map(() => "?").join(",")})`)
      .bind(...mortyIds).all<OwnedMortyRow>()).results ?? [];
    for (const r of rows) { const d = tradeMortyDict(r); mortys.push(d.morty); attacks.push(...d.attacks); }
  }
  const done = (await ctx.env.DB.prepare(`SELECT * FROM pm_trades_done WHERE request_user_id = ? OR offer_user_id = ? ORDER BY created_at DESC LIMIT 20`)
    .bind(user.id, user.id).all<Record<string, unknown>>()).results ?? [];
  const cd = await tradeCooldown(ctx.env, user.id);
  return json({
    trade_requests: trades.map(tradeDict),
    trade_offers: offers.map((o) => ({ trade_offer_id: o.id, player_id: o.user_id, morty_offer_id: o.owned_morty_id, trade_id: o.trade_id, request_user_name: o.username, offering_morty_id: o.offering_morty_id, request_morty_id: o.request_morty_id })),
    trade_mortys: mortys,
    trade_attacks: attacks,
    competed_trades: done.map((d) => ({ completed_trade_id: d.id, request_player_id: d.request_user_id, offer_player_id: d.offer_user_id, morty_request_id: d.morty_request_id, morty_offer_id: d.morty_offer_id, trade_offer_id: d.trade_offer_id, trade_request_id: d.trade_request_id, is_free_trade: !!d.is_free_trade })),
    player_cooldown_data: { trades: cd.trades, expiry: cd.expiry },
  });
}

// Ends a trade request: its offers' Mortys and its own are unlocked, the rows go.
async function closeTrade(env: Env, t: TradeRow, keepOfferId: string | null): Promise<void> {
  const offers = (await env.DB.prepare("SELECT id, user_id, owned_morty_id FROM pm_trade_offers WHERE trade_id = ?").bind(t.id).all<OfferRow>()).results ?? [];
  const stmts = [];
  for (const o of offers) {
    if (o.id === keepOfferId) continue;
    stmts.push(env.DB.prepare("UPDATE owned_mortys SET locked = 0 WHERE id = ? AND user_id = ?").bind(o.owned_morty_id, o.user_id));
  }
  stmts.push(env.DB.prepare("UPDATE owned_mortys SET locked = 0 WHERE id = ? AND user_id = ?").bind(t.owned_morty_id, t.user_id));
  stmts.push(env.DB.prepare("DELETE FROM pm_trades WHERE id = ?").bind(t.id));
  stmts.push(env.DB.prepare("DELETE FROM pm_trade_offers WHERE trade_id = ?").bind(t.id));
  // A free trade that's completed or cancelled starts its 24-hour cooldown.
  if (t.is_free_trade) stmts.push(env.DB.prepare(`INSERT INTO pm_trade_cooldowns (user_id, trades, window_start) VALUES (?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET trades = excluded.trades, window_start = excluded.window_start`).bind(t.user_id, TRADE_FREE_PER_WINDOW, now()));
  await env.DB.batch(stmts);
  for (const o of offers) if (o.id !== keepOfferId) await queueEvent(env, o.user_id, "trade_offer_rejected", { trade_id: t.id, trade_offer_id: o.id });
}

// POST /pm/trading/offer-response {session_id, trade_request_id, trade_offer_id, request_accepted}: the requester
// accepts (the two Mortys swap owners, leave both players' decks, the trade is recorded and its other offers are
// turned down) or declines one offer. eTradeOfferResponseError TRADE_NO_TRADE_EXISTS, TRADE_NO_OFFER_EXISTS.
export async function tradingOfferResponse(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const t = await ctx.env.DB.prepare("SELECT id, user_id, owned_morty_id, request_morty_id, request_variant, is_free_trade FROM pm_trades WHERE id = ? AND user_id = ?")
    .bind(String(b.trade_request_id ?? ""), user.id).first<TradeRow>();
  if (!t) return pmError("TRADE_NO_TRADE_EXISTS");
  const o = await ctx.env.DB.prepare("SELECT id, trade_id, user_id, owned_morty_id FROM pm_trade_offers WHERE id = ? AND trade_id = ?").bind(String(b.trade_offer_id ?? ""), t.id).first<OfferRow>();
  if (!o) return pmError("TRADE_NO_OFFER_EXISTS");
  if (!b.request_accepted) {
    await ctx.env.DB.batch([
      ctx.env.DB.prepare("UPDATE owned_mortys SET locked = 0 WHERE id = ? AND user_id = ?").bind(o.owned_morty_id, o.user_id),
      ctx.env.DB.prepare("DELETE FROM pm_trade_offers WHERE id = ?").bind(o.id),
    ]);
    await queueEvent(ctx.env, o.user_id, "trade_offer_rejected", { trade_id: t.id, trade_offer_id: o.id });
    return json({});
  }
  // The swap: each Morty changes owner (unlocked, out of every deck of its old owner).
  const dropFromDecks = async (userId: string, ownedId: string) => {
    const decks = (await ctx.env.DB.prepare("SELECT slot, morty_ids FROM decks WHERE user_id = ?").bind(userId).all<{ slot: number; morty_ids: string }>()).results ?? [];
    return decks.filter((d) => (safeJson(d.morty_ids, []) as string[]).includes(ownedId))
      .map((d) => ctx.env.DB.prepare("UPDATE decks SET morty_ids = ? WHERE user_id = ? AND slot = ?")
        .bind(JSON.stringify((safeJson(d.morty_ids, []) as string[]).filter((x) => x !== ownedId)), userId, d.slot));
  };
  await closeTrade(ctx.env, t, o.id);
  await ctx.env.DB.batch([
    ...(await dropFromDecks(t.user_id, t.owned_morty_id)),
    ...(await dropFromDecks(o.user_id, o.owned_morty_id)),
    ctx.env.DB.prepare("UPDATE owned_mortys SET user_id = ?, locked = 0 WHERE id = ? AND user_id = ?").bind(o.user_id, t.owned_morty_id, t.user_id),
    ctx.env.DB.prepare("UPDATE owned_mortys SET user_id = ?, locked = 0 WHERE id = ? AND user_id = ?").bind(t.user_id, o.owned_morty_id, o.user_id),
    ctx.env.DB.prepare(`INSERT INTO pm_trades_done (id, request_user_id, offer_user_id, morty_request_id, morty_offer_id, trade_offer_id, trade_request_id, is_free_trade, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind("done-" + randomId(12), t.user_id, o.user_id, t.owned_morty_id, o.owned_morty_id, o.id, t.id, t.is_free_trade, now()),
  ]);
  await queueEvent(ctx.env, o.user_id, "trade_offer_accepted", { trade_id: t.id, trade_offer_id: o.id });
  return json({});
}

// POST /pm/trading/cancel-trade {session_id, trade_id}: withdraws the player's trade request (offers turned down).
export async function tradingCancelTrade(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const t = await ctx.env.DB.prepare("SELECT id, user_id, owned_morty_id, request_morty_id, request_variant, is_free_trade FROM pm_trades WHERE id = ? AND user_id = ?")
    .bind(String(b.trade_id ?? ""), user.id).first<TradeRow>();
  if (!t) return pmError("FAILED");
  await closeTrade(ctx.env, t, null);
  return json({});
}

// POST /pm/trading/cancel-trade-offer {session_id, trade_offer_id}: withdraws the player's offer.
// eTradeOfferCancelError TRADE_NO_SUCH_OFFER.
export async function tradingCancelTradeOffer(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const o = await ctx.env.DB.prepare("SELECT id, trade_id, user_id, owned_morty_id FROM pm_trade_offers WHERE id = ? AND user_id = ?").bind(String(b.trade_offer_id ?? ""), user.id).first<OfferRow>();
  if (!o) return pmError("TRADE_NO_SUCH_OFFER");
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE owned_mortys SET locked = 0 WHERE id = ? AND user_id = ?").bind(o.owned_morty_id, user.id),
    ctx.env.DB.prepare("DELETE FROM pm_trade_offers WHERE id = ?").bind(o.id),
  ]);
  return json({});
}

// ---------------------------------------------------------------------------------------------------------------
// Challenges (NetworkPlayerAPI.GetChallenges / ClaimChallenge, MPChallengeData dicts). As in the original there are
// two boards: Daily Challenges (is_daily 1, a new set every UTC day) and Weekly Challenges (is_daily 0, a new set
// every Monday 00:00 UTC). Each player's set is drawn from the template pools below, seeded by player and period.
// The templates, targets and rewards are the ones seen in gameplay footage of the live game (Paindex24's series:
// e.g. "Morty Defeater: Win against 40 Wild Mortys in battle" -> Turbulent Juice Tube x2, "Master Trainer: Gain
// 20 Morty levels" -> 750, "Streaker: Win 50 trainer battles" -> Speed Mega Seed); a few targets the footage didn't
// show are the port's. A claimed challenge shows its cooldown until its board turns over. Instance ids are
// "<template>#<period>"; the cell takes the title and description from the tag (MPChallengeCell.KeyFor).
type ChallengeDef = { tag: string; target: number; rewardType: "COIN" | "COUPON" | "ITEM"; rewardId: string; amount: number };
const C = (tag: string, target: number, rewardType: ChallengeDef["rewardType"], rewardId: string, amount: number): ChallengeDef =>
  ({ tag, target, rewardType, rewardId, amount });
const DAILY_CHALLENGES: Record<string, ChallengeDef> = {
  ChallengeWildMorty: C("WildMorty", 5, "ITEM", "ItemSerum", 1),
  ChallengePvWMWin10: C("BattleWinPvWM", 10, "COIN", "", 250),
  ChallengePvWMWin20: C("BattleWinPvWM", 20, "ITEM", "ItemMrMeeseek", 2),
  ChallengeLevelMorty: C("MortyLevelUp", 20, "COIN", "", 750),
  ChallengePvWMCatch: C("BattleCatchPvWM", 5, "COIN", "", 750),
  ChallengeItemUseNumber3: C("UseItemNumber", 3, "ITEM", "ItemSerum", 1),
  ChallengeItemUseNumber4: C("UseItemNumber", 4, "ITEM", "ItemPlutonicRock", 1),
  ChallengeItemPurchaseNumber: C("PurchaseItemNumber", 3, "COIN", "", 200),
  ChallengeFightPit: C("BattleCompleteArena", 5, "COUPON", "", 1),
  ChallengeEvolveMorty: C("EvolveMorty", 1, "COIN", "", 500),
  ChallengeCraft: C("Craft", 2, "ITEM", "ItemSerum", 1),
  ChallengeFriend: C("FriendAdd", 1, "ITEM", "ItemGreatSerum", 2),
  ChallengePvFWin: C("BattleWinPvF", 1, "COIN", "", 250),
  ChallengePvPComplete: C("BattleCompletePvP", 3, "COIN", "", 150),
};
const WEEKLY_CHALLENGES: Record<string, ChallengeDef> = {
  ChallengeSpendGrind: C("SpendGrind", 5000, "COUPON", "", 2),
  ChallengeSpendPremium: C("SpendPremium", 15, "COUPON", "", 3),
  ChallengeSpendPremium40: C("SpendPremium", 40, "ITEM", "ItemGreatSerum", 2),
  ChallengePvWMWin40: C("BattleWinPvWM", 40, "ITEM", "ItemTurbulentJuiceTube", 2),
  ChallengePvPWin: C("BattleWinPvP", 50, "ITEM", "ItemMegaSeedSpeed", 1),
  ChallengePvPComplete50: C("BattleCompletePvP", 50, "ITEM", "ItemHalzinger", 3),
  ChallengeFightPitWin: C("BattleWinArena", 10, "ITEM", "ItemMegaSeedLevelUp", 3),
  ChallengeWildMorty75: C("WildMorty", 75, "COIN", "", 1000),
  ChallengeItemUseNumber40: C("UseItemNumber", 40, "ITEM", "ItemPurePlutonicRock", 2),
  ChallengeLevelPlayer: C("PlayerLevelUp", 5, "COIN", "", 1000),
};
const DAILY_CHALLENGE_COUNT = 5;
const WEEKLY_CHALLENGE_COUNT = 4;

type ChallengeSlot = { id: string; def: ChallengeDef; daily: boolean; ends: number };

// The board a player has at time t: a seeded pick from each pool (the same all period, different per player).
function challengeBoard(userId: string, t: number): ChallengeSlot[] {
  const day = Math.floor(t / 86400);
  const dayStart = day * 86400;
  const weekStart = (day - ((day + 3) % 7)) * 86400; // 1970-01-01 was a Thursday; weeks start on Monday
  const pick = (pool: Record<string, ChallengeDef>, count: number, seedKey: string, ends: number, daily: boolean): ChallengeSlot[] => {
    let h = 2166136261;
    for (const ch of seedKey) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    const next = () => { h = (Math.imul(h, 1664525) + 1013904223) >>> 0; return h / 4294967296; };
    const keys = Object.keys(pool);
    for (let i = keys.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [keys[i], keys[j]] = [keys[j], keys[i]]; }
    const out: ChallengeSlot[] = [];
    const tags = new Set<string>();
    for (const k of keys) {
      if (out.length >= count) break;
      if (tags.has(pool[k].tag)) continue; // one per tag on a board
      tags.add(pool[k].tag);
      out.push({ id: `${k}#${seedKey.slice(0, seedKey.indexOf(":"))}`, def: pool[k], daily, ends });
    }
    return out;
  };
  return [
    ...pick(DAILY_CHALLENGES, DAILY_CHALLENGE_COUNT, `d${day}:${userId}`, dayStart + 86400, true),
    ...pick(WEEKLY_CHALLENGES, WEEKLY_CHALLENGE_COUNT, `w${weekStart / 86400}:${userId}`, weekStart + 7 * 86400, false),
  ];
}

// Counts n towards every open challenge with this tag on the player's current boards (capped at its target;
// claimed ones wait for their board to turn over).
export async function challengeProgress(env: Env, userId: string, tag: string, n = 1): Promise<void> {
  if (n <= 0) return;
  const t = now();
  const defs = challengeBoard(userId, t).filter((s) => s.def.tag === tag);
  if (!defs.length) return;
  const before = (await env.DB.prepare(`SELECT challenge_id, progress, cooldown_until FROM pm_challenges WHERE user_id = ? AND challenge_id IN (${defs.map(() => "?").join(",")})`)
    .bind(userId, ...defs.map((s) => s.id)).all<{ challenge_id: string; progress: number; cooldown_until: number }>()).results ?? [];
  const prev = new Map(before.map((r) => [r.challenge_id, r]));
  // Reaching a target tells the client (NetworkPlayerAPI's challenge_complete event).
  const completes = defs.some((s) => {
    const r = prev.get(s.id);
    if (r && r.cooldown_until > t) return false;
    const was = r?.progress ?? 0;
    return was < s.def.target && was + n >= s.def.target;
  });
  const stmts = defs.map((s) =>
    env.DB.prepare(`INSERT INTO pm_challenges (user_id, challenge_id, progress, cooldown_until) VALUES (?, ?, MIN(?, ?), 0)
      ON CONFLICT (user_id, challenge_id) DO UPDATE SET progress = CASE WHEN cooldown_until > ? THEN progress ELSE MIN(?, progress + ?) END`)
      .bind(userId, s.id, n, s.def.target, t, s.def.target, n));
  await env.DB.batch(stmts);
  if (completes) await queueEvent(env, userId, "challenge_complete", {});
}

async function challengeDicts(env: Env, userId: string): Promise<Record<string, unknown>[]> {
  const t = now();
  const board = challengeBoard(userId, t);
  const rows = (await env.DB.prepare("SELECT challenge_id, progress, cooldown_until FROM pm_challenges WHERE user_id = ?").bind(userId)
    .all<{ challenge_id: string; progress: number; cooldown_until: number }>()).results ?? [];
  // Rows of boards that have turned over are dropped.
  const stale = rows.filter((r) => !board.some((s) => s.id === r.challenge_id)).map((r) => r.challenge_id);
  if (stale.length) await env.DB.prepare(`DELETE FROM pm_challenges WHERE user_id = ? AND challenge_id IN (${stale.map(() => "?").join(",")})`).bind(userId, ...stale).run();
  const byId = new Map(rows.map((r) => [r.challenge_id, r]));
  return board.map((s) => {
    const r = byId.get(s.id);
    const c = s.def;
    const cooling = !!r && r.cooldown_until > t;
    return { challenge_id: s.id, target: c.target, progress: cooling ? 0 : Math.min(c.target, r?.progress ?? 0), reward_type: c.rewardType,
      reward_id: c.rewardId, reward_amount: c.amount, cooldown_expires: cooling ? r!.cooldown_until : 0, is_daily: s.daily ? 1 : 0, tag: c.tag, tag_id: "",
      end_time: new Date(s.ends * 1000).toISOString() };
  });
}

// Whether any challenge is ready to claim (MPPlayerData's challenge_reward flag).
async function anyChallengeClaimable(env: Env, userId: string): Promise<boolean> {
  return (await challengeDicts(env, userId)).some((d) => (d.cooldown_expires as number) === 0 && (d.progress as number) >= (d.target as number));
}

// POST /pm/session/challenge/list {session_id} -> [MPChallengeData dicts].
export async function challengeList(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  return json(await challengeDicts(ctx.env, user.id));
}

// POST /pm/session/challenge/claim-reward {session_id, challenge_id} -> ClaimChallengesResponse {challenge_reward
// (another one is ready), challenge (the claimed one, now cooling down), reward (MPRewardData dict)}. eClaimChallengeError
// FAILED when it isn't on the player's board, isn't complete or was already claimed.
export async function challengeClaim(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const id = typeof b.challenge_id === "string" ? b.challenge_id : "";
  const t = now();
  const slot = challengeBoard(user.id, t).find((s) => s.id === id);
  if (!slot) return pmError("FAILED");
  const c = slot.def;
  // Claiming closes it until its board turns over, atomically, so a double tap can't claim twice.
  const done = await ctx.env.DB.prepare("UPDATE pm_challenges SET progress = 0, cooldown_until = ? WHERE user_id = ? AND challenge_id = ? AND progress >= ? AND cooldown_until <= ?")
    .bind(slot.ends, user.id, id, c.target, t).run();
  if (!done.meta.changes) return pmError("FAILED");
  let reward: Record<string, unknown>;
  if (c.rewardType === "ITEM") {
    reward = await grantItem(ctx.env, user.id, c.rewardId, c.amount);
  } else {
    const col = c.rewardType === "COIN" ? "coins" : "coupons";
    await ctx.env.DB.prepare(`UPDATE users SET ${col} = ${col} + ? WHERE id = ?`).bind(c.amount, user.id).run();
    const after = await ctx.env.DB.prepare(`SELECT ${col} AS n FROM users WHERE id = ?`).bind(user.id).first<{ n: number }>();
    reward = { type: c.rewardType, amount: c.amount, amount_received: c.amount, quantity: after?.n ?? 0 };
  }
  const list = await challengeDicts(ctx.env, user.id);
  return json({
    challenge_reward: list.some((d) => (d.cooldown_expires as number) === 0 && (d.progress as number) >= (d.target as number)),
    challenge: list.find((d) => d.challenge_id === id), reward,
  });
}

export const __challengeBoard = challengeBoard;

// ---------------------------------------------------------------------------------------------------------------
// Player vs player (NetworkBattleInviteAPI). POST /session/battle-invite/create {session_id, opponent_player_id,
// battle_type (PvP | PvF)} -> SendInviteResponse {battle_invite_id, battle_type, battle_invite_ttl, token}; the
// opponent gets battle_invite_received {battle_invite_id, battle_type, battle_invite_ttl, from_player (MPUserData),
// token}. /session/battle-invite/response {session_id, token, accept}: accepting queues battle_invite_accepted for
// the sender and battle_start for both; declining queues battle_invite_declined. /session/battle-invite/revoke
// {session_id, token}: the opponent gets battle_invite_revoked. The battle: each player sends /session/battle/move;
// once both moves are in (or the one switch a fainted Morty needs) the turn is resolved and both get
// battle_turn_result from their side. RUN forfeits. A player who doesn't move within PVP_MOVE_TIMEOUT of the other
// forfeits (checked when the other pings, readies or moves). The rules are the port's own, as for the other battles.

const INVITE_TTL = 20;
const PVP_MOVE_TIMEOUT = 90;

type PvpSide = { mortys: BMorty[]; active: number; pending: { type: string; owned_morty_id: string; move_id: string } | null; mustSwitch: boolean; waitingSince: number };
// carry: acts a player hasn't been sent yet (the other side's forced switch, sent with that player's next turn).
type PvpState = { sides: Record<string, PvpSide>; turn: number; over: boolean; carry?: Record<string, Record<string, unknown>[]> };

async function userCard(env: Env, userId: string): Promise<Record<string, unknown> | null> {
  const r = await env.DB.prepare("SELECT id, username, avatar_id, mp_xp FROM users WHERE id = ?").bind(userId).first<{ id: string; username: string; avatar_id: string; mp_xp: number }>();
  return r ? { player_id: r.id, username: r.username, player_avatar_id: r.avatar_id, level: levelForXp(r.mp_xp ?? 0).level, type: "PLAYER" } : null;
}

async function inPvp(env: Env, userId: string): Promise<boolean> {
  return !!(await env.DB.prepare("SELECT 1 AS ok FROM pm_pvp_battles WHERE user_a = ? OR user_b = ?").bind(userId, userId).first());
}

export async function battleInviteCreate(ctx: Ctx): Promise<Response> {
  const { user, b, sessionId } = await requireSession(ctx);
  const to = typeof b.opponent_player_id === "string" ? b.opponent_player_id : "";
  const type = b.battle_type === "PvF" ? "PvF" : "PvP";
  if (!to || to === user.id) return pmError("OPPONENT_PLAYER_ID_INVALID");
  const t = now();
  await ctx.env.DB.prepare("DELETE FROM pm_battle_invites WHERE expires_at <= ?").bind(t).run();
  if (await ctx.env.DB.prepare("SELECT 1 AS ok FROM pm_battle_invites WHERE from_user = ?").bind(user.id).first()) return pmError("SENT_INVITE_PENDING");
  const me = await ctx.env.DB.prepare("SELECT world_id FROM pm_sessions WHERE session_id = ?").bind(sessionId).first<{ world_id: string | null }>();
  const them = await ctx.env.DB.prepare("SELECT world_id, state FROM pm_sessions WHERE user_id = ? AND last_ping > ? ORDER BY last_ping DESC LIMIT 1")
    .bind(to, t - ROOM_ACTIVE).first<{ world_id: string | null; state: string | null }>();
  if (!them) return pmError("OPPONENT_SESSION_INVALID");
  // A friend can be challenged from anywhere; anyone else has to be in the same room.
  if (type === "PvP" && (!me?.world_id || them.world_id !== me.world_id)) return pmError("OPPONENT_SESSION_INVALID");
  if (type === "PvF" && !(await ctx.env.DB.prepare("SELECT 1 AS ok FROM pm_friends WHERE user_id = ? AND friend_id = ? AND status = 'accepted'").bind(user.id, to).first()))
    return pmError("OPPONENT_PLAYER_ID_INVALID");
  if (them.state === "BATTLE" || await inPvp(ctx.env, to)) return pmError("OPPONENT_STATE_INVALID");
  if (await inPvp(ctx.env, user.id)) return pmError("FAILED");
  if (!(await playerBattleMortys(ctx.env, user.id)).some((m) => m.hp > 0)) return pmError("FAILED");
  const from = await userCard(ctx.env, user.id);
  const id = randomId(16), token = randomId(24);
  await ctx.env.DB.prepare("INSERT INTO pm_battle_invites (id, token, from_user, to_user, battle_type, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, token, user.id, to, type, t + INVITE_TTL, t).run();
  await queueEvent(ctx.env, to, "battle_invite_received", { battle_invite_id: id, battle_type: type, battle_invite_ttl: INVITE_TTL, from_player: from, token });
  return json({ battle_invite_id: id, battle_type: type, battle_invite_ttl: INVITE_TTL, token });
}

export async function battleInviteRevoke(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const inv = await ctx.env.DB.prepare("SELECT id, to_user FROM pm_battle_invites WHERE token = ? AND from_user = ?").bind(String(b.token ?? ""), user.id).first<{ id: string; to_user: string }>();
  if (!inv) return pmError("TOKEN_INVALID");
  await ctx.env.DB.prepare("DELETE FROM pm_battle_invites WHERE id = ?").bind(inv.id).run();
  await queueEvent(ctx.env, inv.to_user, "battle_invite_revoked", { battle_invite_id: inv.id });
  return json({});
}

function pvpStart(id: string, type: string, me: Record<string, unknown>, mine: PvpSide, foe: Record<string, unknown>, theirs: PvpSide): Record<string, unknown> {
  return {
    battle_id: id, battle_type: type,
    player: { player_id: me.player_id, owned_morties: mine.mortys.map(bMortyDict), active_owned_morty: mine.mortys[mine.active].id, move_log: {} },
    opponent: { ...foe, owned_morties: theirs.mortys.map(bMortyDict), active_owned_morty: theirs.mortys[theirs.active].id },
    meta: {},
  };
}

export async function battleInviteResponse(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const inv = await ctx.env.DB.prepare("SELECT id, from_user, battle_type, expires_at FROM pm_battle_invites WHERE token = ? AND to_user = ?")
    .bind(String(b.token ?? ""), user.id).first<{ id: string; from_user: string; battle_type: string; expires_at: number }>();
  if (!inv) return pmError("TOKEN_INVALID");
  await ctx.env.DB.prepare("DELETE FROM pm_battle_invites WHERE id = ?").bind(inv.id).run();
  if (inv.expires_at <= now()) return pmError("TOKEN_EXPIRED");
  const accept = b.accept === true || b.accept === "true" || b.accept === 1;
  if (!accept) {
    await queueEvent(ctx.env, inv.from_user, "battle_invite_declined", { battle_invite_id: inv.id });
    return json({});
  }
  if (await inPvp(ctx.env, user.id) || await inPvp(ctx.env, inv.from_user)) return pmError("FAILED");
  const aM = await playerBattleMortys(ctx.env, inv.from_user), bM = await playerBattleMortys(ctx.env, user.id);
  if (!aM.some((m) => m.hp > 0) || !bM.some((m) => m.hp > 0)) {
    await queueEvent(ctx.env, inv.from_user, "battle_invite_declined", { battle_invite_id: inv.id });
    return pmError("FAILED");
  }
  const t = now();
  const side = (ms: BMorty[]): PvpSide => ({ mortys: ms, active: Math.max(0, ms.findIndex((m) => m.hp > 0)), pending: null, mustSwitch: false, waitingSince: t });
  const st: PvpState = { sides: { [inv.from_user]: side(aM), [user.id]: side(bM) }, turn: 0, over: false };
  const id = randomId(16);
  await ctx.env.DB.prepare("INSERT INTO pm_pvp_battles (id, user_a, user_b, type, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, inv.from_user, user.id, inv.battle_type, JSON.stringify(st), t, t).run();
  const cardA = (await userCard(ctx.env, inv.from_user))!, cardB = (await userCard(ctx.env, user.id))!;
  await queueEvent(ctx.env, inv.from_user, "battle_invite_accepted", { battle_invite_id: inv.id, battle_type: inv.battle_type, opponent: cardB });
  await queueEvent(ctx.env, inv.from_user, "battle_start", pvpStart(id, inv.battle_type, cardA, st.sides[inv.from_user], cardB, st.sides[user.id]));
  await queueEvent(ctx.env, user.id, "battle_start", pvpStart(id, inv.battle_type, cardB, st.sides[user.id], cardA, st.sides[inv.from_user]));
  // Everything else either player had pending is dropped.
  await ctx.env.DB.prepare("DELETE FROM pm_battle_invites WHERE from_user IN (?, ?) OR to_user IN (?, ?)").bind(user.id, inv.from_user, user.id, inv.from_user).run();
  return json({});
}

type PvpRow = { id: string; user_a: string; user_b: string; type: string; state: string; updated_at: number };

async function loadPvp(env: Env, userId: string, battleId?: unknown): Promise<{ row: PvpRow; st: PvpState } | null> {
  const row = battleId !== undefined
    ? await env.DB.prepare("SELECT * FROM pm_pvp_battles WHERE id = ? AND (user_a = ? OR user_b = ?)").bind(String(battleId ?? ""), userId, userId).first<PvpRow>()
    : await env.DB.prepare("SELECT * FROM pm_pvp_battles WHERE user_a = ? OR user_b = ? LIMIT 1").bind(userId, userId).first<PvpRow>();
  return row ? { row, st: JSON.parse(row.state) } : null;
}

// Gives a KO's XP to the winner's active Morty and the player (as the trainer battles do); returns the xp_datas entry.
async function koXp(env: Env, userId: string, me: BMorty, foe: BMorty, mult: number): Promise<Record<string, unknown>> {
  const xp = xpEarned(me, foe, mult === 1);
  me.xp += xp;
  const levelAtStart = me.level;
  gainEvs(me, foe.morty_id);
  levelUp(me);
  const before = levelForXp((await env.DB.prepare("SELECT mp_xp FROM users WHERE id = ?").bind(userId).first<{ mp_xp: number }>())?.mp_xp ?? 0).level;
  await env.DB.prepare("UPDATE users SET mp_xp = mp_xp + ? WHERE id = ?").bind(xp, userId).run();
  await challengeProgress(env, userId, "MortyLevelUp", me.level - levelAtStart);
  await challengeProgress(env, userId, "PlayerLevelUp", levelForXp((await env.DB.prepare("SELECT mp_xp FROM users WHERE id = ?").bind(userId).first<{ mp_xp: number }>())?.mp_xp ?? 0).level - before);
  return { owned_morty_id: me.id, xp_gained: xp, level: me.level, xp: me.xp };
}

// Resolves a turn once every move it needs is in (or a forfeit), queues both results and ends the battle if it's over.
async function pvpResolve(env: Env, row: PvpRow, st: PvpState, forfeit: string | null): Promise<void> {
  const [a, b] = [row.user_a, row.user_b];
  const rnd = Math.random;
  const acts: Record<string, unknown>[] = [];
  const outcome: Record<string, string> = { [a]: "CONTINUE", [b]: "CONTINUE" };
  const extra: Record<string, Record<string, unknown>> = { [a]: {}, [b]: {} };
  const other = (u: string) => (u === a ? b : a);
  const act = (u: string) => st.sides[u].mortys[st.sides[u].active];
  let recipients = [a, b];
  if (forfeit) {
    acts.push({ type: "RUN", attacker_player_id: forfeit, defender_player_id: other(forfeit), attacker_morty_datas: [bMortyDict(act(forfeit))], defender_morty_datas: [bMortyDict(act(other(forfeit)))] });
    outcome[forfeit] = "RUN";
    outcome[other(forfeit)] = "WIN";
  } else {
    const forced = [a, b].some((u) => st.sides[u].mustSwitch);
    const movers = forced ? [a, b].filter((u) => st.sides[u].mustSwitch) : [a, b];
    // A forced switch is answered to the switching player only; the other one (already choosing their next move)
    // sees it at the start of their next turn.
    if (forced) recipients = movers;
    // Switches go first.
    for (const u of movers) {
      const s = st.sides[u];
      if (s.pending?.type !== "SWITCH") continue;
      s.active = s.mortys.findIndex((m) => m.id === s.pending!.owned_morty_id);
      s.mustSwitch = false;
      acts.push({ type: "SWITCH", owned_morty_id: act(u).id, attacker_player_id: u, defender_player_id: other(u), attacker_morty_datas: [bMortyDict(act(u))], defender_morty_datas: [bMortyDict(act(other(u)))] });
      s.pending = null;
    }
    if (!forced) {
      const speed = (m: BMorty) => Math.trunc(m.spd * stageMul(m.stages.Speed ?? 0));
      const order = [a, b].filter((u) => st.sides[u].pending?.type === "ATTACK")
        .sort((x, y) => speed(act(y)) - speed(act(x)) || (rnd() < 0.5 ? -1 : 1));
      for (const u of order) {
        const att = act(u), def = act(other(u));
        const atk = st.sides[u].pending!.move_id;
        st.sides[u].pending = null;
        if (att.hp <= 0 || def.hp <= 0) continue;
        if (att.paralysed && rnd() < 0.2) {
          acts.push({ type: "PARALYSED", attack_id: atk, attacker_player_id: u, defender_player_id: other(u), attacker_morty_datas: [bMortyDict(att)], defender_morty_datas: [bMortyDict(def)] });
          continue;
        }
        acts.push(doAttack(att, def, atk, u, other(u), rnd));
      }
      for (const u of [a, b]) {
        const m = act(u);
        if (!m.poisoned || m.hp <= 0) continue;
        m.hp = Math.max(0, m.hp - Math.max(1, Math.trunc(m.max / 10)));
        acts.push({ type: "POISONED", attacker_player_id: u, defender_player_id: other(u), attacker_morty_datas: [bMortyDict(m)], defender_morty_datas: [] });
      }
      // KOs: the other side's active Morty gets the XP; a side with Mortys left has to switch, one without loses.
      for (const u of [a, b]) {
        if (act(u).hp > 0) continue;
        const winner = other(u);
        if (act(winner).hp > 0) extra[winner].xp_datas = [await koXp(env, winner, act(winner), act(u), 1.5)];
        if (st.sides[u].mortys.some((m) => m.hp > 0)) {
          st.sides[u].mustSwitch = true;
          outcome[u] = "FORCE_SWITCH";
        } else outcome[u] = "LOSE";
      }
      if (outcome[a] === "LOSE" || outcome[b] === "LOSE") {
        for (const u of [a, b]) if (outcome[u] !== "LOSE") outcome[u] = "WIN";
      }
    }
  }
  st.turn++;
  st.over = Object.values(outcome).some((o) => o === "WIN" || o === "LOSE" || o === "RUN");
  for (const u of [a, b]) st.sides[u].waitingSince = now();
  for (const u of [a, b]) await persistBattleMortys(env, u, st.sides[u].mortys);
  if (st.over) {
    await env.DB.prepare("DELETE FROM pm_pvp_battles WHERE id = ?").bind(row.id).run();
    for (const u of [a, b]) {
      const pvf = row.type === "PvF";
      if (outcome[u] !== "RUN") await challengeProgress(env, u, pvf ? "BattleCompletePvF" : "BattleCompletePvP");
      if (outcome[u] === "WIN") await challengeProgress(env, u, pvf ? "BattleWinPvF" : "BattleWinPvP");
    }
  }
  const carry = st.carry ?? {};
  for (const u of [a, b]) if (!recipients.includes(u)) carry[u] = [...(carry[u] ?? []), ...acts];
  st.carry = carry;
  for (const u of recipients) {
    const turnDatas = [...(carry[u] ?? []), ...acts];
    delete carry[u];
    await queueEvent(env, u, "battle_turn_result", {
      battle_id: row.id, outcome: outcome[u], battle_abandoned: !!forfeit && forfeit !== u, turn_datas: turnDatas,
      player_datas: { [u]: { ...extra[u], owned_morties: st.sides[u].mortys.map(bMortyDict) }, [other(u)]: { owned_morties: st.sides[other(u)].mortys.map(bMortyDict) } },
    });
  }
  if (!st.over) await env.DB.prepare("UPDATE pm_pvp_battles SET state = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(st), now(), row.id).run();
}

// The opponent of a player who has been waiting longer than PVP_MOVE_TIMEOUT for their move forfeits.
export async function pvpCheckTimeout(env: Env, userId: string): Promise<void> {
  const bt = await loadPvp(env, userId);
  if (!bt || bt.st.over) return;
  const foeId = bt.row.user_a === userId ? bt.row.user_b : bt.row.user_a;
  const mine = bt.st.sides[userId], foe = bt.st.sides[foeId];
  const theyOwe = foe.mustSwitch ? foe.pending?.type !== "SWITCH" : (!mine.mustSwitch && !!mine.pending && !foe.pending);
  if (theyOwe && now() - mine.waitingSince > PVP_MOVE_TIMEOUT) await pvpResolve(env, bt.row, bt.st, foeId);
}

async function pvpMove(ctx: Ctx, user: { id: string }, b: Record<string, unknown>, bt: { row: PvpRow; st: PvpState }): Promise<Response> {
  const { row, st } = bt;
  const me = st.sides[user.id];
  const type = String(b.type ?? "").toUpperCase();
  if (type === "RUN") {
    await pvpResolve(ctx.env, row, st, user.id);
    return json({});
  }
  const foeId = row.user_a === user.id ? row.user_b : row.user_a;
  const foe = st.sides[foeId];
  if (foe.mustSwitch && !me.mustSwitch && type !== "ATTACK" && type !== "SWITCH") return pmError("TYPE");
  if (type === "SWITCH") {
    const idx = me.mortys.findIndex((m) => m.id === b.owned_morty_id);
    if (idx < 0 || me.mortys[idx].hp <= 0 || idx === me.active) return pmError("MOVE_ID_OWNED_MORTY_INVALID");
  } else if (type === "ATTACK") {
    if (me.mustSwitch) return pmError("TYPE");
    const m = me.mortys[me.active];
    const moveId = String(b.move_id ?? "");
    const slot = m.attacks.find((x) => x.attack_id === moveId);
    const struggle = moveId === "AttackStruggle" && m.attacks.every((x) => x.pp === 0);
    if (!struggle && (!slot || slot.pp === 0)) return pmError("MOVE_ID_ATTACK_INVALID");
  } else {
    // Items stay out of player battles in the port.
    return pmError("TYPE");
  }
  me.pending = { type, owned_morty_id: String(b.owned_morty_id ?? ""), move_id: String(b.move_id ?? "") };
  me.waitingSince = now();
  const forced = me.mustSwitch || foe.mustSwitch;
  const ready = forced ? [me, foe].every((s) => !s.mustSwitch || s.pending?.type === "SWITCH") : !!foe.pending;
  if (ready) await pvpResolve(ctx.env, row, st, null);
  else await ctx.env.DB.prepare("UPDATE pm_pvp_battles SET state = ?, updated_at = ? WHERE id = ?").bind(JSON.stringify(st), now(), row.id).run();
  return json({});
}

// ---------------------------------------------------------------------------------------------------------------
// Avatars (MPSalesmanRickCustomizationState). POST /session/player-avatar/buy {session_id, player_avatar_id} ->
// BuyAvatarResponse {coins, coupons, result: {player_avatar_id}}: pays MP_AVATARS' price, owns it and wears it.
// /session/player-avatar/set-active {session_id, player_avatar_id}: wears an owned one -> {}.

async function ownedAvatars(env: Env, userId: string, worn: string | null): Promise<string[]> {
  const rows = (await env.DB.prepare("SELECT avatar_id FROM pm_owned_avatars WHERE user_id = ? ORDER BY created_at").bind(userId).all<{ avatar_id: string }>()).results ?? [];
  const ids = rows.map((r) => r.avatar_id);
  if (worn && !ids.includes(worn)) ids.unshift(worn);
  return ids;
}

function avatarArg(b: Record<string, unknown>): string | null {
  const id = typeof b.player_avatar_id === "string" ? b.player_avatar_id : "";
  return Object.prototype.hasOwnProperty.call(MP_AVATARS, id) ? id : null;
}

export async function avatarBuy(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const id = avatarArg(b);
  if (!id) return pmError("PLAYER_AVATAR_ID_INVALID");
  const [cost, currency] = MP_AVATARS[id];
  const owned = await ownedAvatars(ctx.env, user.id, user.avatar_id);
  if (!owned.includes(id) && cost < 0) return pmError("INVALID_PLAYER_AVATAR");
  if (!owned.includes(id) && cost > 0) {
    const col = currency === "coupons" ? "coupons" : "coins";
    const r = await ctx.env.DB.prepare(`UPDATE users SET ${col} = ${col} - ? WHERE id = ? AND ${col} >= ?`).bind(cost, user.id, cost).run();
    if (!r.meta.changes) return pmError(currency === "coupons" ? "INSUFFICIENT_COUPONS" : "INSUFFICIENT_COINS");
  }
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("INSERT OR IGNORE INTO pm_owned_avatars (user_id, avatar_id, created_at) VALUES (?, ?, ?)").bind(user.id, id, now()),
    ctx.env.DB.prepare("UPDATE users SET avatar_id = ? WHERE id = ?").bind(id, user.id),
  ]);
  const u = await ctx.env.DB.prepare("SELECT coins, coupons FROM users WHERE id = ?").bind(user.id).first<{ coins: number; coupons: number }>();
  return json({ coins: u?.coins ?? 0, coupons: u?.coupons ?? 0, result: { player_avatar_id: id } });
}

export async function avatarSetActive(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const id = avatarArg(b);
  if (!id) return pmError("PLAYER_AVATAR_ID_INVALID");
  if (!(await ownedAvatars(ctx.env, user.id, user.avatar_id)).includes(id)) return pmError("PLAYER_AVATAR_NOT_OWNED");
  await ctx.env.DB.prepare("UPDATE users SET avatar_id = ? WHERE id = ?").bind(id, user.id).run();
  return json({});
}

// ---------------------------------------------------------------------------------------------------------------
// The arena (NetworkArenaAPI / MPArenaModeInfoState), original protocol under /pm/arena/*. The rules are the port's
// own (the live server's balance config isn't in the game files): one event a week (Monday 00:00 UTC), ACTIVE until
// the last hour (GRACE_NO_NEW_BATTLES), then rewards from mpdata ArenaRewardsInfo by final rank. A battle costs one
// arena energy (users.arena_energy, regenerating like the web arena) or ARENA_PREMIUM_COST coupons, and is fought
// against another player's last arena team near your trophy count, or a bot team when there's none. A win is
// +ARENA_WIN trophies, a loss (or running) -ARENA_LOSE (not below 0).

const ARENA_WEEK = 7 * 86400;
const ARENA_GRACE = 3600;
const ARENA_WIN = 25;
const ARENA_LOSE = 10;
// A defence team that was attacked while its owner was away: it gives up ARENA_DEFENDER_LOSE when the attacker wins
// and earns ARENA_DEFENDER_WIN when the attacker loses ("While You Were Away / Your Defense Team Lost", seen in
// gameplay footage; the client works the defence change out from the score it last saw). Port values.
const ARENA_DEFENDER_LOSE = 10;
const ARENA_DEFENDER_WIN = 5;
// pocketmortys.net Fight Pits guide: 1 Isotope per fight (max 5, one back every 30 minutes), or 2 Club Rick coupons
// when out of Isotopes.
const ARENA_PREMIUM_COST = 2;
const ARENA_BOT_ID = "B0700000-0000-0000-0000-000000000001"; // MPArenaModeDefs.BOT_ID
const ARENA_BOT_MORTYS = ["MortyDefault", "MortyMcPicklemorty", "MortyCopper", "MortyGolden", "MortyHammerhead", "MortyRaisedByWolves", "MortyCronenberg", "MortyEvil"];

// Mondays 00:00 UTC (1970-01-05 was one).
function arenaWeekStart(t: number): number {
  const monday0 = 4 * 86400;
  return t - ((t - monday0) % ARENA_WEEK);
}

function arenaEventId(weekStart: number): string {
  return "ARENA_LIVE_EVENT_1_" + Math.floor(weekStart / 86400);
}

function arenaEventDict(env: Env, weekStart: number, t = now()): Record<string, unknown> {
  const end = weekStart + ARENA_WEEK;
  const phase = t >= end ? "ENDED" : t >= end - ARENA_GRACE ? "GRACE_NO_NEW_BATTLES" : "ACTIVE";
  const nextChange = phase === "ACTIVE" ? end - ARENA_GRACE : end;
  return {
    event_id: arenaEventId(weekStart), current_phase: phase,
    phase_time_remaining: Math.max(0, nextChange - t), reward_time_remaining: Math.max(0, end - t),
    data_time: new Date(t * 1000).toISOString(),
    starting_energy: setting(env, "ARENA_ENERGY_MAX"), max_regen_energy: setting(env, "ARENA_ENERGY_MAX"),
    energy_refill_time_minutes: setting(env, "ARENA_ENERGY_REGEN_MINUTES"),
    battle_energy_cost: 1, battle_premium_energy_cost: ARENA_PREMIUM_COST, maintenance: false,
  };
}

function weekStartOf(eventId: string): number | null {
  const m = /^ARENA_LIVE_EVENT_1_(\d+)$/.exec(eventId);
  return m ? Number(m[1]) * 86400 : null;
}

// MPArenaModeRewardsData.Parse reads rewards_name and (for items) sort_order from each bracket row.
function bracketsFor(rank: number | null) {
  return ARENA_REWARD_BRACKETS.map((r, i) => ({ ...r, rewards_name: "REWARDS_LIVE_1", sort_order: i }))
    .filter((r) => rank === null || (rank >= r.bracket_start && rank <= r.bracket_end));
}

async function arenaRank(env: Env, eventId: string, userId: string): Promise<number | null> {
  const me = await env.DB.prepare("SELECT score, updated_at FROM pm_arena_scores WHERE event_id = ? AND user_id = ?").bind(eventId, userId).first<{ score: number; updated_at: number }>();
  if (!me) return null;
  const ahead = await env.DB.prepare("SELECT COUNT(*) AS n FROM pm_arena_scores WHERE event_id = ? AND (score > ? OR (score = ? AND updated_at < ?))")
    .bind(eventId, me.score, me.score, me.updated_at).first<{ n: number }>();
  return (ahead?.n ?? 0) + 1;
}

// POST /pm/arena/events/list {session_id} -> MPArenaListResponse {events}
export async function arenaEventsList(ctx: Ctx): Promise<Response> {
  await requireSession(ctx);
  return json({ events: [arenaEventDict(ctx.env, arenaWeekStart(now()))] });
}

// POST /pm/arena/energy/fetch {session_id, event_id} -> ArenaEnergyResponse {energy_amount, energy_time (next point)}
export async function arenaEnergy(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const e = currentEnergy(ctx.env, user);
  return json({ energy_amount: e.energy, energy_time: new Date((now() + e.nextIn) * 1000).toISOString() });
}

// POST /pm/arena/scores/list {session_id, event_id, should_add_bots} -> ArenaLeaderboardResponse {id, results, ...}.
// Not having fought in the event is ARENA_UNREGISTERED_PLAYER_ERROR.
export async function arenaScores(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const eventId = String(b.event_id ?? "");
  const rows = (await ctx.env.DB.prepare(
    `SELECT s.user_id, s.score, s.team, u.username, u.avatar_id FROM pm_arena_scores s JOIN users u ON u.id = s.user_id
     WHERE s.event_id = ? ORDER BY s.score DESC, s.updated_at ASC LIMIT 50`).bind(eventId).all<{ user_id: string; score: number; team: string; username: string; avatar_id: string }>()).results ?? [];
  const myRank = await arenaRank(ctx.env, eventId, user.id);
  if (myRank === null) return pmError("ARENA_UNREGISTERED_PLAYER_ERROR");
  const entry = (r: { user_id: string; score: number; team: string; username: string; avatar_id: string }, rank: number) => ({
    rank_id: rank, username: r.username, avatar: r.avatar_id, score: r.score, is_player: r.user_id === user.id,
    team: (safeJson(r.team, []) as { morty_id: string; variant?: string }[]).map((m) => ({ id: m.morty_id, variant: m.variant ?? "Normal" })),
    shard_id: 0, target: 0, reward_rank: rank,
  });
  const results = rows.map((r, i) => entry(r, i + 1));
  if (myRank > rows.length) {
    const me = await ctx.env.DB.prepare(
      "SELECT s.user_id, s.score, s.team, u.username, u.avatar_id FROM pm_arena_scores s JOIN users u ON u.id = s.user_id WHERE s.event_id = ? AND s.user_id = ?")
      .bind(eventId, user.id).first<{ user_id: string; score: number; team: string; username: string; avatar_id: string }>();
    if (me) results.push(entry(me, myRank));
  }
  return json({ id: eventId, results, promotion_trophy_amount: 0, relegation_trophy_amount: 0 });
}

// POST /pm/arena/rewards/list {session_id, event_id} -> ArenaRewardsResponse {rewards: brackets}
export async function arenaRewardsList(ctx: Ctx): Promise<Response> {
  await requireSession(ctx);
  return json({ rewards: bracketsFor(null) });
}

// Ended events the player has an unclaimed score in.
async function arenaPending(env: Env, userId: string): Promise<{ eventId: string; rank: number; weekStart: number }[]> {
  const cur = arenaWeekStart(now());
  const rows = (await env.DB.prepare("SELECT event_id FROM pm_arena_scores WHERE user_id = ? AND claimed = 0").bind(userId).all<{ event_id: string }>()).results ?? [];
  const out = [];
  for (const r of rows) {
    const ws = weekStartOf(r.event_id);
    if (ws === null || ws >= cur) continue;
    const rank = await arenaRank(env, r.event_id, userId);
    if (rank !== null) out.push({ eventId: r.event_id, rank, weekStart: ws });
  }
  return out;
}

// POST /pm/arena/rewards/pending/list {session_id} -> ArenaPendingRewardsResponse {result: [{event_id, rank,
// event_data, rewards}]}; nothing pending is NO_REWARDS_PENDING.
export async function arenaPendingList(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const list = await arenaPending(ctx.env, user.id);
  if (!list.length) return pmError("NO_REWARDS_PENDING");
  return json({ result: list.map((p) => ({ event_id: p.eventId, rank: p.rank, event_data: arenaEventDict(ctx.env, p.weekStart), rewards: bracketsFor(p.rank) })) });
}

// POST /pm/arena/rewards/claim {session_id, event_id} -> ArenaPendingRewardsResponse {result: reward dicts (type, id,
// amount)}: the bracket for the final rank goes to the player (coins, items up to the bag limit).
export async function arenaClaim(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const eventId = String(b.event_id ?? "");
  const p = (await arenaPending(ctx.env, user.id)).find((x) => x.eventId === eventId);
  if (!p) {
    const done = await ctx.env.DB.prepare("SELECT claimed FROM pm_arena_scores WHERE event_id = ? AND user_id = ?").bind(eventId, user.id).first<{ claimed: number }>();
    return pmError(done?.claimed ? "ALREADY_CLAIMED" : "NO_REWARDS_PENDING");
  }
  const claimed = await ctx.env.DB.prepare("UPDATE pm_arena_scores SET claimed = 1 WHERE event_id = ? AND user_id = ? AND claimed = 0").bind(eventId, user.id).run();
  if (!claimed.meta.changes) return pmError("ALREADY_CLAIMED");
  const result: Record<string, unknown>[] = [];
  for (const r of bracketsFor(p.rank)) {
    if (r.base_type === "COIN") {
      await ctx.env.DB.prepare("UPDATE users SET coins = coins + ? WHERE id = ?").bind(r.base_quantity, user.id).run();
      result.push({ type: "COIN", id: "", amount: r.base_quantity, amount_received: r.base_quantity });
    } else if (r.base_type === "ITEM" && r.base_parameters?.ids?.[0]) {
      result.push(await grantItem(ctx.env, user.id, r.base_parameters.ids[0], r.base_quantity));
    }
  }
  return json({ result });
}

// POST /pm/arena/battle/bot {session_id, event_id, use_energy, is_tutorial} -> ArenaMatchmakingResponse; then
// battle_start (battle_type PvA, meta = MPArenaBattleMetaData). Ends in battleMove via arenaBattleOver.
export async function arenaBattle(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const t = now();
  const ws = arenaWeekStart(t);
  const eventId = arenaEventId(ws);
  if (String(b.event_id ?? eventId) !== eventId || arenaEventDict(ctx.env, ws, t).current_phase !== "ACTIVE") return pmError("ARENA_NOT_ACTIVE");
  const mine = await playerBattleMortys(ctx.env, user.id);
  if (!mine.some((m) => m.hp > 0)) return pmError("FAILED");
  const useEnergy = b.use_energy !== false && b.use_energy !== "false";
  const e = currentEnergy(ctx.env, user, t);
  if (useEnergy) {
    if (e.energy < 1) return pmError("NOT_ENOUGH_ENERGY");
    await ctx.env.DB.prepare("UPDATE users SET arena_energy = ?, energy_updated = ? WHERE id = ?").bind(e.energy - 1, e.energy >= setting(ctx.env, "ARENA_ENERGY_MAX") ? t : e.updated, user.id).run();
  } else {
    const paid = await ctx.env.DB.prepare("UPDATE users SET coupons = coupons - ? WHERE id = ? AND coupons >= ?").bind(ARENA_PREMIUM_COST, user.id, ARENA_PREMIUM_COST).run();
    if (!paid.meta.changes) return pmError("NOT_ENOUGH_COUPONS");
    await challengeProgress(ctx.env, user.id, "SpendPremium", ARENA_PREMIUM_COST);
  }
  // This player's team for others to fight, and their entry in the event.
  const team = mine.map((m) => ({ morty_id: m.morty_id, level: m.level, variant: m.variant === 1 ? "Shiny" : m.variant === 2 ? "Pulsing" : "Normal" }));
  await ctx.env.DB.prepare(
    `INSERT INTO pm_arena_scores (event_id, user_id, score, team, updated_at) VALUES (?, ?, 0, ?, ?)
     ON CONFLICT (event_id, user_id) DO UPDATE SET team = excluded.team`).bind(eventId, user.id, JSON.stringify(team), t).run();
  const my = await ctx.env.DB.prepare("SELECT score FROM pm_arena_scores WHERE event_id = ? AND user_id = ?").bind(eventId, user.id).first<{ score: number }>();
  const score = my?.score ?? 0;
  const opp = await ctx.env.DB.prepare(
    `SELECT s.user_id, s.score, s.team, u.username, u.avatar_id, u.mp_xp FROM pm_arena_scores s JOIN users u ON u.id = s.user_id
     WHERE s.event_id = ? AND s.user_id != ? AND s.team != '[]' ORDER BY ABS(s.score - ?) ASC, RANDOM() LIMIT 1`)
    .bind(eventId, user.id, score).first<{ user_id: string; score: number; team: string; username: string; avatar_id: string; mp_xp: number }>();
  const lv = Math.max(...mine.map((m) => m.level));
  let enemy: BMorty[];
  let opponent: Record<string, unknown>;
  let defenderScore = 0;
  if (opp) {
    enemy = (safeJson(opp.team, []) as { morty_id: string; level: number; variant?: string }[]).filter((m) => MP_MORTYS[m.morty_id])
      .map((m) => battleMorty("arenam-" + randomId(8), m.morty_id, m.level, 0, { variant: m.variant === "Shiny" ? 1 : m.variant === "Pulsing" ? 2 : 0 }, false));
    opponent = { player_id: opp.user_id, username: opp.username, player_avatar_id: opp.avatar_id, level: levelForXp(opp.mp_xp ?? 0).level, type: "USER" };
    defenderScore = opp.score;
  } else {
    const picks = [...ARENA_BOT_MORTYS].filter((id) => MP_MORTYS[id]).sort(() => Math.random() - 0.5).slice(0, Math.max(1, Math.min(5, mine.length)));
    enemy = picks.map((id) => battleMorty("arenam-" + randomId(8), id, Math.max(1, lv - 1 + Math.floor(Math.random() * 3)), 0, {}, false));
    opponent = { player_id: ARENA_BOT_ID, username: "Arena Bot", player_avatar_id: "AvatarRickDefault", level: levelForXp(0).level, type: "BOT" };
  }
  if (!enemy.length) enemy = [battleMorty("arenam-" + randomId(8), "MortyDefault", lv, 0, {}, false)];
  const st: BState = { player: mine, pActive: Math.max(0, mine.findIndex((m) => m.hp > 0)), enemy, eActive: 0, turn: 0, wildId: "arena:" + String(opponent.player_id), over: false };
  const id = randomId(16);
  await ctx.env.DB.prepare("INSERT INTO pm_battles (id, user_id, type, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, user.id, "PvA", JSON.stringify(st), t, t).run();
  const rank = (await arenaRank(ctx.env, eventId, user.id)) ?? 0;
  const energyLeft = useEnergy ? e.energy - 1 : e.energy;
  const meta = {
    event_id: eventId, shard_id: 0, target_trophy_count: 0, attacker_score: score, defender_score: defenderScore, used_energy: useEnergy,
    energy: energyLeft, attacker_win_delta: ARENA_WIN, attacker_lose_delta: ARENA_LOSE, defender_win_delta: opp ? ARENA_DEFENDER_WIN : 0, defender_lose_delta: opp ? ARENA_DEFENDER_LOSE : 0,
    elo_lose_if_run: ARENA_LOSE, attacker_rank: rank, found_opponent: !!opp,
  };
  await queueEvent(ctx.env, user.id, "battle_start", {
    battle_id: id, battle_type: "PvA",
    player: { player_id: user.id, owned_morties: mine.map(bMortyDict), active_owned_morty: mine[st.pActive].id, move_log: {} },
    opponent: { ...opponent, owned_morties: enemy.map(bMortyDict), active_owned_morty: enemy[0].id },
    meta,
  });
  return json({ event_id: eventId, shard_id: 0, target_trophy_count: 0, attacker_score: score, defender_score: defenderScore,
    found_opponent: !!opp, used_energy: useEnergy, energy: energyLeft, attacker_rank: rank });
}

// A finished PvA battle: trophies for the current event (a win +ARENA_WIN, a loss or running -ARENA_LOSE).
export async function arenaBattleOver(env: Env, userId: string, outcome: string, defenderId?: string): Promise<void> {
  const eventId = arenaEventId(arenaWeekStart(now()));
  const delta = outcome === "WIN" ? ARENA_WIN : -ARENA_LOSE;
  await env.DB.prepare("UPDATE pm_arena_scores SET score = MAX(0, score + ?), updated_at = ? WHERE event_id = ? AND user_id = ?")
    .bind(delta, now(), eventId, userId).run();
  if (defenderId && defenderId !== ARENA_BOT_ID && defenderId !== userId) {
    const d = outcome === "WIN" ? -ARENA_DEFENDER_LOSE : ARENA_DEFENDER_WIN;
    await env.DB.prepare("UPDATE pm_arena_scores SET score = MAX(0, score + ?) WHERE event_id = ? AND user_id = ?").bind(d, eventId, defenderId).run();
  }
  await challengeProgress(env, userId, "BattleCompleteArena");
  if (outcome === "WIN") await challengeProgress(env, userId, "BattleWinArena");
}

// ---------------------------------------------------------------------------------------------------------------
// Deck and storage slots (NetworkPlayerAPI), with the v2.40.2 data's rules (DeckSlotsConfigsInfo / MortySlotsDataInfo
// "MP"; v2.41.0 gave them away). /decks/slots/config and /morty/slots/config -> {config_data};
// /session/decks/slots/buy -> PlayerPurchaseDeckResponse {deck_slots, coupons}; /session/morty/slots/buy ->
// {morty_slots, coupons}; /session/morty/slots/ftue (10 Batteries, once) -> {morty_slots}.
const DECK_SLOTS = { config_id: "MP", starting_deck_slots: 3, max_deck_slots: 9, cost_additional_slot: 5 };
const MORTY_SLOTS = { config_id: "MP", starting_morty_slots: 350, max_morty_slots: 750, cost_additional_slot: 5, increment_slot_count: 100 };
const SLOTS_FTUE_ITEM = "ItemBattery";
const SLOTS_FTUE_COUNT = 10;

type SlotsRow = { decks_owned: number; morty_slots: number; slots_ftue: number };

// The player's slots (new players start with the config's), with a deck row for every owned slot.
async function playerSlots(env: Env, userId: string): Promise<SlotsRow> {
  let row = await env.DB.prepare("SELECT decks_owned, morty_slots, slots_ftue FROM pm_player_slots WHERE user_id = ?").bind(userId).first<SlotsRow>();
  if (!row) {
    row = { decks_owned: DECK_SLOTS.starting_deck_slots, morty_slots: MORTY_SLOTS.starting_morty_slots, slots_ftue: 0 };
    await env.DB.prepare("INSERT OR IGNORE INTO pm_player_slots (user_id, decks_owned, morty_slots, slots_ftue) VALUES (?, ?, ?, 0)")
      .bind(userId, row.decks_owned, row.morty_slots).run();
  }
  const have = (await env.DB.prepare("SELECT slot FROM decks WHERE user_id = ?").bind(userId).all<{ slot: number }>()).results ?? [];
  const missing = [];
  for (let i = 0; i < row.decks_owned; i++) if (!have.some((d) => d.slot === i)) missing.push(i);
  if (missing.length) await env.DB.batch(missing.map((i) => env.DB.prepare("INSERT INTO decks (user_id, slot, morty_ids, is_active) VALUES (?, ?, '[]', ?)").bind(userId, i, have.length === 0 && i === 0 ? 1 : 0)));
  return row;
}

export async function deckSlotsConfig(ctx: Ctx): Promise<Response> {
  await requireSession(ctx);
  return json({ config_data: DECK_SLOTS });
}

export async function mortySlotsConfig(ctx: Ctx): Promise<Response> {
  await requireSession(ctx);
  return json({ config_data: MORTY_SLOTS });
}

export async function buyDeckSlot(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const s = await playerSlots(ctx.env, user.id);
  if (s.decks_owned >= DECK_SLOTS.max_deck_slots) return pmError("MAX_DECK_SLOTS");
  const paid = await ctx.env.DB.prepare("UPDATE users SET coupons = coupons - ? WHERE id = ? AND coupons >= ?")
    .bind(DECK_SLOTS.cost_additional_slot, user.id, DECK_SLOTS.cost_additional_slot).run();
  if (!paid.meta.changes) return pmError("NOT_ENOUGH_COUPONS");
  await challengeProgress(ctx.env, user.id, "SpendPremium", DECK_SLOTS.cost_additional_slot);
  await ctx.env.DB.prepare("UPDATE pm_player_slots SET decks_owned = decks_owned + 1 WHERE user_id = ?").bind(user.id).run();
  const after = await playerSlots(ctx.env, user.id);
  const u = await ctx.env.DB.prepare("SELECT coupons FROM users WHERE id = ?").bind(user.id).first<{ coupons: number }>();
  return json({ deck_slots: after.decks_owned, coupons: u?.coupons ?? 0 });
}

export async function buyMortySlots(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const s = await playerSlots(ctx.env, user.id);
  if (s.morty_slots >= MORTY_SLOTS.max_morty_slots) return pmError("MAX_DECK_SLOTS");
  const paid = await ctx.env.DB.prepare("UPDATE users SET coupons = coupons - ? WHERE id = ? AND coupons >= ?")
    .bind(MORTY_SLOTS.cost_additional_slot, user.id, MORTY_SLOTS.cost_additional_slot).run();
  if (!paid.meta.changes) return pmError("NOT_ENOUGH_COUPONS");
  await challengeProgress(ctx.env, user.id, "SpendPremium", MORTY_SLOTS.cost_additional_slot);
  const slots = Math.min(MORTY_SLOTS.max_morty_slots, s.morty_slots + MORTY_SLOTS.increment_slot_count);
  await ctx.env.DB.prepare("UPDATE pm_player_slots SET morty_slots = ? WHERE user_id = ?").bind(slots, user.id).run();
  const u = await ctx.env.DB.prepare("SELECT coupons FROM users WHERE id = ?").bind(user.id).first<{ coupons: number }>();
  return json({ morty_slots: slots, coupons: u?.coupons ?? 0 });
}

export async function mortySlotsFtue(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const s = await playerSlots(ctx.env, user.id);
  if (s.slots_ftue) return pmError("ALREADY_COMPLETED_FTUE");
  const used = await ctx.env.DB.prepare("UPDATE pm_items SET quantity = quantity - ? WHERE user_id = ? AND item_id = ? AND quantity >= ?")
    .bind(SLOTS_FTUE_COUNT, user.id, SLOTS_FTUE_ITEM, SLOTS_FTUE_COUNT).run();
  if (!used.meta.changes) return pmError("NOT_ENOUGH_ITEMS");
  const slots = Math.min(MORTY_SLOTS.max_morty_slots, s.morty_slots + MORTY_SLOTS.increment_slot_count);
  await ctx.env.DB.prepare("UPDATE pm_player_slots SET morty_slots = ?, slots_ftue = 1 WHERE user_id = ?").bind(slots, user.id).run();
  return json({ morty_slots: slots });
}

// ---------------------------------------------------------------------------------------------------------------
// Dimensions. The original sold dimensions 2-7 for coupons (/session/dimensions/buy, PlayerPurchaseDimensionResponse);
// their prices aren't in the APK or any surviving source, so the port gives every dimension to everyone.
// The Anime (5), Anatomy Park (6) and Froopyland (7) first-visit tutorials (AnimeFTUEManager etc.) each give an
// avatar once (Project-Pocket-Mortys/NodeJS: AvatarFrank, AvatarDrXenonBloom, AvatarBethTheDestroyer).
const DIMENSION_FTUE_AVATARS: Record<string, string> = { "5": "AvatarFrank", "6": "AvatarDrXenonBloom", "7": "AvatarBethTheDestroyer" };

// POST /pm/session/dimensions/query -> PlayerPurchaseDimensionResponse {coupons, dimension_1_owned .. dimension_7_owned}
export async function dimensionsQuery(ctx: Ctx): Promise<Response> {
  const { user } = await requireSession(ctx);
  const out: Record<string, unknown> = { coupons: user.coupons ?? 0 };
  for (const w of WORLDS) out[`dimension_${w.world_id}_owned`] = true;
  return json(out);
}

function dimensionIdOf(b: Record<string, unknown>): string | null {
  const id = String(b.dimension_id ?? "");
  return WORLDS.some((w) => w.world_id === id) ? id : null;
}

// POST /pm/session/dimensions/check-if-dimension-ftue-rewards-dispensed {session_id, dimension_id}
//   -> PlayerCheckIfFTUERewardsDispensedResponse {hasFTUERewardsBeenDispensed}
export async function dimensionFtueCheck(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const dim = dimensionIdOf(b);
  if (!dim) return pmError("FAILED");
  const row = await ctx.env.DB.prepare("SELECT 1 AS x FROM pm_dimension_ftue WHERE user_id = ? AND dimension_id = ?").bind(user.id, dim).first();
  return json({ hasFTUERewardsBeenDispensed: !!row });
}

// POST /pm/session/dimensions/dispense-dimension-ftue-rewards {session_id, dimension_id}
//   -> PlayerDispenseFTUERewardsResponse {rewards: [{type, id, amount, player_avatar_id}]}; an empty list after the first time.
const AVATAR_DUPLICATE_COINS = 500;

export async function dimensionFtueDispense(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const dim = dimensionIdOf(b);
  if (!dim) return pmError("FAILED");
  const first = await ctx.env.DB.prepare("INSERT OR IGNORE INTO pm_dimension_ftue (user_id, dimension_id, created_at) VALUES (?, ?, ?)")
    .bind(user.id, dim, now()).run();
  const avatar = DIMENSION_FTUE_AVATARS[dim];
  if (!first.meta.changes || !avatar) return json({ rewards: [] });
  const added = await ctx.env.DB.prepare("INSERT OR IGNORE INTO pm_owned_avatars (user_id, avatar_id, created_at) VALUES (?, ?, ?)").bind(user.id, avatar, now()).run();
  if (!added.meta.changes) {
    // Already owned: 500 coins instead ("You already own the ... avatar! You received 500 Flurbos instead.", as a
    // challenge reward shows it in Paindex24's Anime video); MPRewardData reads it from the reward's substitute.
    await ctx.env.DB.prepare("UPDATE users SET coins = coins + ? WHERE id = ?").bind(AVATAR_DUPLICATE_COINS, user.id).run();
    return json({ rewards: [{ id: avatar, amount: 1, type: "AVATAR", player_avatar_id: avatar,
      substitute: { type: "COIN", amount: AVATAR_DUPLICATE_COINS, amount_received: AVATAR_DUPLICATE_COINS } }] });
  }
  return json({ rewards: [{ id: avatar, amount: 1, type: "AVATAR", player_avatar_id: avatar }] });
}

// POST /pm/session/dispense-item {session_id, item_id} -> PlayerDispenseFTUEItemResponse {item_id}: a tutorial hands out
// one item, once (eDispenseFTUEItemError ITEM_ALREADY_OWNED afterwards).
export async function dispenseFtueItem(ctx: Ctx): Promise<Response> {
  const { user, b } = await requireSession(ctx);
  const itemId = typeof b.item_id === "string" ? b.item_id : "";
  if (!/^Item[A-Za-z0-9]+$/.test(itemId)) return pmError("FAILED");
  const first = await ctx.env.DB.prepare("INSERT OR IGNORE INTO pm_ftue_items (user_id, item_id, created_at) VALUES (?, ?, ?)").bind(user.id, itemId, now()).run();
  if (!first.meta.changes) return pmError("ITEM_ALREADY_OWNED");
  await ctx.env.DB.prepare(`INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, ?, 1)
    ON CONFLICT(user_id, item_id) DO UPDATE SET quantity = quantity + 1`).bind(user.id, itemId).run();
  return json({ item_id: itemId });
}

// For the tests: the battle maths.
export const __battleMath = { statFor, xpEarned, stageMul, doAttack, battleMorty, elementMod };

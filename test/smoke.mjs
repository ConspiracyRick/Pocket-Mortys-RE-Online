// End-to-end smoke test: runs the compiled Worker in Node against an in-memory SQLite database that mimics the
// D1 API, applies the migrations, and walks through accounts, decks, arena, trading, raids and tournaments.
// Usage: tsc -p test/tsconfig.json && node test/smoke.mjs
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec("PRAGMA foreign_keys = ON"); // D1 enforces foreign keys
for (const f of readdirSync(new URL("../migrations", import.meta.url)).sort())
  sqlite.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));

// ---- D1 shim ----
class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.sql, a.map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : v))); }
  _run() {
    const s = sqlite.prepare(this.sql);
    if (/^\s*(SELECT|WITH)/i.test(this.sql)) return { results: s.all(...this.args), success: true, meta: { changes: 0 } };
    const r = s.run(...this.args);
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  }
  async first() { return this._run().results[0] ?? null; }
  async all() { return this._run(); }
  async run() { return this._run(); }
}
const DB = {
  prepare: (sql) => new Stmt(sql),
  async batch(stmts) {
    sqlite.exec("BEGIN");
    try { const out = stmts.map((s) => s._run()); sqlite.exec("COMMIT"); return out; }
    catch (e) { sqlite.exec("ROLLBACK"); throw e; }
  },
};
const env = { DB, SESSION_TTL: "2592000", ARENA_ENERGY_MAX: "5", ARENA_ENERGY_REGEN_MINUTES: "30", ADMIN_KEY: "test-admin" };
const worker = (await import(process.env.WORKER_MODULE ?? "../.test-build/src/index.js")).default;

async function call(method, path, bodyObj, token, extraHeaders = {}) {
  const headers = { "content-type": "application/json", ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await worker.fetch(new Request(`https://api.test${path}`, { method, headers, body: bodyObj ? JSON.stringify(bodyObj) : undefined }), env);
  const data = await res.json();
  return { status: res.status, ...data };
}
const post = (p, b, t, h) => call("POST", p, b ?? {}, t, h);
const get = (p, t) => call("GET", p, null, t);

let passed = 0;
const step = (name) => { passed++; console.log(`ok ${passed} - ${name}`); };

// health
assert.equal((await get("/health")).db, "up"); step("health");

// accounts
const a = await post("/user/register", { username: "rick_c137", password: "wubbalubba", platform: "windows" });
assert.equal(a.status, 201); assert.ok(a.token);
const b = await post("/user/register", { username: "morty_3ds", password: "aw-geez-rick", platform: "3ds" });
assert.equal(b.status, 201);
assert.equal((await post("/user/register", { username: "RICK_C137", password: "whatever123" })).error, "username_taken");
assert.equal((await post("/user/login", { username: "rick_c137", password: "nope" })).status, 401);
const login = await post("/user/login", { username: "rick_c137", password: "wubbalubba" });
assert.ok(login.token); step("register / login / duplicate / bad password");
const A = login.token, B = b.token;
assert.equal((await get("/session/state")).status, 401); step("auth required");

// mortys + decks
const upA = await post("/session/owned_morties/upload", { mortys: [
  { mortyId: "MortyDefault", level: 10, data: { attacks: ["AttackPunch"] } },
  { mortyId: "MortyCopper", level: 12 },
  { mortyId: "MortyGolden", level: 15 },
] }, A);
assert.equal(upA.ids.length, 3);
const upB = await post("/session/owned_morties/upload", { mortys: [
  { mortyId: "MortyHammerhead", level: 11 }, { mortyId: "MortyCopper", level: 20 },
] }, B);
assert.ok((await post("/session/deck/edit", { slot: 0, mortyIds: [upA.ids[0], upA.ids[1]], active: true }, A)).ok);
assert.ok((await post("/session/deck/edit", { slot: 0, mortyIds: [upB.ids[0]], active: true }, B)).ok);
assert.equal((await post("/session/deck/edit", { slot: 0, mortyIds: [upB.ids[0]] }, A)).error, "not_owned");
const st = await get("/session/state", A);
assert.equal(st.ownedMortys.length, 3); assert.deepEqual(st.decks[0].mortyIds, [upA.ids[0], upA.ids[1]]);
assert.ok((await post("/session/owned_morties/update", { id: upA.ids[1], level: 13, xp: 40, data: { json: "{}" } }, A)).ok);
assert.equal((await post("/session/owned_morties/update", { id: upB.ids[0], level: 13 }, A)).error, "not_found");
assert.equal((await get("/session/state", A)).ownedMortys[1].level, 13);
step("upload Mortys, edit decks, ownership check, update, state");

// arena
const en = await get("/arena/energy/fetch", A); assert.equal(en.energy, 5);
const match = await post("/arena/battle/find", {}, A);
assert.ok(match.matchId); assert.equal(match.isBot, false); assert.equal(match.opponent.username, "morty_3ds");
assert.equal(match.opponentDeck[0].mortyId, "MortyHammerhead");
const rep = await post("/arena/battle/report", { matchId: match.matchId, result: "win" }, A);
assert.equal(rep.ratingDelta, 16); assert.equal(rep.rating, 1016);
assert.equal((await post("/arena/battle/report", { matchId: match.matchId, result: "win" }, A)).error, "already_reported");
assert.equal((await get("/arena/energy/fetch", A)).energy, 4);
const board = await get("/arena/scores/list", A);
assert.equal(board.entries[0].username, "rick_c137"); assert.equal(board.me.rank, 1);
const pend = await get("/arena/rewards/pending/list", A); assert.equal(pend.rewards.length, 1);
const cl = await post("/arena/rewards/claim", {}, A); assert.equal(cl.coins, 50);
assert.equal((await post("/arena/rewards/claim", {}, A)).coins, 0);
step("arena matchmaking vs real deck, report once, Elo, leaderboard, rewards");
for (let i = 0; i < 4; i++) assert.ok((await post("/arena/battle/find", {}, A)).matchId);
assert.equal((await post("/arena/battle/find", {}, A)).error, "no_energy"); step("arena energy limit");

// trading
const offer = await post("/trading/offer/create", { ownedMortyId: upA.ids[2], wantedMortyId: "MortyCopper", minLevel: 15 }, A);
assert.ok(offer.offerId);
assert.equal((await post("/trading/offer/create", { ownedMortyId: upA.ids[0] }, A)).error, "in_deck");
const list = await get("/trading/offer/list?wantedMortyId=MortyCopper", B);
assert.equal(list.offers.length, 1); assert.equal(list.offers[0].offered.mortyId, "MortyGolden");
assert.equal((await post("/trading/offer/accept", { offerId: offer.offerId, ownedMortyId: upB.ids[0] }, B)).error, "not_wanted");
const acc = await post("/trading/offer/accept", { offerId: offer.offerId, ownedMortyId: upB.ids[1] }, B);
assert.ok(acc.ok);
const stA = await get("/session/state", A), stB = await get("/session/state", B);
assert.ok(stA.ownedMortys.some((m) => m.mortyId === "MortyCopper" && m.level === 20));
assert.ok(stB.ownedMortys.some((m) => m.mortyId === "MortyGolden"));
assert.ok(!stA.ownedMortys.some((m) => m.mortyId === "MortyGolden"));
assert.equal((await post("/trading/offer/accept", { offerId: offer.offerId, ownedMortyId: upB.ids[0] }, B)).status, 404);
step("trade offer create / browse / accept swaps owners / no double accept");

// raids
const t = Math.floor(Date.now() / 1000);
assert.equal((await post("/admin/raid/create", { bossMortyId: "MortyEvil", bossLevel: 50, maxHp: 6000, startsAt: t - 10, endsAt: t + 3600 })).status, 403);
const raid = await post("/admin/raid/create", { bossMortyId: "MortyEvil", bossLevel: 50, maxHp: 6000, startsAt: t - 10, endsAt: t + 3600 }, null, { "x-admin-key": "test-admin" });
assert.ok(raid.id);
const cur = await get("/raid/current", A); assert.equal(cur.raid.hp, 6000);
await post("/raid/attack", { raidId: raid.id, damage: 4000 }, A);
const hit = await post("/raid/attack", { raidId: raid.id, damage: 2500 }, B);
assert.equal(hit.raid.hp, 0); assert.equal(hit.raid.defeated, true);
const sb = await get(`/shard/scores?raidId=${raid.id}`, A);
assert.equal(sb.entries[0].username, "rick_c137");
const rc = await post("/raid/rewards/claim", { raidId: raid.id }, A);
assert.equal(rc.coupons, 1); assert.ok(rc.coins > 100);
assert.equal((await post("/raid/rewards/claim", { raidId: raid.id }, A)).error, "already_claimed");
step("raid create (admin only), shared HP, leaderboard, rewards once");

// tournaments
const ev = await post("/admin/event/create", { name: "Blips Cup", startsAt: t - 10, endsAt: t + 3600 }, null, { "x-admin-key": "test-admin" });
assert.ok(ev.id);
assert.equal((await get("/event/check", A)).active.length, 1);
sqlite.prepare("UPDATE users SET arena_energy = 5 WHERE username = 'morty_3ds'").run();
const mB = await post("/arena/battle/find", {}, B);
assert.equal((await post("/arena/battle/report", { matchId: mB.matchId, result: "win" }, B)).ok, true);
const br = await get(`/event/brackets?eventId=${ev.id}`, B);
assert.equal(br.entries[0].username, "morty_3ds"); assert.equal(br.entries[0].score, 3);
sqlite.prepare("UPDATE tournaments SET ends_at = ? WHERE id = ?").run(t - 1, ev.id);
const er = await get("/event/pendingRewards", B); assert.equal(er.rewards[0].rank, 1);
const ec = await post("/event/claimRewards", {}, B); assert.equal(ec.coins, 1000);
assert.equal((await post("/event/claimRewards", {}, B)).coins, 0);
step("tournament ladder fed by arena, standings, end-of-event rewards once");

// account deletion (B traded with A and was A's arena opponent, so the cascade + unlinking both matter)
assert.equal((await post("/user/delete", { password: "wrong-one" }, B)).error, "bad_credentials");
assert.ok((await post("/user/delete", { password: "aw-geez-rick" }, B)).ok);
assert.equal((await get("/session/state", B)).status, 401);
assert.equal((await post("/user/login", { username: "morty_3ds", password: "aw-geez-rick" })).status, 401);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM owned_mortys o JOIN users u ON u.id = o.user_id WHERE u.username = 'morty_3ds'").get().n, 0);
assert.ok((await get("/session/state", A)).ok);
step("delete account: password check, cascade, others unaffected");

// original-client protocol (/pm)
const pr = await post("/pm/user/register", { username: "squanchy_pm", player_avatar_ids: ["PlayerAvatarSquanchy"] });
assert.ok(pr.secret && pr.player_id); assert.equal(pr.player_avatar_id, "PlayerAvatarSquanchy");
assert.equal((await post("/pm/user/register", { username: "squanchy_pm", player_avatar_ids: [] })).error.code, "USERNAME_DUPLICATE");
assert.equal((await post("/pm/user/login", { secret: "x".repeat(40), consent_identifier: "" })).error.code, "SECRET_INVALID");
const pl = await post("/pm/user/login", { secret: pr.secret, consent_identifier: "" });
const sid = new URL(pl.session_url).searchParams.get("session_id"); assert.ok(sid);
const es = await worker.fetch(new Request(pl.session_url), env);
assert.equal(es.headers.get("content-type"), "text/event-stream");
const reader = es.body.getReader(); const first = new TextDecoder().decode((await reader.read()).value); await reader.cancel();
assert.match(first, /^event: session_start\ndata: /);
const start = JSON.parse(first.split("data: ")[1]); assert.equal(start.session_id, sid); assert.ok(start.ping_url.endsWith("/pm/session/ping"));
assert.equal((await post("/pm/session/ping", { session_id: sid })).status, 200);
assert.equal((await post("/pm/session/state", { session_id: sid, state: "WORLD" })).status, 200);
const pd = await post("/pm/session/player-details", { session_id: sid, include: [] });
assert.equal(pd.username, "squanchy_pm"); assert.equal(pd.decks.length, 3);
assert.deepEqual([pd.level, pd.xp, pd.xp_lower, pd.xp_upper, pd.active_deck_id, pd.decks_owned, pd.morty_slots], [1, 0, 0, 100, 0, 3, 350]);
assert.equal((await post("/pm/session/player-details", { session_id: "nope-nope-nope" })).error.code, "SESSION_NOT_FOUND");
assert.equal(start.worlds.length, 7); assert.equal(start.worlds[0].world_id, "1");
const jr = await post("/pm/session/join-room", { session_id: sid, world_id: "1" });
assert.equal(jr.world_id, "1"); assert.equal(jr.room_id, "world-1"); assert.deepEqual(jr.users, []);
assert.equal((await post("/pm/session/join-room", { session_id: sid, world_id: "99" })).error.code, "FAILED");
const lk = await post("/pm/user/link", {}, A); assert.ok(lk.secret);
const pl2 = await post("/pm/user/login", { secret: lk.secret, consent_identifier: "" }); assert.ok(pl2.session_url);
const sid2 = new URL(pl2.session_url).searchParams.get("session_id");
const jr2 = await post("/pm/session/join-room", { session_id: sid2, world_id: "1" });
assert.equal(jr2.users.length, 1); assert.equal(jr2.users[0].username, "squanchy_pm");
assert.equal((await post("/pm/session/position", { session_id: sid, x: 31, z: 35, direction: "LEFT" })).status, 200);
assert.equal((await post("/pm/session/position", { session_id: sid, x: 1.5, z: 2 })).error.code, "FAILED");
const ru = await post("/pm/session/room-users", { session_id: sid2 });
assert.equal(ru.world_id, "1"); assert.equal(ru.users.length, 1);
assert.deepEqual([ru.users[0].username, ru.users[0].x, ru.users[0].z, ru.users[0].direction], ["squanchy_pm", 31, 35, "LEFT"]);
assert.equal((await post("/pm/session/room-users", { session_id: sid })).users.length, 0); // sid2 has no position yet
const tk = await post("/pm/session/token", { session_id: sid }); assert.ok(tk.ok && tk.token);
assert.ok((await post("/session/deck/edit", { slot: 0, mortyIds: [], active: true }, tk.token)).ok); // the token works on the main API
assert.equal((await post("/pm/arena/unknown", {})).error.code, "NOT_IMPLEMENTED");
const hu = await post("/session/owned_morties/upload", { mortys: [{ mortyId: "MortyDefault", level: 5, data: { hp: 3, hp_stat: 40, is_poisoned: true, owned_attacks: [{ attack_id: "AttackPunch", pp: 0, pp_stat: 10 }] } }] }, tk.token);
assert.ok((await post("/session/deck/edit", { slot: 0, mortyIds: [hu.ids[0]], active: true }, tk.token)).ok);
const hl = await post("/pm/session/heal", { session_id: sid });
assert.equal(hl.streak, 0); assert.equal(hl.owned_morties.length, 1);
assert.deepEqual([hl.owned_morties[0].owned_morty_id, hl.owned_morties[0].hp, hl.owned_morties[0].is_poisoned, hl.owned_morties[0].owned_attacks[0].pp], [hu.ids[0], 40, false, 10]);
// prices from the v2.40.2 data: a Serum is 250 coins, a Shiny Potion 5 coupons
sqlite.prepare("UPDATE users SET coins = 600, coupons = 0 WHERE id = (SELECT user_id FROM pm_sessions WHERE session_id = ?)").run(sid);
const bi = await post("/pm/session/buy-item", { session_id: sid, item_id: "ItemSerum" });
assert.deepEqual(bi.result, { item_id: "ItemSerum", quantity: 1 }); assert.equal(bi.coins, 350);
assert.equal((await post("/pm/session/buy-item", { session_id: sid, item_id: "ItemMortyChip" })).error.code, "INSUFFICIENT_COINS");
assert.equal((await post("/pm/session/buy-item", { session_id: sid, item_id: "ItemShinyPotion" })).error.code, "INSUFFICIENT_COUPONS");
sqlite.prepare("UPDATE users SET coupons = 5 WHERE id = (SELECT user_id FROM pm_sessions WHERE session_id = ?)").run(sid);
assert.equal((await post("/pm/session/buy-item", { session_id: sid, item_id: "ItemSerum" })).result.quantity, 2);
assert.equal((await post("/pm/session/buy-item", { session_id: sid, item_id: "ItemPureSerum" })).error.code, "ITEM_ID_INVALID");
assert.equal((await post("/pm/session/buy-item", { session_id: sid, item_id: "ItemSensationalSerum" })).error.code, "PLAYER_LEVEL");
assert.equal((await post("/pm/session/use-shiny-potion", { session_id: sid })).error.code, "NOT_ENOUGH_SHINY_POTIONS");
const bsp = await post("/pm/session/buy-item", { session_id: sid, item_id: "ItemShinyPotion" });
assert.equal(bsp.result.quantity, 1); assert.equal(bsp.coupons, 0);
const sp = await post("/pm/session/use-shiny-potion", { session_id: sid });
assert.deepEqual([sp.quantity, sp.shiny_potion_active, sp.shiny_potion_item_id], [0, true, "ItemShinyPotion"]); assert.ok(Date.parse(sp.end_usage_time) > Date.now());
assert.equal((await post("/pm/session/use-shiny-potion", { session_id: sid })).error.code, "ALREADY_ACTIVE_SHINY_POTION");
const pd2 = await post("/pm/session/player-details", { session_id: sid });
assert.equal(pd2.owned_morties[0].hp, 40); assert.equal(pd2.streak, 0);
assert.deepEqual(pd2.owned_items, [{ item_id: "ItemSerum", quantity: 2 }]); assert.equal(pd2.play_shiny_potion.length, 1);
// Crafting: Battery + Fleeb -> Serum (ingredients go, the Serum count goes up; the bag limit stops it at 10).
const cuid = sqlite.prepare("SELECT user_id FROM pm_sessions WHERE session_id = ?").get(sid).user_id;
assert.equal((await post("/pm/session/recipe/use", { session_id: sid, recipe_id: "RecipeSerum" })).error.code, "RECIPE_ITEM_NOT_OWNED");
assert.equal((await post("/pm/session/recipe/use", { session_id: sid, recipe_id: "RecipeNope" })).error.code, "RECIPE_ID_INVALID");
sqlite.prepare("INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, 'ItemBattery', 2), (?, 'ItemFleeb', 1)").run(cuid, cuid);
const cr = await post("/pm/session/recipe/use", { session_id: sid, recipe_id: "RecipeSerum" });
assert.deepEqual(cr.result, { type: "ITEM", item_id: "ItemSerum", amount: 1, amount_received: 1, quantity: 3 });
assert.deepEqual(cr.owned_items.sort((a, b) => a.item_id.localeCompare(b.item_id)), [{ item_id: "ItemBattery", quantity: 1 }, { item_id: "ItemFleeb", quantity: 0 }]);
assert.equal((await post("/pm/session/recipe/use", { session_id: sid, recipe_id: "RecipeSerum" })).error.code, "RECIPE_ITEM_NOT_OWNED");
sqlite.prepare("UPDATE pm_items SET quantity = 10 WHERE user_id = ? AND item_id = 'ItemSerum'").run(cuid);
sqlite.prepare("UPDATE pm_items SET quantity = 1 WHERE user_id = ? AND item_id = 'ItemFleeb'").run(cuid);
assert.equal((await post("/pm/session/recipe/use", { session_id: sid, recipe_id: "RecipeSerum" })).error.code, "RECIPE_ITEM_RESULT_LIMIT");
sqlite.prepare("UPDATE pm_items SET quantity = 2 WHERE user_id = ? AND item_id = 'ItemSerum'").run(cuid);
sqlite.prepare("DELETE FROM pm_items WHERE user_id = ? AND item_id IN ('ItemBattery', 'ItemFleeb')").run(cuid);
// Challenges: a daily board and a weekly board, drawn per player and period; progress counts by tag, a completed
// one is claimed once and then waits for its board to turn over; bag overflow pays out in Flurbos.
{
  const { challengeProgress, __challengeBoard } = await import((process.env.WORKER_MODULE ?? "../.test-build/src/index.js").replace(/index\.js$/, "routes/pm.js"));
  const chl = Object.values(await post("/pm/session/challenge/list", { session_id: sid })).filter((c) => c && c.challenge_id);
  assert.equal(chl.filter((c) => c.is_daily === 1).length, 5, "five daily challenges");
  assert.equal(chl.filter((c) => c.is_daily === 0).length, 4, "four weekly challenges");
  assert.deepEqual(chl.map((c) => c.challenge_id), __challengeBoard(cuid, Math.floor(Date.now() / 1000)).map((s) => s.id), "the board is stable");
  assert.ok(chl.every((c) => typeof c.end_time === "string" && !isNaN(Date.parse(c.end_time))));
  const c0 = chl.find((c) => c.is_daily === 1);
  assert.equal((await post("/pm/session/challenge/claim-reward", { session_id: sid, challenge_id: c0.challenge_id })).error.code, "FAILED");
  sqlite.prepare("DELETE FROM pm_events WHERE user_id = ? AND event = 'challenge_complete'").run(cuid);
  await challengeProgress(env, cuid, c0.tag, c0.target - 1);
  await challengeProgress(env, cuid, c0.tag, 5);
  const n = sqlite.prepare("SELECT COUNT(*) AS n FROM pm_events WHERE user_id = ? AND event = 'challenge_complete'").get(cuid).n;
  assert.equal(n, 1, "challenge_complete queued once when the target is reached");
  if (c0.reward_type === "ITEM") sqlite.prepare("INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, ?, 10) ON CONFLICT (user_id, item_id) DO UPDATE SET quantity = 10").run(cuid, c0.reward_id);
  const claim = await post("/pm/session/challenge/claim-reward", { session_id: sid, challenge_id: c0.challenge_id });
  assert.ok(claim.reward, "claimed");
  if (c0.reward_type === "ITEM") {
    assert.equal(claim.reward.amount_received, 0, "the bag was full");
    assert.ok(claim.reward.substitute && claim.reward.substitute.type === "COIN" && claim.reward.substitute.amount_received > 0, "paid out in Flurbos");
  }
  assert.ok(claim.challenge.cooldown_expires > 0, "closed until the board turns over");
  assert.equal((await post("/pm/session/challenge/claim-reward", { session_id: sid, challenge_id: c0.challenge_id })).error.code, "FAILED");
  assert.equal((await post("/pm/session/challenge/claim-reward", { session_id: sid, challenge_id: "ChallengeCraft" })).error.code, "FAILED", "only board ids");
}
{
  // Battle maths follow the campaign code (MortyData.SetLevel, MortyDefs.ApplyDamage / GetXPEarned).
  const { __battleMath: M } = await import((process.env.WORKER_MODULE ?? "../.test-build/src/index.js").replace(/index\.js$/, "routes/pm.js"));
  // pocketmortys.net: Morty (45/45/45/40) at level 100 with 16 IVs: 232/127/127/117, with max EVs 358/253/253/243.
  assert.deepEqual([M.statFor(45, 100, true, 16, 0), M.statFor(45, 100, false, 16, 0), M.statFor(40, 100, false, 16, 0)], [232, 127, 117]);
  assert.deepEqual([M.statFor(45, 100, true, 16, 65535), M.statFor(45, 100, false, 16, 65535), M.statFor(40, 100, false, 16, 65535)], [358, 253, 243]);
  assert.equal(M.stageMul(1), 1.25); assert.equal(M.stageMul(-2), 4 / 6);
  assert.deepEqual([M.elementMod("Rock", "Scissors"), M.elementMod("Rock", "Paper")], [1.75, 0.75]);
  const a = M.battleMorty("t-a", "MortyScruffy", 10, 1000, {}, false), d = M.battleMorty("t-d", "MortyOld", 10, 1000, {}, false);
  // xp: base 43 x 10 / 7 = 61 from a wild Morty of the same level, x1.5 from a trainer, more when out-levelled.
  assert.equal(M.xpEarned(a, d, true), 61); assert.equal(M.xpEarned(a, d, false), 92);
  assert.equal(M.xpEarned({ ...a, level: 30 }, d, true), 12, "20% floor when far stronger");
  // Sneer (Attack -1) lowers the target's attack; Evade moves count.
  M.doAttack(a, d, "AttackSneer", "p1", "p2", () => 0);
  assert.equal(d.stages.Attack, -1, "a debuff lowers the target");
  M.doAttack(a, a, "AttackStrengthen", "p1", "p1", () => 0);
  assert.equal(a.stages.Evade, 1, "Evade stages apply");
}
{
  // Dimensions are all owned; the Anime/Anatomy Park/Froopyland first visit gives an avatar once.
  const q = await post("/pm/session/dimensions/query", { session_id: sid });
  assert.equal(q.dimension_7_owned, true);
  assert.equal((await post("/pm/session/dimensions/check-if-dimension-ftue-rewards-dispensed", { session_id: sid, dimension_id: "6" })).hasFTUERewardsBeenDispensed, false);
  const d6 = await post("/pm/session/dimensions/dispense-dimension-ftue-rewards", { session_id: sid, dimension_id: "6" });
  assert.deepEqual(Object.values(d6.rewards).map((r) => r.player_avatar_id), ["AvatarDrXenonBloom"]);
  assert.equal(Object.values((await post("/pm/session/dimensions/dispense-dimension-ftue-rewards", { session_id: sid, dimension_id: "6" })).rewards).length, 0, "only once");
  assert.equal((await post("/pm/session/dimensions/check-if-dimension-ftue-rewards-dispensed", { session_id: sid, dimension_id: "6" })).hasFTUERewardsBeenDispensed, true);
  assert.ok(sqlite.prepare("SELECT 1 FROM pm_owned_avatars WHERE user_id = ? AND avatar_id = 'AvatarDrXenonBloom'").get(cuid));
  assert.equal((await post("/pm/session/dispense-item", { session_id: sid, item_id: "ItemBattery" })).item_id, "ItemBattery");
  assert.equal((await post("/pm/session/dispense-item", { session_id: sid, item_id: "ItemBattery" })).error.code, "ITEM_ALREADY_OWNED");
  assert.equal((await post("/pm/trading/config", { session_id: sid })).premium_trade_cost, 3);
}
{
  // Wild spawns come from the dimension's own pool (pocketmortys.net/dimensions).
  const { pickWildMorty, MP_DIMENSIONS } = await import((process.env.WORKER_MODULE ?? "../.test-build/src/index.js").replace(/index\.js$/, "mpDimensions.js"));
  const park = new Set(MP_DIMENSIONS["6"].pools.flat());
  for (let i = 0; i < 200; i++) assert.ok(park.has(pickWildMorty("6")), "Anatomy Park spawns only its own Mortys");
  assert.equal(pickWildMorty("6", () => 0), "MortyFaceHoleMorty", "lowest roll is a common");
  assert.ok(MP_DIMENSIONS["6"].pools[3].includes(pickWildMorty("6", () => 0.999)), "highest roll is an exotic");
  assert.equal(pickWildMorty("99"), null);
}
{
  // Another completed challenge raises the player's challenge_reward flag.
  const { challengeProgress } = await import((process.env.WORKER_MODULE ?? "../.test-build/src/index.js").replace(/index\.js$/, "routes/pm.js"));
  const open = Object.values(await post("/pm/session/challenge/list", { session_id: sid })).filter((c) => c && c.challenge_id && !c.cooldown_expires);
  await challengeProgress(env, cuid, open[0].tag, open[0].target);
  assert.equal((await post("/pm/session/player-details", { session_id: sid })).challenge_reward, true);
}
sqlite.prepare("UPDATE pm_items SET quantity = 2 WHERE user_id = ? AND item_id = 'ItemSerum'").run(cuid);
// Morty Lab: a level-5 MortyDefault can only know AttackOutburst (level 1); a higher-level attack or someone else's Morty is refused.
sqlite.prepare("UPDATE users SET coupons = 0 WHERE id = ?").run(cuid);
assert.equal((await post("/pm/session/owned_morties/learn_attacks", { session_id: sid, owned_morties: [{ owned_morty_id: hu.ids[0], attack_ids: ["AttackOutburst"] }], morty_labs: true })).error.code, "MORTY_LABS_INVALID"); // no credit
sqlite.prepare("UPDATE users SET coupons = 2 WHERE id = ?").run(cuid);
const la = await post("/pm/session/owned_morties/learn_attacks", { session_id: sid, owned_morties: [{ owned_morty_id: hu.ids[0], attack_ids: ["AttackOutburst"] }], morty_labs: true });
assert.equal(la.coupons, 1); // one credit per save assert.deepEqual(la.owned_morties[0].owned_attacks.map((a) => [a.attack_id, a.position]), [["AttackOutburst", 0]]);
assert.equal((await post("/pm/session/owned_morties/learn_attacks", { session_id: sid, owned_morties: [{ owned_morty_id: hu.ids[0], attack_ids: ["AttackCry"] }], morty_labs: true })).error.code, "MORTY_LABS_INVALID");
assert.equal((await post("/pm/session/owned_morties/learn_attacks", { session_id: sid, owned_morties: [{ owned_morty_id: "nope", attack_ids: ["AttackOutburst"] }], morty_labs: true })).error.code, "OWNED_MORTIES_INVALID");
assert.equal((await post("/pm/session/use-item", { session_id: sid, owned_morty_id: hu.ids[0], item_id: "ItemSerum" })).error.code, "FAILED"); // full HP
assert.equal((await post("/pm/session/use-item", { session_id: sid, owned_morty_id: hu.ids[0], item_id: "ItemPoisonCure" })).error.code, "FAILED"); // none owned
const hu2 = await post("/session/owned_morties/upload", { mortys: [{ mortyId: "MortyDefault", level: 5, data: { hp: 5, hp_stat: 40 } }] }, tk.token);
const ui = await post("/pm/session/use-item", { session_id: sid, owned_morty_id: hu2.ids[0], item_id: "ItemSerum" });
assert.deepEqual([ui.is_success, ui.owned_morties[0].hp, ui.owned_items[0].quantity], [true, 25, 1]);
// lock + release (hu2 is outside the active deck, which holds hu)
const lk1 = await post("/pm/session/owned_morties/lock", { session_id: sid, owned_morty_id: hu2.ids[0], is_locked: true });
assert.equal(lk1.active_deck_id, 0); assert.deepEqual(lk1.decks[0].owned_morty_ids, [hu.ids[0]]);
assert.equal((await post("/pm/session/owned_morties/release-multiple", { session_id: sid, owned_morty_ids: [hu2.ids[0]] })).error.code, "FAILED"); // locked
assert.equal((await post("/pm/session/owned_morties/lock", { session_id: sid, owned_morty_id: "nope", is_locked: true })).error.code, "OWNED_MORTY_ID_INVALID");
assert.equal((await post("/pm/session/owned_morties/release-multiple", { session_id: sid, owned_morty_ids: [hu.ids[0]] })).error.code, "FAILED"); // last in the active deck
const pdl = await post("/pm/session/player-details", { session_id: sid });
assert.equal(pdl.owned_morties.find((m) => m.owned_morty_id === hu2.ids[0]).is_locked, true);
await post("/pm/session/owned_morties/lock", { session_id: sid, owned_morty_id: hu2.ids[0], is_locked: false });
assert.ok((await post("/pm/session/owned_morties/attempt-release-multiple", { session_id: sid, owned_morty_ids: [hu2.ids[0]] })).decks);
assert.ok((await post("/pm/session/owned_morties/release-multiple", { session_id: sid, owned_morty_ids: [hu2.ids[0]] })).decks);
// daycare Withdraw: deck 0 (holds hu) can be made active again; a deck the player doesn't own can't
const sa = await post("/pm/session/deck/set-active", { session_id: sid, deck_id: 0 });
assert.equal(sa.active_deck_id, 0);
assert.ok(Array.isArray(sa.decks));
assert.equal((await post("/pm/session/deck/set-active", { session_id: sid, deck_id: 7 })).error.code, "DECK_ID_INVALID");
assert.equal((await post("/pm/session/deck/set-active", { session_id: sid, deck_id: "x" })).error.code, "DECK_ID_INVALID");
// daycare deck editor: save deck 0 with hu; bad sizes / ids / decks are refused
const ed = await post("/pm/session/deck/edit", { session_id: sid, deck_id: 0, owned_morty_ids: [hu.ids[0]] });
assert.deepEqual(ed.decks.find((d) => d.deck_id === 0).owned_morty_ids, [hu.ids[0]]);
assert.equal((await post("/pm/session/deck/edit", { session_id: sid, deck_id: 0, owned_morty_ids: [] })).error.code, "OWNED_MORTY_IDS_LENGTH");
assert.equal((await post("/pm/session/deck/edit", { session_id: sid, deck_id: 0, owned_morty_ids: [hu.ids[0], hu.ids[0]] })).error.code, "OWNED_MORTY_IDS_INVALID");
assert.equal((await post("/pm/session/deck/edit", { session_id: sid, deck_id: 0, owned_morty_ids: ["nope"] })).error.code, "OWNED_MORTY_IDS_INVALID");
assert.equal((await post("/pm/session/deck/edit", { session_id: sid, deck_id: 9, owned_morty_ids: [hu.ids[0]] })).error.code, "DECK_ID_INVALID");
// daycare Combine: MortyScruffy needs 3 points and evolves into MortyUnkempt
const sc = await post("/session/owned_morties/upload", { mortys: [1, 2, 3, 4].map(() => ({ mortyId: "MortyScruffy", level: 4, data: { hp: 10, hp_stat: 10 } })) }, tk.token);
const ab1 = await post("/pm/session/owned_morties/absorb", { session_id: sid, owned_morty_id: sc.ids[0], absorb_owned_morty_ids: [sc.ids[1], sc.ids[2]] });
assert.equal(ab1.modified.evolution_points, 2);
assert.deepEqual(ab1.removed, [sc.ids[1], sc.ids[2]]);
assert.equal((await post("/pm/session/owned_morties/absorb", { session_id: sid, owned_morty_id: sc.ids[0], absorb_owned_morty_ids: [hu2.ids[0]] })).error.code, "ABSORB_OWNED_MORTY_IDS_INVALID"); // released earlier
assert.equal((await post("/pm/session/owned_morties/absorb", { session_id: sid, owned_morty_id: hu.ids[0], absorb_owned_morty_ids: [sc.ids[3]] })).error.code, "ABSORB_NO_EVOLUTION");
const ab2 = await post("/pm/session/owned_morties/absorb", { session_id: sid, owned_morty_id: sc.ids[0], absorb_owned_morty_ids: [sc.ids[3]] });
assert.equal(ab2.created.morty_id, "MortyUnkempt");
assert.ok(ab2.removed.includes(sc.ids[0]));
// multiplayer Blips & Chitz: the products load; a pull needs coupons; unknown products fail
const gi = await post("/pm/session/gacha/info", { session_id: sid });
assert.deepEqual(gi.gacha.map((g) => g.gacha_id), ["GachaMPProduct1", "GachaMPProduct2", "GachaMPProduct3"]);
assert.equal(gi.drop_rates.length, 3);
const gp = await post("/pm/session/gacha", { session_id: sid, gacha_id: "GachaMPProduct3" });
if (gp.error) assert.equal(gp.error.code, "INSUFFICIENT_COUPONS");
else { assert.equal(gp.result.filter((r) => r.type === "MORTY").length, 3); assert.equal(gp.result.filter((r) => r.type === "ITEM").reduce((a, r) => a + r.amount, 0), 2); }
assert.equal((await post("/pm/session/gacha", { session_id: sid, gacha_id: "nope" })).error.code, "FAILED");
// multiplayer battle against a wild Morty: battle_start -> ready -> timer -> moves until it ends
await post("/pm/session/battle/events", { session_id: sid });
// wild Mortys spawn on tiles players have walked on in the room
for (let x = 100; x < 110; x++) for (let z = 100; z < 105; z++) await post("/pm/session/position", { session_id: sid, x, z, direction: "UP" });
const wilds = (await post("/pm/session/room-users", { session_id: sid })).wild_morties;
assert.equal(wilds.length, 6);
assert.ok(wilds.every((w) => w.wild_morty_id.startsWith("wild-") && w.state === "WORLD"));
assert.equal((await post("/pm/session/room-users", { session_id: sid })).wild_morties.length, 6);
const wild = wilds[0];
assert.ok(!(await post("/pm/session/battle/wild_morty", { session_id: sid, wild_morty_id: wild.wild_morty_id })).error);
assert.equal((await post("/pm/session/battle/wild_morty", { session_id: sid2, wild_morty_id: wild.wild_morty_id })).error.code, "FAILED");
assert.equal((await post("/pm/session/room-users", { session_id: sid })).wild_morties.find((w) => w.wild_morty_id === wild.wild_morty_id).state, "BATTLE");
let bev = (await post("/pm/session/battle/events", { session_id: sid })).events;
assert.equal(bev[0].event, "battle_start");
const bs = bev[0].data;
assert.equal(bs.battle_type, "PvWM");
assert.equal(bs.opponent.wild_morty_id, wild.wild_morty_id);
assert.equal(bs.opponent.morty_id, wild.morty_id);
assert.ok(bs.player.owned_morties.length >= 1 && bs.opponent.owned_morties.length === 1);
assert.ok(!(await post("/pm/session/battle/ready", { session_id: sid, battle_id: bs.battle_id })).error);
bev = (await post("/pm/session/battle/events", { session_id: sid })).events;
assert.equal(bev[0].event, "battle_move_timer_started");
let active = bs.player.owned_morties.find((m) => m.owned_morty_id === bs.player.active_owned_morty);
let outcome = "CONTINUE";
for (let turn = 0; turn < 60 && ["CONTINUE", "FORCE_SWITCH"].includes(outcome); turn++) {
  const body = outcome === "FORCE_SWITCH"
    ? { session_id: sid, battle_id: bs.battle_id, type: "SWITCH", owned_morty_id: active.owned_morty_id }
    : { session_id: sid, battle_id: bs.battle_id, type: "ATTACK", owned_morty_id: active.owned_morty_id, move_id: (active.owned_attacks.find((a) => a.pp !== 0) ?? { attack_id: "AttackStruggle" }).attack_id };
  assert.ok(!(await post("/pm/session/battle/move", body)).error);
  const tr = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_turn_result").data;
  assert.ok(tr.turn_datas.length >= 1);
  outcome = tr.outcome;
  const mine = tr.player_datas[Object.keys(tr.player_datas)[0]].owned_morties;
  active = mine.find((m) => m.hp > 0) ?? active;
}
assert.ok(["WIN", "LOSE"].includes(outcome), outcome);
const after = (await post("/pm/session/room-users", { session_id: sid })).wild_morties.find((w) => w.wild_morty_id === wild.wild_morty_id);
if (outcome === "WIN") assert.equal(after, undefined); else assert.equal(after.state, "WORLD");
// items in battle: Mr. Meeseeks takes the wild Morty to 1 HP, then a Morty Chip can't miss
const uid = sqlite.prepare("SELECT user_id FROM pm_sessions WHERE session_id = ?").get(sid).user_id;
sqlite.prepare("UPDATE owned_mortys SET data = json_set(data, '$.hp', json_extract(data, '$.hp_stat')) WHERE user_id = ? AND json_extract(data, '$.hp_stat') IS NOT NULL").run(uid);
sqlite.prepare("INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, 'ItemMrMeeseek', 1), (?, 'ItemMortyChip', 2) ON CONFLICT (user_id, item_id) DO UPDATE SET quantity = excluded.quantity").run(uid, uid);
const owned0 = sqlite.prepare("SELECT COUNT(*) AS n FROM owned_mortys WHERE user_id = ?").get(uid).n;
const wild2 = (await post("/pm/session/room-users", { session_id: sid })).wild_morties.find((w) => w.state === "WORLD");
assert.ok(!(await post("/pm/session/battle/wild_morty", { session_id: sid, wild_morty_id: wild2.wild_morty_id })).error);
const bs2 = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_start").data;
const mv = (body) => post("/pm/session/battle/move", { session_id: sid, battle_id: bs2.battle_id, owned_morty_id: bs2.player.active_owned_morty, ...body });
assert.equal((await mv({ type: "ITEM", move_id: "ItemSerum" })).error.code, "ITEM_UNUSABLE"); // full HP
assert.equal((await mv({ type: "ITEM", move_id: "ItemPureSerum" })).error.code, "NO_ITEM");
assert.equal((await mv({ type: "ITEM", move_id: "ItemShinyPotion" })).error.code, "MOVE_ID_ITEM_INVALID");
assert.ok(!(await mv({ type: "ITEM", move_id: "ItemMrMeeseek" })).error);
let tr2 = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_turn_result").data;
assert.equal(tr2.turn_datas[0].type, "ITEM");
assert.equal(tr2.turn_datas[0].defender_morty_datas[0].hp, 1);
assert.deepEqual(tr2.player_datas[uid].owned_items, [{ item_id: "ItemMrMeeseek", quantity: 0 }]);
if (tr2.outcome === "CONTINUE") {
  assert.ok(!(await mv({ type: "ITEM", move_id: "ItemMortyChip" })).error);
  tr2 = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_turn_result").data;
  assert.equal(tr2.outcome, "CAUGHT");
  assert.equal(tr2.turn_datas.length, 1);
  assert.equal(tr2.turn_datas[0].success, true);
  assert.equal(tr2.player_datas[uid].rewards[0].type, "MORTY");
  assert.equal(tr2.player_datas[uid].rewards[0].morty_id, wild2.morty_id);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM owned_mortys WHERE user_id = ?").get(uid).n, owned0 + 1);
  assert.equal((await post("/pm/session/room-users", { session_id: sid })).wild_morties.find((w) => w.wild_morty_id === wild2.wild_morty_id), undefined);
}
// world emotes reach the others in the room
await post("/pm/session/battle/events", { session_id: sid2 });
assert.deepEqual(await post("/pm/session/emote/room", { session_id: sid, emote: "poop" }), { status: 200 });
await post("/pm/session/emote/room", { session_id: sid, emote: "nope" });
const em = (await post("/pm/session/battle/events", { session_id: sid2 })).events.filter((e) => e.event === "emote_room");
assert.equal(em.length, 1);
assert.equal(em[0].data.emote, "poop");
assert.equal(em[0].data.player_id, uid);
assert.equal((await post("/pm/session/battle/events", { session_id: sid })).events.filter((e) => e.event === "emote_room").length, 0);
// friends: search, request, accept, list (online), remove
const uid2 = sqlite.prepare("SELECT user_id FROM pm_sessions WHERE session_id = ?").get(sid2).user_id;
// player reports: kept once a day per player (no GitHub token in the test, so no issue)
assert.deepEqual(await post("/pm/session/player-flag", { session_id: sid, player_id: uid2, opponent_type: "USER" }), { status: 200 });
await post("/pm/session/player-flag", { session_id: sid, player_id: uid2, opponent_type: "USER" });
await post("/pm/session/player-flag", { session_id: sid, player_id: uid });
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM pm_player_reports").get().n, 1);
// Moving Mortys: today's event, a pass (coins), the Morty's spot, wrong dimension refused, a battle where it is
const mml = await post("/pm/moving-mortys/events/list", { player_id: uid });
assert.equal(mml.event_data.length, 1);
const mmEv = mml.event_data[0];
assert.ok(mmEv.event_id.startsWith("moving-mortys-")); assert.equal(mmEv.easy_mode.mode_id, "moving-mortys-easy");
assert.equal(mml.update_data, undefined);
if (mmEv.phase === "ACTIVE") {
  sqlite.prepare("UPDATE users SET coins = 0 WHERE id = ?").run(uid);
  assert.equal((await post("/pm/moving-mortys/purchase-pass", { session_id: sid, player_id: uid, event_id: mmEv.event_id, mode_id: "moving-mortys-easy" })).error.code, "NOT_ENOUGH_CURRENCY");
  assert.equal((await post("/pm/moving-mortys/purchase-pass", { session_id: sid, player_id: uid, event_id: mmEv.event_id, mode_id: "nope" })).error.code, "INVALID_MODE");
  sqlite.prepare("UPDATE users SET coins = 5000 WHERE id = ?").run(uid);
  const mmp = await post("/pm/moving-mortys/purchase-pass", { session_id: sid, player_id: uid, event_id: mmEv.event_id, mode_id: "moving-mortys-easy" });
  assert.equal(mmp.coins, 4000); assert.ok(mmp.update_data.dimension >= 1 && mmp.update_data.dimension <= 2);
  assert.equal((await post("/pm/moving-mortys/purchase-pass", { session_id: sid, player_id: uid, event_id: mmEv.event_id, mode_id: "moving-mortys-easy" })).error.code, "PLAYER_ALREADY_IN_EVENT");
  assert.deepEqual((await post("/pm/moving-mortys/events/list", { player_id: uid })).update_data.location, mmp.update_data.location);
  const wrong = String(mmp.update_data.dimension === 1 ? 2 : 1);
  sqlite.prepare("UPDATE pm_sessions SET world_id = ? WHERE session_id = ?").run(wrong, sid);
  assert.equal((await post("/pm/moving-mortys/battle", { session_id: sid, player_id: uid, event_id: mmEv.event_id })).error.code, "NOT_IN_CORRECT_DIMENSION");
  sqlite.prepare("UPDATE pm_sessions SET world_id = ?, pos_x = ?, pos_z = ? WHERE session_id = ?").run(String(mmp.update_data.dimension), mmp.update_data.location.x, mmp.update_data.location.z, sid);
  await post("/pm/session/battle/events", { session_id: sid });
  assert.ok(!(await post("/pm/moving-mortys/battle", { session_id: sid, player_id: uid, event_id: mmEv.event_id })).error);
  const mmStart = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_start").data;
  assert.equal(mmStart.battle_type, "PvMM"); assert.equal(mmStart.opponent.morty_id, mmEv.reward_morty_id);
  sqlite.prepare("DELETE FROM pm_battles WHERE id = ?").run(mmStart.battle_id);
  sqlite.prepare("UPDATE pm_sessions SET world_id = '1' WHERE session_id = ?").run(sid);
}
const name2 = sqlite.prepare("SELECT username FROM users WHERE id = ?").get(uid2).username;
assert.equal((await post("/pm/session/friend/search", { session_id: sid, username: "" })).error.code, "QUERY_INVALID");
assert.equal((await post("/pm/session/friend/search", { session_id: sid, username: "nobody_here_123" })).error.code, "FAILED");
const found = await post("/pm/session/friend/search", { session_id: sid, username: name2.toUpperCase() });
assert.equal(found.player_id, uid2); assert.equal(found.username, name2); assert.equal(typeof found.level, "number");
assert.ok(!(await post("/pm/session/friend/request", { session_id: sid, player_id: uid2 })).error);
assert.equal((await post("/pm/session/friend/request", { session_id: sid, player_id: uid2 })).error.code, "FRIEND_DUPLICATE");
assert.equal((await post("/pm/session/friend/request", { session_id: sid, player_id: uid })).error.code, "PLAYER_ID_INVALID");
let fl1 = await post("/pm/session/friend/list", { session_id: sid });
assert.equal(fl1.requests_sent.length, 1); assert.equal(fl1.friends.length, 0); assert.equal(fl1.limit_friends, 50);
let fl2 = await post("/pm/session/friend/list", { session_id: sid2 });
assert.equal(fl2.requests_received.length, 1); assert.equal(fl2.requests_received[0].player_id, uid);
assert.equal((await post("/pm/session/friend/response", { session_id: sid2, player_id: uid, approve: "yes" })).error.code, "APPROVE_INVALID");
assert.ok(!(await post("/pm/session/friend/response", { session_id: sid2, player_id: uid, approve: true })).error);
fl1 = await post("/pm/session/friend/list", { session_id: sid });
fl2 = await post("/pm/session/friend/list", { session_id: sid2 });
assert.equal(fl1.friends.length, 1); assert.equal(fl1.friends[0].player_id, uid2); assert.equal(fl1.friends[0].online, true);
assert.equal(fl1.requests_sent.length, 0); assert.equal(fl2.friends.length, 1); assert.equal(fl2.requests_received.length, 0);
assert.ok(!(await post("/pm/session/friend/remove", { session_id: sid2, player_id: uid })).error);
assert.equal((await post("/pm/session/friend/list", { session_id: sid })).friends.length, 0);
assert.equal((await post("/pm/session/friend/remove", { session_id: sid2, player_id: uid })).error.code, "PLAYER_ID_INVALID");
// a request both ways becomes a friendship; a declined one is gone
assert.ok(!(await post("/pm/session/friend/request", { session_id: sid2, player_id: uid })).error);
assert.ok(!(await post("/pm/session/friend/response", { session_id: sid, player_id: uid2, approve: false })).error);
assert.equal((await post("/pm/session/friend/list", { session_id: sid2 })).requests_sent.length, 0);
assert.ok(!(await post("/pm/session/friend/request", { session_id: sid2, player_id: uid })).error);
assert.ok(!(await post("/pm/session/friend/request", { session_id: sid, player_id: uid2 })).error);
assert.equal((await post("/pm/session/friend/list", { session_id: sid })).friends.length, 1);
// trading between friends: list a Morty for a species, the friend offers one, accept -> they swap owners
{
  const ins = sqlite.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES (?, ?, ?, 5, 125, ?, 0)");
  ins.run("tm-a", uid, "MortyDefault", JSON.stringify({ variant: 0, hp: 20, hp_stat: 20, owned_attacks: [{ attack_id: "AttackHit", pp: 10, pp_stat: 10 }] }));
  ins.run("tm-b", uid2, "MortyDefault", JSON.stringify({ variant: 0 }));
  ins.run("tm-c", uid2, "MortyDefault", JSON.stringify({ variant: 1 }));
  const cfg = await post("/pm/trading/config", { session_id: sid });
  assert.equal(cfg.max_trades, 3);
  sqlite.prepare("UPDATE users SET coupons = 10 WHERE id = ?").run(uid);
  assert.equal((await post("/pm/trading/request-morty", { session_id: sid, player_id: uid, owned_morty_id: "tm-b", requested_morty_id: "MortyDefault", request_variant: 0, is_free_trade: true })).error.code, "TRADE_REQUEST_MORTY_DOES_NOT_BELONG_TO_PLAYER");
  const tr = await post("/pm/trading/request-morty", { session_id: sid, player_id: uid, owned_morty_id: "tm-a", requested_morty_id: "MortyDefault", request_variant: 0, is_free_trade: true });
  assert.equal(tr.trade.morty_trade_id, "tm-a"); assert.equal(tr.cooldown.trades, 0); // the cooldown starts when it closes
  assert.equal((await post("/pm/trading/request-morty", { session_id: sid, player_id: uid, owned_morty_id: "tm-a", requested_morty_id: "MortyDefault", request_variant: 0, is_free_trade: true })).error.code, "TRADE_MORTY_LOCKED");
  const td2 = await post("/pm/trading/get-trades", { session_id: sid2, player_id: uid2 });
  assert.equal(td2.trade_requests.length, 1); assert.ok(td2.trade_mortys.some((m) => m.net_id === "tm-a"));
  assert.equal((await post("/pm/trading/offer-morty", { session_id: sid2, player_id: uid2, offered_morty_id: "tm-c", trade_request_id: tr.trade.trade_id })).error.code, "TRADE_MORTY_NOT_MATCH_CRITERIA");
  const of = await post("/pm/trading/offer-morty", { session_id: sid2, player_id: uid2, offered_morty_id: "tm-b", trade_request_id: tr.trade.trade_id });
  assert.equal(of.offer.morty_offer_id, "tm-b");
  const td1 = await post("/pm/trading/get-trades", { session_id: sid, player_id: uid });
  assert.equal(td1.trade_offers.length, 1); assert.equal(td1.trade_offers[0].request_user_name, name2);
  assert.ok(!(await post("/pm/trading/offer-response", { session_id: sid, trade_request_id: tr.trade.trade_id, trade_offer_id: of.offer.trade_offer_id, request_accepted: true })).error);
  assert.equal(sqlite.prepare("SELECT user_id FROM owned_mortys WHERE id = 'tm-a'").get().user_id, uid2);
  assert.equal(sqlite.prepare("SELECT user_id FROM owned_mortys WHERE id = 'tm-b'").get().user_id, uid);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM owned_mortys WHERE locked = 1 AND id IN ('tm-a','tm-b')").get().n, 0);
  const after = await post("/pm/trading/get-trades", { session_id: sid, player_id: uid });
  assert.equal(after.trade_requests.length, 0); assert.equal(after.competed_trades.length, 1);
  assert.equal(after.player_cooldown_data.trades, 1); assert.ok(Date.parse(after.player_cooldown_data.expiry) > Date.now() + 23 * 3600e3); // 24 h from the close
  // cancel: the listed Morty is unlocked again
  // the free trade closed, so it's cooling down; a premium one costs coupons
  assert.equal((await post("/pm/trading/request-morty", { session_id: sid, player_id: uid, owned_morty_id: "tm-b", requested_morty_id: "MortyDefault", request_variant: 1, is_free_trade: true })).error.code, "FAILED");
  const tr2 = await post("/pm/trading/request-morty", { session_id: sid, player_id: uid, owned_morty_id: "tm-b", requested_morty_id: "MortyDefault", request_variant: 1, is_free_trade: false });
  assert.equal(tr2.coupons, 7); // 10 - the 3-coupon premium trade
  assert.ok(!(await post("/pm/trading/cancel-trade", { session_id: sid, trade_id: tr2.trade.trade_id })).error);
  assert.equal(sqlite.prepare("SELECT locked FROM owned_mortys WHERE id = 'tm-b'").get().locked, 0);
  assert.equal((await post("/pm/trading/cancel-trade-offer", { session_id: sid2, trade_offer_id: "nope" })).error.code, "TRADE_NO_SUCH_OFFER");
}
// bot trainers: in the room, battle until one side is out, the bot leaves when beaten
sqlite.prepare("UPDATE owned_mortys SET data = json_set(data, '$.hp', json_extract(data, '$.hp_stat')) WHERE user_id = ? AND json_extract(data, '$.hp_stat') IS NOT NULL").run(uid);
const bots = (await post("/pm/session/room-users", { session_id: sid })).bots;
assert.equal(bots.length, 2);
assert.ok(bots.every((b) => b.player_id.startsWith("bot-") && b.type === "BOT" && b.username && b.player_avatar_id && b.state === "WORLD"));
const bot = bots[0];
assert.equal((await post("/pm/session/battle/bot", { session_id: sid, player_id: "bot-nope" })).error.code, "FAILED");
assert.ok(!(await post("/pm/session/battle/bot", { session_id: sid, player_id: bot.player_id })).error);
assert.equal((await post("/pm/session/battle/bot", { session_id: sid2, player_id: bot.player_id })).error.code, "FAILED");
const bs3 = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_start").data;
assert.equal(bs3.battle_type, "PvB");
assert.equal(bs3.opponent.player_id, bot.player_id);
assert.equal(bs3.opponent.username, bot.username);
const botTeam = bs3.opponent.owned_morties.length;
assert.ok(botTeam >= 1 && botTeam <= 3);
assert.equal((await post("/pm/session/battle/move", { session_id: sid, battle_id: bs3.battle_id, type: "RUN" })).error.code, "TYPE");
let act3 = bs3.player.owned_morties.find((m) => m.owned_morty_id === bs3.player.active_owned_morty);
let out3 = "CONTINUE", foeSwitches = 0;
for (let turn = 0; turn < 150 && ["CONTINUE", "FORCE_SWITCH"].includes(out3); turn++) {
  const body = out3 === "FORCE_SWITCH"
    ? { session_id: sid, battle_id: bs3.battle_id, type: "SWITCH", owned_morty_id: act3.owned_morty_id }
    : { session_id: sid, battle_id: bs3.battle_id, type: "ATTACK", owned_morty_id: act3.owned_morty_id, move_id: (act3.owned_attacks.find((a) => a.pp !== 0) ?? { attack_id: "AttackStruggle" }).attack_id };
  const r = await post("/pm/session/battle/move", body);
  assert.ok(!r.error, JSON.stringify(r));
  const tr = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_turn_result").data;
  foeSwitches += tr.turn_datas.filter((a) => a.type === "SWITCH" && a.attacker_player_id === bot.player_id).length;
  out3 = tr.outcome;
  const mine = tr.player_datas[uid].owned_morties;
  act3 = mine.find((m) => m.hp > 0 && m.owned_attacks.some((a) => a.pp !== 0)) ?? mine.find((m) => m.hp > 0) ?? act3;
}
assert.ok(["WIN", "LOSE"].includes(out3), out3);
if (out3 === "WIN") assert.equal(foeSwitches, botTeam - 1);
const botAfter = (await post("/pm/session/room-users", { session_id: sid })).bots.find((b) => b.player_id === bot.player_id);
if (out3 === "WIN") assert.equal(botAfter, undefined); else assert.equal(botAfter.state, "WORLD");
assert.equal((await post("/pm/session/battle/move", { session_id: sid, battle_id: bs.battle_id, type: "RUN" })).error.code, "BATTLE_ID_INVALID");
assert.equal((await post("/pm/session/player-details", { session_id: sid })).owned_morties.some((m) => m.owned_morty_id === hu2.ids[0]), false);
// player vs player: invite, decline, revoke, accept -> battle_start for both, simultaneous moves, forfeit
{
  const ev = async (sess) => (await post("/pm/session/battle/events", { session_id: sess })).events;
  await ev(sid); await ev(sid2);
  sqlite.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES ('pvp-m2', ?, 'MortyDefault', 5, 125, '{}', 0)").run(uid2);
  sqlite.prepare("UPDATE decks SET morty_ids = '[\"pvp-m2\"]' WHERE user_id = ? AND is_active = 1").run(uid2);
  const deck1 = sqlite.prepare("SELECT morty_ids FROM decks WHERE user_id = ? AND is_active = 1").get(cuid).morty_ids;
  sqlite.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES ('pvp-m1', ?, 'MortyDefault', 5, 125, '{}', 0)").run(cuid);
  sqlite.prepare("UPDATE decks SET morty_ids = '[\"pvp-m1\"]' WHERE user_id = ? AND is_active = 1").run(cuid);
  sqlite.prepare("UPDATE pm_sessions SET last_ping = ?, world_id = '1' WHERE session_id IN (?, ?)").run(Math.floor(Date.now() / 1000), sid, sid2);
  assert.equal((await post("/pm/session/battle-invite/create", { session_id: sid, opponent_player_id: cuid, battle_type: "PvP" })).error.code, "OPPONENT_PLAYER_ID_INVALID");
  let inv = await post("/pm/session/battle-invite/create", { session_id: sid, opponent_player_id: uid2, battle_type: "PvP" });
  assert.ok(inv.token && inv.battle_invite_id, JSON.stringify(inv)); assert.equal(inv.battle_invite_ttl, 20);
  assert.equal((await post("/pm/session/battle-invite/create", { session_id: sid, opponent_player_id: uid2, battle_type: "PvP" })).error.code, "SENT_INVITE_PENDING");
  let rec = (await ev(sid2)).find((e) => e.event === "battle_invite_received");
  assert.equal(rec.data.token, inv.token); assert.equal(rec.data.from_player.player_id, cuid);
  assert.ok(!(await post("/pm/session/battle-invite/response", { session_id: sid2, token: inv.token, accept: false })).error);
  assert.ok((await ev(sid)).some((e) => e.event === "battle_invite_declined"));
  inv = await post("/pm/session/battle-invite/create", { session_id: sid, opponent_player_id: uid2, battle_type: "PvP" });
  assert.ok(!(await post("/pm/session/battle-invite/revoke", { session_id: sid, token: inv.token })).error);
  assert.ok((await ev(sid2)).some((e) => e.event === "battle_invite_revoked"));
  assert.equal((await post("/pm/session/battle-invite/response", { session_id: sid2, token: inv.token, accept: true })).error.code, "TOKEN_INVALID");
  inv = await post("/pm/session/battle-invite/create", { session_id: sid, opponent_player_id: uid2, battle_type: "PvP" });
  const acc = await post("/pm/session/battle-invite/response", { session_id: sid2, token: inv.token, accept: true });
  assert.ok(!acc.error, JSON.stringify(acc) + JSON.stringify(inv));
  const e1 = await ev(sid), e2 = await ev(sid2);
  assert.ok(e1.some((e) => e.event === "battle_invite_accepted"));
  const bs1 = e1.find((e) => e.event === "battle_start").data, bs2 = e2.find((e) => e.event === "battle_start").data;
  assert.equal(bs1.battle_id, bs2.battle_id); assert.equal(bs1.battle_type, "PvP");
  assert.equal(bs1.opponent.player_id, uid2); assert.equal(bs2.opponent.player_id, cuid); assert.equal(bs2.opponent.type, "PLAYER");
  const atk = (bs, me) => {
    const m = bs.player.owned_morties.find((x) => x.owned_morty_id === bs.player.active_owned_morty);
    const a = m.owned_attacks.find((x) => x.pp !== 0);
    return { session_id: me, battle_id: bs.battle_id, type: "ATTACK", owned_morty_id: m.owned_morty_id, move_id: a ? a.attack_id : "AttackStruggle" };
  };
  assert.equal((await post("/pm/session/battle-invite/create", { session_id: sid2, opponent_player_id: cuid, battle_type: "PvP" })).error.code, "OPPONENT_STATE_INVALID");
  assert.ok(!(await post("/pm/session/battle/move", atk(bs1, sid))).error);
  assert.ok(!(await ev(sid)).some((e) => e.event === "battle_turn_result")); // waits for the other player
  assert.ok(!(await post("/pm/session/battle/move", atk(bs2, sid2))).error);
  const t1 = (await ev(sid)).find((e) => e.event === "battle_turn_result").data, t2 = (await ev(sid2)).find((e) => e.event === "battle_turn_result").data;
  assert.equal(t1.battle_id, bs1.battle_id); assert.deepEqual(t1.turn_datas.map((a) => a.type), t2.turn_datas.map((a) => a.type));
  assert.ok(t1.turn_datas.some((a) => a.type === "ATTACK"));
  if (t1.outcome === "CONTINUE" && t2.outcome === "CONTINUE") {
    assert.ok(!(await post("/pm/session/battle/move", { session_id: sid2, battle_id: bs2.battle_id, type: "RUN" })).error);
    const f1 = (await ev(sid)).find((e) => e.event === "battle_turn_result").data, f2 = (await ev(sid2)).find((e) => e.event === "battle_turn_result").data;
    assert.equal(f1.outcome, "WIN"); assert.equal(f2.outcome, "RUN"); assert.equal(f1.battle_abandoned, true);
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM pm_pvp_battles").get().n, 0);
  // a timed-out opponent forfeits
  inv = await post("/pm/session/battle-invite/create", { session_id: sid, opponent_player_id: uid2, battle_type: "PvP" });
  sqlite.prepare("UPDATE owned_mortys SET data = '{}' WHERE id IN ('pvp-m1', 'pvp-m2')").run();
  assert.ok(!(await post("/pm/session/battle-invite/response", { session_id: sid2, token: inv.token, accept: true })).error);
  const b3 = (await ev(sid)).find((e) => e.event === "battle_start").data; await ev(sid2);
  assert.ok(!(await post("/pm/session/battle/move", atk(b3, sid))).error);
  const row = sqlite.prepare("SELECT state FROM pm_pvp_battles WHERE id = ?").get(b3.battle_id);
  const stt = JSON.parse(row.state); stt.sides[cuid].waitingSince -= 200;
  sqlite.prepare("UPDATE pm_pvp_battles SET state = ? WHERE id = ?").run(JSON.stringify(stt), b3.battle_id);
  await post("/pm/session/ping", { session_id: sid });
  assert.equal((await ev(sid)).find((e) => e.event === "battle_turn_result").data.outcome, "WIN");
  assert.equal((await ev(sid2)).find((e) => e.event === "battle_turn_result").data.outcome, "RUN");
  // a fainted Morty: only its player switches; the other sees the switch at the start of their next turn
  sqlite.prepare("UPDATE owned_mortys SET data = '{}' WHERE id IN ('pvp-m1', 'pvp-m2')").run();
  sqlite.prepare("UPDATE owned_mortys SET data = '{\"hp\":1}' WHERE id = 'pvp-m2'").run();
  sqlite.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES ('pvp-m3', ?, 'MortyDefault', 5, 125, '{}', 0)").run(uid2);
  sqlite.prepare("UPDATE decks SET morty_ids = '[\"pvp-m2\",\"pvp-m3\"]' WHERE user_id = ? AND is_active = 1").run(uid2);
  inv = await post("/pm/session/battle-invite/create", { session_id: sid, opponent_player_id: uid2, battle_type: "PvP" });
  assert.ok(!(await post("/pm/session/battle-invite/response", { session_id: sid2, token: inv.token, accept: true })).error);
  const b4 = (await ev(sid)).find((e) => e.event === "battle_start").data, b4b = (await ev(sid2)).find((e) => e.event === "battle_start").data;
  for (let i = 0; i < 6; i++) {
    await post("/pm/session/battle/move", atk(b4, sid));
    await post("/pm/session/battle/move", { ...atk(b4b, sid2), session_id: sid2 });
    const r1 = (await ev(sid)).find((e) => e.event === "battle_turn_result").data, r2 = (await ev(sid2)).find((e) => e.event === "battle_turn_result").data;
    if (r2.outcome !== "FORCE_SWITCH") { assert.notEqual(r1.outcome, "FORCE_SWITCH"); continue; }
    assert.equal(r1.outcome, "CONTINUE");
    assert.ok(!(await post("/pm/session/battle/move", atk(b4, sid))).error);
    assert.ok(!(await post("/pm/session/battle/move", { session_id: sid2, battle_id: b4.battle_id, type: "SWITCH", owned_morty_id: "pvp-m3" })).error);
    assert.ok(!(await ev(sid)).some((e) => e.event === "battle_turn_result"));
    const sw = (await ev(sid2)).find((e) => e.event === "battle_turn_result").data;
    assert.deepEqual(sw.turn_datas.map((a) => a.type), ["SWITCH"]); assert.equal(sw.outcome, "CONTINUE");
    assert.ok(!(await post("/pm/session/battle/move", { session_id: sid2, battle_id: b4.battle_id, type: "ATTACK", owned_morty_id: "pvp-m3", move_id: atk(b4b, sid2).move_id })).error);
    const n1 = (await ev(sid)).find((e) => e.event === "battle_turn_result").data;
    assert.equal(n1.turn_datas[0].type, "SWITCH"); assert.equal(n1.turn_datas[0].owned_morty_id, "pvp-m3");
    if (process.env.PVP_DEBUG) console.log("forced switch path ok");
    break;
  }
  if (sqlite.prepare("SELECT COUNT(*) AS n FROM pm_pvp_battles").get().n) await post("/pm/session/battle/move", { session_id: sid, battle_id: b4.battle_id, type: "RUN" });
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM pm_pvp_battles").get().n, 0);
  await ev(sid); await ev(sid2);
  sqlite.prepare("UPDATE decks SET morty_ids = '[]' WHERE user_id = ? AND is_active = 1").run(uid2);
  sqlite.prepare("DELETE FROM owned_mortys WHERE id IN ('pvp-m1', 'pvp-m2', 'pvp-m3')").run();
  sqlite.prepare("UPDATE decks SET morty_ids = ? WHERE user_id = ? AND is_active = 1").run(deck1, cuid);
}
// avatars: buying owns and wears one (free in v2.41.0's data); set-active needs it owned
{
  assert.equal((await post("/pm/session/player-avatar/buy", { session_id: sid, player_avatar_id: "Nope" })).error.code, "PLAYER_AVATAR_ID_INVALID");
  assert.equal((await post("/pm/session/player-avatar/set-active", { session_id: sid, player_avatar_id: "AvatarScroogeRick" })).error.code, "PLAYER_AVATAR_NOT_OWNED");
  // AvatarRickBeard is 2000 coins in the v2.40.2 data
  sqlite.prepare("UPDATE users SET coins = 1999 WHERE id = ?").run(cuid);
  assert.equal((await post("/pm/session/player-avatar/buy", { session_id: sid, player_avatar_id: "AvatarRickBeard" })).error.code, "INSUFFICIENT_COINS");
  sqlite.prepare("UPDATE users SET coins = 2500 WHERE id = ?").run(cuid);
  assert.equal((await post("/pm/session/player-avatar/buy", { session_id: sid, player_avatar_id: "AvatarRickBeard" })).coins, 500);
  const bought = await post("/pm/session/player-avatar/buy", { session_id: sid, player_avatar_id: "AvatarScroogeRick" });
  assert.equal(bought.result.player_avatar_id, "AvatarScroogeRick"); assert.equal(typeof bought.coins, "number");
  let pd = await post("/pm/session/player-details", { session_id: sid });
  assert.equal(pd.player_avatar_id, "AvatarScroogeRick");
  assert.ok(Object.values(pd.owned_avatars).some((a) => a.player_avatar_id === "AvatarScroogeRick"));
  const before = Object.values(pd.owned_avatars).find((a) => a.player_avatar_id !== "AvatarScroogeRick");
  if (before) {
    assert.ok(!(await post("/pm/session/player-avatar/set-active", { session_id: sid, player_avatar_id: before.player_avatar_id })).error);
    pd = await post("/pm/session/player-details", { session_id: sid });
    assert.equal(pd.player_avatar_id, before.player_avatar_id);
  }
}
// arena: the week's event, energy, a battle (PvA with arena meta) that moves trophies, the leaderboard, rewards
{
  const ev = async (sess) => (await post("/pm/session/battle/events", { session_id: sess })).events;
  await ev(sid);
  const deck1 = sqlite.prepare("SELECT morty_ids FROM decks WHERE user_id = ? AND is_active = 1").get(cuid).morty_ids;
  sqlite.prepare("INSERT INTO owned_mortys (id, user_id, morty_id, level, xp, data, created_at) VALUES ('ar-m1', ?, 'MortyDefault', 20, 8000, '{}', 0)").run(cuid);
  sqlite.prepare("UPDATE decks SET morty_ids = '[\"ar-m1\"]' WHERE user_id = ? AND is_active = 1").run(cuid);
  const evs = Object.values((await post("/pm/arena/events/list", { session_id: sid })).events);
  assert.equal(evs.length, 1); const ae = evs[0];
  assert.ok(/^ARENA_LIVE_EVENT_1_\d+$/.test(ae.event_id)); assert.ok(["ACTIVE", "GRACE_NO_NEW_BATTLES"].includes(ae.current_phase));
  assert.equal(typeof (await post("/pm/arena/energy/fetch", { session_id: sid, event_id: ae.event_id })).energy_amount, "number");
  assert.equal((await post("/pm/arena/scores/list", { session_id: sid, event_id: ae.event_id })).error.code, "ARENA_UNREGISTERED_PLAYER_ERROR");
  assert.ok(Object.values((await post("/pm/arena/rewards/list", { session_id: sid, event_id: ae.event_id })).rewards).length > 10);
  if (ae.current_phase === "ACTIVE") {
    sqlite.prepare("UPDATE users SET arena_energy = 5 WHERE id = ?").run(cuid);
    const mm = await post("/pm/arena/battle/bot", { session_id: sid, event_id: ae.event_id, use_energy: true, is_tutorial: false });
    assert.ok(!mm.error, JSON.stringify(mm)); assert.equal(mm.energy, 4); assert.equal(mm.found_opponent, false);
    const bs = (await ev(sid)).find((e) => e.event === "battle_start").data;
    assert.equal(bs.battle_type, "PvA"); assert.equal(bs.meta.event_id, ae.event_id); assert.equal(bs.meta.attacker_win_delta, 25);
    assert.ok(!(await post("/pm/session/battle/move", { session_id: sid, battle_id: bs.battle_id, type: "RUN" })).error);
    assert.equal((await ev(sid)).find((e) => e.event === "battle_turn_result").data.outcome, "RUN");
    const lb = await post("/pm/arena/scores/list", { session_id: sid, event_id: ae.event_id });
    const meE = Object.values(lb.results).find((r) => r.is_player);
    assert.equal(meE.score, 0); assert.equal(meE.rank_id, 1); assert.equal(Object.values(meE.team)[0].id, "MortyDefault");
  }
  // a finished week's score is claimable once
  sqlite.prepare("INSERT INTO pm_arena_scores (event_id, user_id, score, team, updated_at) VALUES ('ARENA_LIVE_EVENT_1_7', ?, 100, '[]', 0)").run(cuid);
  const pend = Object.values((await post("/pm/arena/rewards/pending/list", { session_id: sid })).result);
  assert.equal(pend[0].event_id, "ARENA_LIVE_EVENT_1_7"); assert.equal(pend[0].rank, 1);
  const before = sqlite.prepare("SELECT coins FROM users WHERE id = ?").get(cuid).coins;
  const cl = Object.values((await post("/pm/arena/rewards/claim", { session_id: sid, event_id: "ARENA_LIVE_EVENT_1_7" })).result);
  assert.ok(cl.some((r) => r.type === "COIN" && r.amount === 12500));
  assert.equal(sqlite.prepare("SELECT coins FROM users WHERE id = ?").get(cuid).coins, before + 12500);
  assert.equal((await post("/pm/arena/rewards/claim", { session_id: sid, event_id: "ARENA_LIVE_EVENT_1_7" })).error.code, "ALREADY_CLAIMED");
  sqlite.prepare("UPDATE decks SET morty_ids = ? WHERE user_id = ? AND is_active = 1").run(deck1, cuid);
  sqlite.prepare("DELETE FROM owned_mortys WHERE id = 'ar-m1'").run();
}
// deck / storage slots (v2.40.2 rules)
{
  sqlite.prepare("DELETE FROM pm_player_slots WHERE user_id = ?").run(uid2);
  let pd = await post("/pm/session/player-details", { session_id: sid2 });
  assert.equal(pd.decks_owned, 3); assert.equal(pd.morty_slots, 350); assert.equal(Object.values(pd.decks).length >= 3, true);
  assert.equal((await post("/pm/decks/slots/config", { session_id: sid2 })).config_data.cost_additional_slot, 5);
  sqlite.prepare("UPDATE users SET coupons = 7 WHERE id = ?").run(uid2);
  const bd = await post("/pm/session/decks/slots/buy", { session_id: sid2 });
  assert.equal(bd.deck_slots, 4); assert.equal(bd.coupons, 2);
  assert.equal((await post("/pm/session/decks/slots/buy", { session_id: sid2 })).error.code, "NOT_ENOUGH_COUPONS");
  assert.equal((await post("/pm/session/morty/slots/ftue", { session_id: sid2 })).error.code, "NOT_ENOUGH_ITEMS");
  sqlite.prepare("INSERT INTO pm_items (user_id, item_id, quantity) VALUES (?, 'ItemBattery', 10) ON CONFLICT (user_id, item_id) DO UPDATE SET quantity = 10").run(uid2);
  assert.equal((await post("/pm/session/morty/slots/ftue", { session_id: sid2 })).morty_slots, 450);
  assert.equal((await post("/pm/session/morty/slots/ftue", { session_id: sid2 })).error.code, "ALREADY_COMPLETED_FTUE");
  sqlite.prepare("UPDATE users SET coupons = 5 WHERE id = ?").run(uid2);
  const bm = await post("/pm/session/morty/slots/buy", { session_id: sid2 });
  assert.equal(bm.morty_slots, 550); assert.equal(bm.coupons, 0);
  pd = await post("/pm/session/player-details", { session_id: sid2 });
  assert.equal(pd.decks_owned, 4); assert.equal(pd.morty_slots, 550);
}
{
  // Anatomy Park FTUE fights against Dr. Xenon Bloom (PvCB).
  sqlite.prepare("UPDATE owned_mortys SET data = json_set(data, '$.hp', 999) WHERE user_id = ?").run(uid);
  await post("/pm/session/battle/events", { session_id: sid });
  assert.equal((await post("/pm/session/battle-custom-battle", { session_id: sid, battle_config_id: "Nope" })).error.code, "FAILED");
  assert.ok(!(await post("/pm/session/battle-custom-battle", { session_id: sid, battle_config_id: "AnatomyParkFTUE3" })).error);
  const cb = (await post("/pm/session/battle/events", { session_id: sid })).events.find((e) => e.event === "battle_start").data;
  assert.equal(cb.battle_type, "PvCB");
  assert.equal(cb.opponent.username, "Dr Xenon Bloom");
  assert.deepEqual(cb.opponent.owned_morties.map((m) => m.morty_id), ["MortyShadow", "MortyBlob", "MortyPale"]);
  assert.equal((await post("/pm/session/battle/move", { session_id: sid, battle_id: cb.battle_id, type: "RUN" })).error.code, "TYPE");
}
step("original protocol: register, login -> session_start (7 worlds), ping, state, details, join-room (sees others), positions + room users, wild Mortys, bots, emotes, friends, trading, link, heal, buy-item, use-item, shiny potion");

assert.equal((await get("/nope")).status, 404);
assert.equal((await get("/user/login")).status, 405); step("404 / 405");
console.log(`\nall ${passed} checks passed`);

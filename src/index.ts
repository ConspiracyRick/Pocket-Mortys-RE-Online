// Pocket Mortys RE Online - Cloudflare Worker entry point.
// Paths follow the original client's endpoint names where one existed (/user/login, /session/state,
// /arena/scores/list, /shard/scores, /event/brackets ...) so the Windows and 3DS clients can map onto them.
import { ApiError, Ctx, Env, json, userFromRequest } from "./lib.js";
import * as user from "./routes/user.js";
import * as session from "./routes/session.js";
import * as arena from "./routes/arena.js";
import * as trading from "./routes/trading.js";
import * as raid from "./routes/raid.js";
import * as event from "./routes/event.js";
import * as pm from "./routes/pm.js";

type Handler = (ctx: Ctx) => Promise<Response>;

// method "*" accepts GET and POST (the original client posted most calls).
const routes: [string, string, Handler][] = [
  ["GET", "/", async () => json({ ok: true, name: "pocket-mortys-re-online-api", version: "0.1.0" })],
  ["GET", "/health", async (ctx) => {
    await ctx.env.DB.prepare("SELECT 1").first();
    return json({ ok: true, db: "up", time: Math.floor(Date.now() / 1000) });
  }],

  ["POST", "/user/register", user.register],
  ["POST", "/user/login", user.login],
  ["POST", "/user/logout", user.logout],
  ["POST", "/user/delete", user.deleteAccount],

  ["*", "/session/state", session.state],
  ["POST", "/session/owned_morties/upload", session.uploadMortys],
  ["POST", "/session/owned_morties/lock", session.lockMorty],
  ["POST", "/session/owned_morties/update", session.updateMorty],
  ["POST", "/session/deck/edit", session.editDeck],
  ["POST", "/session/avatar", session.setAvatar],

  ["*", "/arena/energy/fetch", arena.energy],
  ["*", "/arena/events/list", arena.eventsList],
  ["POST", "/arena/battle/bot", arena.findMatch],
  ["POST", "/arena/battle/find", arena.findMatch],
  ["POST", "/arena/battle/report", arena.report],
  ["*", "/arena/battle/history", arena.history],
  ["*", "/arena/scores/list", arena.scores],
  ["*", "/arena/rewards/list", arena.rewardsList],
  ["*", "/arena/rewards/pending/list", arena.pendingRewards],
  ["POST", "/arena/rewards/claim", arena.claimRewards],

  ["*", "/trading/config", trading.config],
  ["POST", "/trading/offer/create", trading.createOffer],
  ["*", "/trading/offer/list", trading.listOffers],
  ["*", "/trading/offer/mine", trading.myOffers],
  ["POST", "/trading/offer/accept", trading.acceptOffer],
  ["POST", "/trading/offer/cancel", trading.cancelOffer],

  ["*", "/raid/current", raid.current],
  ["POST", "/raid/attack", raid.attack],
  ["POST", "/raid/rewards/claim", raid.claim],
  ["*", "/shard/scores", raid.scores],

  ["*", "/event/check", event.check],
  ["*", "/event/brackets", event.brackets],
  ["*", "/event/pendingRewards", event.pendingRewards],
  ["POST", "/event/claimRewards", event.claimRewards],

  ["POST", "/admin/event/create", event.adminCreateEvent],
  ["POST", "/admin/raid/create", event.adminCreateRaid],

  // Original-client protocol (see src/routes/pm.ts and docs/original-protocol.md).
  ["POST", "/pm/user/register", pm.register],
  ["POST", "/pm/user/login", pm.login],
  ["POST", "/pm/user/link", pm.link],
  ["GET", "/pm/session/events", pm.events],
  ["*", "/pm/session/ping", pm.ping],
  ["POST", "/pm/session/state", pm.state],
  ["POST", "/pm/session/player-details", pm.playerDetails],
  ["POST", "/pm/session/join-room", pm.joinRoom],
  ["POST", "/pm/session/position", pm.position],
  ["POST", "/pm/session/room-users", pm.roomUsers],
  ["POST", "/pm/session/token", pm.sessionToken],
  ["POST", "/pm/session/heal", pm.heal],
  ["POST", "/pm/session/buy-item", pm.buyItem],
  ["POST", "/pm/session/use-item", pm.useItem],
  ["POST", "/pm/session/recipe/use", pm.useRecipe],
  ["POST", "/pm/session/owned_morties/learn_attacks", pm.learnAttacks],
  ["POST", "/pm/session/challenge/list", pm.challengeList],
  ["POST", "/pm/session/challenge/claim-reward", pm.challengeClaim],
  ["POST", "/pm/session/use-shiny-potion", pm.useShinyPotion],
  ["POST", "/pm/session/owned_morties/lock", pm.lockMorty],
  ["POST", "/pm/session/owned_morties/attempt-release-multiple", pm.attemptReleaseMortys],
  ["POST", "/pm/session/owned_morties/release-multiple", pm.releaseMortys],
  ["POST", "/pm/session/deck/set-active", pm.setActiveDeck],
  ["POST", "/pm/session/deck/edit", pm.editDeck],
  ["POST", "/pm/session/owned_morties/absorb", pm.absorbMortys],
  ["POST", "/pm/session/gacha/info", pm.gachaInfo],
  ["POST", "/pm/session/gacha", pm.gachaPull],
  ["POST", "/pm/session/battle/wild_morty", pm.battleWild],
  ["POST", "/pm/session/battle/bot", pm.battleBot],
  ["POST", "/pm/session/battle-custom-battle", pm.battleCustom],
  ["POST", "/pm/session/emote/room", pm.emoteRoom],
  ["POST", "/pm/session/emote/p2p", pm.emoteP2p],
  ["POST", "/pm/session/player-flag", pm.playerFlag],
  ["POST", "/pm/moving-mortys/events/list", pm.mmEventsList],
  ["POST", "/pm/moving-mortys/purchase-pass", pm.mmPurchasePass],
  ["POST", "/pm/moving-mortys/battle", pm.mmBattle],
  ["POST", "/pm/session/friend/list", pm.friendList],
  ["POST", "/pm/session/friend/search", pm.friendSearch],
  ["POST", "/pm/session/friend/request", pm.friendRequest],
  ["POST", "/pm/session/friend/response", pm.friendResponse],
  ["POST", "/pm/session/friend/remove", pm.friendRemove],
  ["POST", "/pm/trading/config", pm.tradingConfig],
  ["POST", "/pm/trading/request-morty", pm.tradingRequestMorty],
  ["POST", "/pm/trading/offer-morty", pm.tradingOfferMorty],
  ["POST", "/pm/trading/get-trades", pm.tradingGetTrades],
  ["POST", "/pm/trading/offer-response", pm.tradingOfferResponse],
  ["POST", "/pm/trading/cancel-trade", pm.tradingCancelTrade],
  ["POST", "/pm/trading/cancel-trade-offer", pm.tradingCancelTradeOffer],
  ["POST", "/pm/session/battle/ready", pm.battleReady],
  ["POST", "/pm/session/battle/move", pm.battleMove],
  ["POST", "/pm/session/battle-invite/create", pm.battleInviteCreate],
  ["POST", "/pm/session/player-avatar/buy", pm.avatarBuy],
  ["POST", "/pm/arena/events/list", pm.arenaEventsList],
  ["POST", "/pm/decks/slots/config", pm.deckSlotsConfig],
  ["POST", "/pm/morty/slots/config", pm.mortySlotsConfig],
  ["POST", "/pm/session/decks/slots/buy", pm.buyDeckSlot],
  ["POST", "/pm/session/morty/slots/buy", pm.buyMortySlots],
  ["POST", "/pm/session/morty/slots/ftue", pm.mortySlotsFtue],
  ["POST", "/pm/session/dimensions/query", pm.dimensionsQuery],
  ["POST", "/pm/session/dimensions/check-if-dimension-ftue-rewards-dispensed", pm.dimensionFtueCheck],
  ["POST", "/pm/session/dimensions/dispense-dimension-ftue-rewards", pm.dimensionFtueDispense],
  ["POST", "/pm/session/dispense-item", pm.dispenseFtueItem],
  ["POST", "/pm/arena/energy/fetch", pm.arenaEnergy],
  ["POST", "/pm/arena/scores/list", pm.arenaScores],
  ["POST", "/pm/arena/rewards/list", pm.arenaRewardsList],
  ["POST", "/pm/arena/rewards/pending/list", pm.arenaPendingList],
  ["POST", "/pm/arena/rewards/claim", pm.arenaClaim],
  ["POST", "/pm/arena/battle/bot", pm.arenaBattle],
  ["POST", "/pm/session/player-avatar/set-active", pm.avatarSetActive],
  ["POST", "/pm/session/battle-invite/response", pm.battleInviteResponse],
  ["POST", "/pm/session/battle-invite/revoke", pm.battleInviteRevoke],
  ["POST", "/pm/session/battle/events", pm.battleEvents],
];

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-admin-key",
};

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const match = routes.find(([m, p]) => p === path && (m === req.method || (m === "*" && (req.method === "GET" || req.method === "POST"))));
    if (!match) {
      const known = routes.some(([, p]) => p === path);
      if (path.startsWith("/pm/")) return json({ error: { code: known ? "METHOD_NOT_ALLOWED" : "NOT_IMPLEMENTED" } }, known ? 405 : 404);
      return json({ ok: false, error: known ? "method_not_allowed" : "not_found" }, known ? 405 : 404);
    }
    try {
      const ctx: Ctx = { req, env, url, params: {}, user: await userFromRequest(req, env) };
      return await match[2](ctx);
    } catch (e) {
      if (e instanceof ApiError) {
        // The original client parses {"error": {"code": ...}}.
        if (path.startsWith("/pm/")) return json({ error: { code: e.code, message: e.message } }, e.status);
        return json({ ok: false, error: e.code, message: e.message }, e.status);
      }
      console.error(e);
      return json({ ok: false, error: "server_error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

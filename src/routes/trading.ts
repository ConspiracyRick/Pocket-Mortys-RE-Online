// /trading/* - Morty trade offers. A player locks one of their online Mortys into an offer naming the Morty
// species (and minimum level) they want back; another player accepts with a matching Morty and the two swap owners.
import { ApiError, Ctx, body, int, now, ok, randomId, requireUser, str } from "../lib.js";

const MAX_OPEN_OFFERS = 5;

export async function config(_ctx: Ctx): Promise<Response> {
  return ok({ maxOpenOffers: MAX_OPEN_OFFERS, offerLifetimeHours: 72, cooldownSeconds: 0 });
}

// POST /trading/offer/create { ownedMortyId, wantedMortyId?, minLevel? }
export async function createOffer(ctx: Ctx): Promise<Response> {
  const u = requireUser(ctx);
  const b = await body<{ ownedMortyId?: unknown; wantedMortyId?: unknown; minLevel?: unknown }>(ctx);
  const ownedId = str(b.ownedMortyId, "ownedMortyId");
  const wanted = b.wantedMortyId == null ? null : str(b.wantedMortyId, "wantedMortyId");
  const minLevel = b.minLevel == null ? 1 : int(b.minLevel, "minLevel", 1, 100);
  const open = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM trade_offers WHERE user_id = ? AND status = 'open'")
    .bind(u.id).first<{ n: number }>();
  if ((open?.n ?? 0) >= MAX_OPEN_OFFERS) throw new ApiError(409, "too_many_offers", `At most ${MAX_OPEN_OFFERS} open offers.`);
  const m = await ctx.env.DB.prepare("SELECT locked, mp_locked FROM owned_mortys WHERE id = ? AND user_id = ?").bind(ownedId, u.id).first<{ locked: number; mp_locked: number }>();
  if (!m) throw new ApiError(404, "not_found", "No such Morty.");
  if (m.locked || m.mp_locked) throw new ApiError(409, "locked", "That Morty is already in an offer or locked.");
  await assertNotInDeck(ctx, u.id, ownedId);
  const id = randomId();
  await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      "INSERT INTO trade_offers (id, user_id, owned_morty_id, wanted_morty_id, min_level, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(id, u.id, ownedId, wanted, minLevel, now()),
    ctx.env.DB.prepare("UPDATE owned_mortys SET locked = 1 WHERE id = ?").bind(ownedId),
  ]);
  return ok({ offerId: id });
}

async function assertNotInDeck(ctx: Ctx, userId: string, ownedId: string) {
  const d = await ctx.env.DB.prepare(
    "SELECT 1 FROM decks WHERE user_id = ? AND EXISTS (SELECT 1 FROM json_each(decks.morty_ids) WHERE value = ?)"
  ).bind(userId, ownedId).first();
  if (d) throw new ApiError(409, "in_deck", "Take the Morty out of your decks first.");
}

const OFFER_SELECT = `SELECT o.id, o.wanted_morty_id, o.min_level, o.created_at, o.status,
  u.username AS seller, m.morty_id, m.level, m.data
  FROM trade_offers o JOIN users u ON u.id = o.user_id JOIN owned_mortys m ON m.id = o.owned_morty_id`;

function offerOut(r: any) {
  return {
    id: r.id, seller: r.seller, status: r.status, createdAt: r.created_at,
    offered: { mortyId: r.morty_id, level: r.level, data: JSON.parse(r.data) },
    wants: { mortyId: r.wanted_morty_id, minLevel: r.min_level },
  };
}

// GET /trading/offer/list?mortyId=&wantedMortyId= - open offers by others, newest first.
export async function listOffers(ctx: Ctx): Promise<Response> {
  const u = requireUser(ctx);
  const offered = ctx.url.searchParams.get("mortyId");
  const wanted = ctx.url.searchParams.get("wantedMortyId");
  let sql = `${OFFER_SELECT} WHERE o.status = 'open' AND o.user_id != ?`;
  const args: unknown[] = [u.id];
  if (offered) { sql += " AND m.morty_id = ?"; args.push(offered); }
  if (wanted) { sql += " AND (o.wanted_morty_id = ? OR o.wanted_morty_id IS NULL)"; args.push(wanted); }
  sql += " ORDER BY o.created_at DESC LIMIT 50";
  const rows = await ctx.env.DB.prepare(sql).bind(...args).all();
  return ok({ offers: rows.results.map(offerOut) });
}

export async function myOffers(ctx: Ctx): Promise<Response> {
  const u = requireUser(ctx);
  const rows = await ctx.env.DB.prepare(`${OFFER_SELECT} WHERE o.user_id = ? ORDER BY o.created_at DESC LIMIT 50`).bind(u.id).all();
  return ok({ offers: rows.results.map(offerOut) });
}

// POST /trading/offer/accept { offerId, ownedMortyId } - swaps the two Mortys in one transaction.
export async function acceptOffer(ctx: Ctx): Promise<Response> {
  const u = requireUser(ctx);
  const b = await body<{ offerId?: unknown; ownedMortyId?: unknown }>(ctx);
  const offerId = str(b.offerId, "offerId");
  const myMortyId = str(b.ownedMortyId, "ownedMortyId");
  const o = await ctx.env.DB.prepare("SELECT * FROM trade_offers WHERE id = ? AND status = 'open'").bind(offerId).first<any>();
  if (!o) throw new ApiError(404, "not_found", "That offer is gone.");
  if (o.user_id === u.id) throw new ApiError(409, "own_offer", "You can't accept your own offer.");
  const mine = await ctx.env.DB.prepare("SELECT morty_id, level, locked FROM owned_mortys WHERE id = ? AND user_id = ?")
    .bind(myMortyId, u.id).first<any>();
  if (!mine) throw new ApiError(404, "not_found", "No such Morty.");
  if (mine.locked) throw new ApiError(409, "locked", "That Morty is locked.");
  if ((o.wanted_morty_id && mine.morty_id !== o.wanted_morty_id) || mine.level < o.min_level)
    throw new ApiError(409, "not_wanted", "That Morty doesn't match what the offer asks for.");
  await assertNotInDeck(ctx, u.id, myMortyId);
  const t = now();
  const res = await ctx.env.DB.batch([
    ctx.env.DB.prepare(
      "UPDATE trade_offers SET status = 'completed', accepted_by = ?, accepted_morty = ?, completed_at = ? WHERE id = ? AND status = 'open'"
    ).bind(u.id, myMortyId, t, offerId),
    // The swaps only apply if this request is the one that completed the offer.
    ctx.env.DB.prepare(
      `UPDATE owned_mortys SET user_id = ?, locked = 0 WHERE id = ? AND EXISTS
       (SELECT 1 FROM trade_offers WHERE id = ? AND accepted_by = ? AND accepted_morty = ? AND completed_at = ?)`
    ).bind(u.id, o.owned_morty_id, offerId, u.id, myMortyId, t),
    ctx.env.DB.prepare(
      `UPDATE owned_mortys SET user_id = ?, locked = 0 WHERE id = ? AND user_id = ? AND locked = 0 AND EXISTS
       (SELECT 1 FROM trade_offers WHERE id = ? AND accepted_by = ? AND accepted_morty = ? AND completed_at = ?)`
    ).bind(o.user_id, myMortyId, u.id, offerId, u.id, myMortyId, t),
  ]);
  if (!res[0].meta.changes) throw new ApiError(409, "taken", "Someone else accepted that offer first.");
  return ok({ received: o.owned_morty_id, gave: myMortyId });
}

export async function cancelOffer(ctx: Ctx): Promise<Response> {
  const u = requireUser(ctx);
  const b = await body<{ offerId?: unknown }>(ctx);
  const offerId = str(b.offerId, "offerId");
  const o = await ctx.env.DB.prepare("SELECT owned_morty_id FROM trade_offers WHERE id = ? AND user_id = ? AND status = 'open'")
    .bind(offerId, u.id).first<any>();
  if (!o) throw new ApiError(404, "not_found", "No open offer with that id.");
  await ctx.env.DB.batch([
    ctx.env.DB.prepare("UPDATE trade_offers SET status = 'cancelled', completed_at = ? WHERE id = ?").bind(now(), offerId),
    ctx.env.DB.prepare("UPDATE owned_mortys SET locked = 0 WHERE id = ?").bind(o.owned_morty_id),
  ]);
  return ok();
}

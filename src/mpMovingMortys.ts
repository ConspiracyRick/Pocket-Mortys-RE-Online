// Moving Mortys (NetworkMovingMortysAPI, MPMovingMortysData): a "wanted" Morty that jumps to a new spot every cycle.
// Players buy a pass for an event in one of two modes; the mode decides how many dimensions the Morty roams. Whoever
// finds it (the client's timer buzzes harder as they get closer) battles it once; beating or catching it gives them
// the event's reward Morty, sometimes shiny or pulsing.
//
// The live schedule and prices came from the original servers and aren't known. These are the port's: one event a
// UTC day, active 00:00-21:00 and in its grace phase (no new passes, the hunt goes on) until midnight, a jump every
// 10 minutes, and the reward Morty rotating through the list below (MortyMiami first, the Morty the community
// server's event used). The mode shape (mode_id, cost_of_entry, currency, dimensions_available, shiny/pulsing
// chances) is the original protocol's.

export const MM_CYCLE_SECONDS = 600;
const DAY = 86400;
const GRACE_AT = 21 * 3600;

export const MM_REWARD_MORTYS = [
  "MortyMiami", "MortyHammerhead", "MortyCowboy", "MortyRobot", "MortyGuard", "MortyMascot", "MortyCyclops", "MortyAqua",
];

export type MMMode = {
  mode_id: string; cost_of_entry: number; currency: "COIN" | "COUPON"; dimensions_available: number;
  shiny_reward_chance: number; pulsing_reward_chance: number;
};

export const MM_MODES: Record<string, MMMode> = {
  "moving-mortys-easy": { mode_id: "moving-mortys-easy", cost_of_entry: 1000, currency: "COIN", dimensions_available: 2, shiny_reward_chance: 0.02, pulsing_reward_chance: 0.01 },
  "moving-mortys-hard": { mode_id: "moving-mortys-hard", cost_of_entry: 5, currency: "COUPON", dimensions_available: 4, shiny_reward_chance: 0.1, pulsing_reward_chance: 0.05 },
};

export type MMEvent = { event_id: string; day: number; start: number; grace: number; end: number; reward_morty_id: string };

export function mmEventFor(t: number): MMEvent {
  const day = Math.floor(t / DAY);
  const start = day * DAY;
  const d = new Date(start * 1000);
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  return { event_id: `moving-mortys-${ymd}`, day, start, grace: start + GRACE_AT, end: start + DAY, reward_morty_id: MM_REWARD_MORTYS[day % MM_REWARD_MORTYS.length] };
}

export function mmEventById(id: string): MMEvent | null {
  const m = /^moving-mortys-(\d{4})(\d{2})(\d{2})$/.exec(id);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000;
  const ev = mmEventFor(t);
  return ev.event_id === id ? ev : null;
}

export function mmPhase(ev: MMEvent, t: number): "ACTIVE" | "GRACE" | "END" {
  return t < ev.grace ? "ACTIVE" : t < ev.end ? "GRACE" : "END";
}

const iso = (s: number) => new Date(s * 1000).toISOString();

// The event as MPMovingMortysData reads it.
export function mmEventDict(ev: MMEvent, t: number): Record<string, unknown> {
  return {
    event_id: ev.event_id, reward_morty_id: ev.reward_morty_id,
    easy_mode: MM_MODES["moving-mortys-easy"], hard_mode: MM_MODES["moving-mortys-hard"],
    active_start: iso(ev.start), grace_start: iso(ev.grace), event_end: iso(ev.end),
    phase: mmPhase(ev, t), maintenance: false, cycle_duration: MM_CYCLE_SECONDS,
  };
}

// A small deterministic hash (FNV-1a), so every player in a shard sees the Morty in the same place.
export function mmHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

export function mmCycle(ev: MMEvent, t: number): number {
  return Math.max(0, Math.floor((Math.min(t, ev.end - 1) - ev.start) / MM_CYCLE_SECONDS));
}

// Which dimension the Morty is in for a shard and cycle (1..dimensions_available, never the same twice running when
// there's a choice).
export function mmDimension(shard: string, mode: MMMode, cycle: number): number {
  const n = Math.max(1, mode.dimensions_available);
  const pick = (c: number) => 1 + (mmHash(`${shard}:${c}:dim`) % n);
  let d = pick(cycle);
  if (n > 1 && cycle > 0 && d === pick(cycle - 1)) d = 1 + (d % n);
  return d;
}

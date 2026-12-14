// Raid bosses for the original client (MPRaidBossData dicts in the room poll's raid_bosses). The boss is the shared
// raid_events row (the same pool RE Online's /raid endpoints use); its event state follows the clock:
// BUILD_UP the day before it starts, ACTIVE while it runs (BOSS_DEAD once its HP is gone), GRACE for a few minutes
// after, then CLEANUP, then REWARD for a day. It stands in Rick's Interdimensional World (world 1) at 37,58 - the
// location the client's fallback image (Boss_Loc_1_37_58) shows.
import { Env, now } from "./lib.js";

// mpdata RaidBossInfo: boss_id -> asset_id.
export const RAID_BOSS_ASSETS: Record<string, string> = {"gazorpian_warrior": "RaidBossGazorpian", "hepatitis_a": "RaidBossHepatitisA", "hepatitis_c": "RaidBossHepatitisC", "beths_mytholog": "RaidBossBethsMytholog", "snowball": "RaidBossSnowball", "balthromaw": "RaidBossBalthromaw", "zeus": "RaidBossZeus", "worldender": "RaidBossWorldender", "phoenixperson": "RaidBossPhoenixperson", "cig_reaper": "RaidBossCigReaper", "smoke_monster": "RaidBossSmokeMonster", "mecha_rick": "RaidBossMechaRick", "diesel_weasel": "RaidBossDieselWeasel", "turkey_super_soldier": "RaidBossTurkeySuperSoldier", "gogogotron": "RaidBossGogogotron", "mr_frundles": "RaidBossMrFrundles", "vape_beast": "RaidBossVapeBeast", "vape_vortex": "RaidBossVapeVortex", "fortune_queen": "RaidBossFortuneQueen", "killer_asteroid": "RaidBossKillerAsteroid", "mouth_monster": "RaidBossMouthMonster", "infinity": "RaidBossInfinity", "diane": "RaidBossDiane", "anime_space_snake": "RaidBossAnimeSpaceSnake", "anime_bossman": "RaidBossAnimeBossman", "anime_giant_bug": "RaidBossAnimeGiantBug", "RaidBossMutantMorty": "RaidBossMutantMorty", "RaidBossEasterBunny": "RaidBossEasterBunnyJerry", "RaidBossBaronThistle": "RaidBossBaronThistle"};

export const RAID_WORLD_ID = 1;
export const RAID_SPAWN = "37,58";
export const RAID_PERMIT_BUY_IN = 1;
export const RAID_TICKET_BUY_IN = 3;
const BUILD_UP_SECONDS = 24 * 3600;
const GRACE_SECONDS = 5 * 60;
const CLEANUP_SECONDS = 3600;
const REWARD_SECONDS = 24 * 3600;
const HEALTH_BARS = 5;

export type RaidRow = { id: string; boss_morty: string; boss_level: number; max_hp: number; hp: number; starts_at: number; ends_at: number };

// The boss_id for a raid row (RE Online's admin tool names a boss; anything unknown shows as the Gazorpian).
export function raidBossId(r: RaidRow): string {
  return Object.prototype.hasOwnProperty.call(RAID_BOSS_ASSETS, r.boss_morty) ? r.boss_morty : "gazorpian_warrior";
}

// eRaidBossState and when it next changes, or null when the raid isn't shown.
export function raidState(r: RaidRow, t = now()): { state: string; next: number } | null {
  if (t < r.starts_at - BUILD_UP_SECONDS) return null;
  if (t < r.starts_at) return { state: "BUILD_UP", next: r.starts_at };
  if (t < r.ends_at) return r.hp > 0 ? { state: "ACTIVE", next: r.ends_at } : { state: "BOSS_DEAD", next: r.ends_at + CLEANUP_SECONDS };
  if (t < r.ends_at + GRACE_SECONDS && r.hp > 0) return { state: "GRACE", next: r.ends_at + GRACE_SECONDS };
  if (t < r.ends_at + CLEANUP_SECONDS) return { state: r.hp > 0 ? "CLEANUP" : "BOSS_DEAD", next: r.ends_at + CLEANUP_SECONDS };
  if (t < r.ends_at + CLEANUP_SECONDS + REWARD_SECONDS) return { state: "REWARD", next: r.ends_at + CLEANUP_SECONDS + REWARD_SECONDS };
  return null;
}

export function raidBossDict(r: RaidRow, t = now()): Record<string, unknown> | null {
  const s = raidState(r, t);
  if (!s) return null;
  const bossId = raidBossId(r);
  return {
    raid_event_id: r.id, boss_id: bossId, asset_id: RAID_BOSS_ASSETS[bossId], type: "RAID_BOSS", username: "",
    world_id: RAID_WORLD_ID, spawn_location: RAID_SPAWN, threat_lvl: Math.max(1, Math.min(17, Math.ceil(r.boss_level / 10))),
    initial_health: r.max_hp, current_health: Math.max(0, r.hp), total_damage: r.max_hp - Math.max(0, r.hp), max_health_bars: HEALTH_BARS,
    current_state: s.state, event_state_next_timestamp: new Date(s.next * 1000).toISOString(),
    permit_buy_in: RAID_PERMIT_BUY_IN, ticket_buy_in: RAID_TICKET_BUY_IN, permit_start: 0, shard_id: "0",
  };
}

// The raids to show in a world (the room poll's raid_bosses).
export async function raidBossesForWorld(env: Env, worldId: string): Promise<Record<string, unknown>[]> {
  if (String(worldId) !== String(RAID_WORLD_ID)) return [];
  const t = now();
  const rows = (await env.DB.prepare("SELECT * FROM raid_events WHERE starts_at - ? <= ? AND ends_at + ? >= ? ORDER BY starts_at DESC LIMIT 3")
    .bind(BUILD_UP_SECONDS, t, CLEANUP_SECONDS + REWARD_SECONDS, t).all<RaidRow>()).results ?? [];
  return rows.map((r) => raidBossDict(r, t)).filter((d): d is Record<string, unknown> => !!d).slice(0, 1);
}

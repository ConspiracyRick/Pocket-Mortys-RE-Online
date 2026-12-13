// Raid boss rewards from pocketmortys.net/raids (game 2.41.0). The APK keeps the bosses, attacks and threat levels
// (RaidBossInfo / RaidEventInfo / RaidBossAttackInfo) but not the rewards: the original server sent those.
// Every boss used the same 10-tier ladder by leaderboard rank; tiers 1-5 also give the boss's special Morty.
// Ranks were per pool of players, not worldwide.

// boss_id (RaidBossInfo) -> special reward Morty
export const RAID_SPECIAL_MORTY: Record<string, string> = {
  gazorpian_warrior: "MortyJunior", hepatitis_a: "MortyAmoeba", hepatitis_c: "MortyHoboSanta",
  beths_mytholog: "MortyMytholog", snowball: "MortyGoodBoy", balthromaw: "MortyDragon", zeus: "MortyChildOfGaia",
  worldender: "MortySuperNova", phoenixperson: "MortyBirdperson", cig_reaper: "MortySurgeon",
  smoke_monster: "MortyShadow", mecha_rick: "MortySurgeon", diesel_weasel: "MortySuperNovaParty",
  turkey_super_soldier: "MortySuperSoldier", gogogotron: "MortyStarfetus", mr_frundles: "MortyNightmare",
  vape_beast: "MortyEvil", vape_vortex: "MortyTheOneTrue", fortune_queen: "MortyOldManHucksbee",
  killer_asteroid: "MortyNoDinos", mouth_monster: "MortyHippieCultist", infinity: "MortyNumbericon",
  diane: "MortyInterdimensional", anime_space_snake: "MortyAnimeVR", anime_bossman: "MortyHunk",
  anime_giant_bug: "MortyManOfLegendJerry", RaidBossMutantMorty: "MortyStrawHat",
  RaidBossEasterBunny: "MortyButtGuy", RaidBossBaronThistle: "MortySonofThistle",
};

export type RaidRewardTier = { tier: number; rank_min: number; rank_max: number; credits: number; coins: number; special: boolean; items: string[] };

const SEEDS = ["ItemMegaSeedLevelUp", "ItemMegaSeedAttack", "ItemMegaSeedDefence", "ItemMegaSeedSpeed"];
// credits = Club Rick Credits, coins = Flurbos.
export const RAID_REWARD_TIERS: RaidRewardTier[] = [
  { tier: 1, rank_min: 1, rank_max: 1, credits: 25, coins: 5000, special: true, items: ["ItemMortyChip", ...SEEDS] },
  { tier: 2, rank_min: 2, rank_max: 2, credits: 17, coins: 4350, special: true, items: ["ItemMortyChip", ...SEEDS] },
  { tier: 3, rank_min: 3, rank_max: 3, credits: 10, coins: 3850, special: true, items: ["ItemMortyChip", ...SEEDS] },
  { tier: 4, rank_min: 4, rank_max: 10, credits: 5, coins: 3350, special: true, items: ["ItemMortyChip", ...SEEDS] },
  { tier: 5, rank_min: 11, rank_max: 100, credits: 2, coins: 2950, special: true, items: ["ItemMortyChip"] },
  { tier: 6, rank_min: 101, rank_max: 200, credits: 1, coins: 2550, special: false, items: ["ItemMortyChip"] },
  { tier: 7, rank_min: 201, rank_max: 300, credits: 0, coins: 2250, special: false, items: ["ItemMortyChip"] },
  { tier: 8, rank_min: 301, rank_max: 500, credits: 0, coins: 1950, special: false, items: ["ItemMortyChip"] },
  { tier: 9, rank_min: 501, rank_max: 750, credits: 0, coins: 1700, special: false, items: ["ItemMortyChip"] },
  { tier: 10, rank_min: 751, rank_max: 1000, credits: 0, coins: 1500, special: false, items: ["ItemMortyChip"] },
];

export function raidRewardForRank(rank: number): RaidRewardTier | null {
  return RAID_REWARD_TIERS.find((t) => rank >= t.rank_min && rank <= t.rank_max) ?? null;
}

// What everyone who beats the boss gets on top of their rank tier: 2000 coins and 1 Morty chip. Seen on the raid
// reward screen of the Project Mortys recompile (PocketVita server, 2026-12-13, boss Balthromaw in Mortyland); its
// rank tiers matched RAID_REWARD_TIERS item for item (with brackets about a tenth the size, for a smaller player
// count), so this is kept as the original's value until something better turns up.
export const RAID_VICTORY_REWARD = { coins: 2000, items: [{ item_id: "ItemMortyChip", quantity: 1 }] };


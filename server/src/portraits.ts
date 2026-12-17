/** Stable preset IDs are stored in bot records. Append new collections to preserve saved choices. */
export const PORTRAIT_GROUPS = [
  { name: 'Original', names: ['Chief', 'Neon', 'Signal', 'Recon', 'Archive', 'Operations'], image: null, columns: 1, rows: 1 },
  { name: 'Cyberpunk', names: ['Chrome Investigator', 'Crimson Samurai', 'Violet Oracle', 'Volt Mechanic', 'Emerald Strategist'], image: 'cyberpunk-extra.png', columns: 5, rows: 1 },
  { name: 'Anime', names: ['Silver Samurai', 'Tokyo Detective', 'Neon Hacker', 'Scarlet Pilot', 'Shrine Guardian', 'Arcane Scientist', 'Racing Engineer', 'Street Ninja', 'Lunar Swordswoman', 'Android Composer', 'Fox Scout', 'Indigo Strategist'], image: 'anime.png', columns: 4, rows: 3 },
  { name: 'Crypto punks', names: ['Cyan Visor', 'Magenta Mohawk', 'Green Lens', 'Orange Bot', 'Violet Alien', 'Gold Monocle', 'Jade Punk', 'Pink Optic', 'Purple Pilot', 'Chrome Skull', 'Cobalt Samurai', 'Lime Archivist'], image: 'crypto-punks.png', columns: 4, rows: 3 },
  // Vector sheets drawn by scripts/make-portrait-sheets.mjs (names in tile order).
  { name: 'Construction robots', names: ['Site Foreman', 'Crane Operator', 'Excavator Ace', 'Master Electrician', 'Plumbing Pro', 'Roofing Captain', 'Concrete Mixer', 'Blueprint Architect', 'Steel Welder', 'Finish Carpenter', 'Safety Inspector', 'Job Estimator'], image: 'construction-robots.svg', columns: 4, rows: 3 },
  { name: 'Tron sports betting', names: ['Gridiron Oracle', 'Hoops Handicapper', 'Diamond Odds', 'Puck Prophet', 'Pitch Analyst', 'Fight Night Bookie', 'Track Tipster', 'Fairway Reader', 'Courtside Ace', 'Parlay Architect', 'Live Line Trader', 'Bankroll Sentinel'], image: 'tron-betting.svg', columns: 4, rows: 3 },
  { name: '5th Dimension', names: ['Star Navigator', 'Nebula Oracle', 'Void Walker', 'Aurora Sage', 'Quasar Pilot', 'Lunar Keeper', 'Solar Envoy', 'Comet Scout', 'Galaxy Weaver', 'Astral Monk', 'Dark Matter Sentinel', 'Cosmic Architect'], image: 'cosmic-5d.svg', columns: 4, rows: 3 },
];

export const PORTRAITS = PORTRAIT_GROUPS.flatMap((group) => group.names);

/** Where each collection starts in PORTRAITS. */
const firstOf = (name: string) => {
  let offset = 0;
  for (const g of PORTRAIT_GROUPS) {
    if (g.name === name) return offset;
    offset += g.names.length;
  }
  throw new Error(`No portrait collection is named ${name}.`);
};
const run = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

/**
 * How the pickers lay the portraits out: shelves of twelve (a 4×3 or 6×2 grid), each a list of indexes into PORTRAITS.
 * The stored ids above never move; only this layout groups them. The small Original (6) and Cyberpunk (5) collections
 * share one shelf, whose twelfth place is the "make your own" tile (`maker`).
 */
export const PORTRAIT_SHELVES: { name: string; slots: number[]; maker?: boolean }[] = [
  { name: 'Originals', slots: [...run(firstOf('Original'), 6), ...run(firstOf('Cyberpunk'), 5)], maker: true },
  ...['5th Dimension', 'Anime', 'Crypto punks', 'Construction robots', 'Tron sports betting'].map((name) => ({ name, slots: run(firstOf(name), 12) })),
];

/** The stored id of a preset portrait, by its name. */
export function portraitPreset(name: string): string {
  const index = PORTRAITS.indexOf(name);
  if (index < 0) throw new Error(`No portrait is named ${name}.`);
  return `preset:${index}`;
}

export function isPortraitPreset(value: unknown): value is string {
  if (typeof value !== 'string' || !/^preset:(0|[1-9]\d*)$/.test(value)) return false;
  return Number(value.slice(7)) < PORTRAITS.length;
}

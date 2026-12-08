// Feature "seed-expansion": the seed question set (config/prompts.json) grew to 90 rotating
// questions, about three months of fresh boards for a new subreddit. Moderators get a "Question
// runway" panel: how many days of never-asked seed questions are left, which themes the set
// covers and what the next few days will ask. Contract for GET api/f/seed-expansion/runway.

export const SEED_EXPANSION_ID = 'seed-expansion'

export const SeedExpansionEndpoint = {
  Runway: 'api/f/seed-expansion/runway',
} as const

/** Upcoming days shown in the panel. */
export const RUNWAY_PREVIEW_DAYS = 5

export type RunwayNext = {
  day: number
  prompt: string
  /** 'queue' = moderator or community question; 'seed' = rotation. A special day may still replace a seed. */
  source: 'queue' | 'seed'
  /** Theme id of a seed question, else null. */
  theme: string | null
}

export type RunwayRsp = {
  currentDay: number
  /** Questions in the seed rotation. */
  seedTotal: number
  /** Seed questions per theme, largest first. */
  themes: {theme: string; count: number}[]
  /** Pass through the rotation the current day is in (1 = first). */
  loop: number
  /** Days after today that still get a seed question never asked here. */
  freshDaysLeft: number
  /** Questions waiting in the moderator/community queue. */
  queued: number
  next: RunwayNext[]
}

/** StateRsp.extras['seed-expansion'] for logged-in users: UI hint only (the route checks again). */
export type SeedExpansionExtras = {isMod: boolean}

/**
 * Pure. Day d asks seed (d - 1) mod total, whether or not a queued question took the slot, so
 * the first loop ends after day `total`.
 */
export function seedRunway(
  currentDay: number,
  total: number,
): {loop: number; freshDaysLeft: number} {
  if (total <= 0 || currentDay < 1) return {loop: 1, freshDaysLeft: 0}
  return {
    loop: Math.floor((currentDay - 1) / total) + 1,
    freshDaysLeft: Math.max(0, total - currentDay),
  }
}

/** "29 days of fresh questions left" / "Fresh questions used up". */
export function runwayHeadline(freshDaysLeft: number): string {
  if (freshDaysLeft <= 0) return 'Every seed question has been asked'
  return `${freshDaysLeft} day${freshDaysLeft === 1 ? '' : 's'} of fresh questions left`
}

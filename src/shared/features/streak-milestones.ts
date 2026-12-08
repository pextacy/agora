// Streak milestones (feature "streak-milestones"): a celebration card the first time a player's
// streak reaches 3, 7, 14, 30, 50 or 100 days, with spoiler-free share text. Contract for
// POST api/f/streak-milestones/seen, StateRsp.extras['streak-milestones'] and
// GuessRsp.extras['streak-milestones'] (finish).

export const StreakMilestonesEndpoint = {
  /** POST {milestone}: the client showed the card; it is not offered again. */
  Seen: 'api/f/streak-milestones/seen',
} as const

export const STREAK_MILESTONES = [3, 7, 14, 30, 50, 100] as const
export type StreakMilestone = (typeof STREAK_MILESTONES)[number]

export function isStreakMilestone(v: unknown): v is StreakMilestone {
  return (
    typeof v === 'number' &&
    (STREAK_MILESTONES as readonly number[]).includes(v)
  )
}

/** Milestones at or below `streak`. */
export function milestonesReached(streak: number): StreakMilestone[] {
  return STREAK_MILESTONES.filter(m => m <= streak)
}

/** The next milestone above `streak`, or null past the last. */
export function nextMilestone(streak: number): StreakMilestone | null {
  return STREAK_MILESTONES.find(m => m > streak) ?? null
}

export function milestoneIcon(m: StreakMilestone): string {
  if (m >= 100) return '🏛️'
  if (m >= 50) return '👑'
  if (m >= 30) return '🏆'
  if (m >= 14) return '⭐'
  if (m >= 7) return '🔥'
  return '✨'
}

export function milestoneTitle(m: StreakMilestone): string {
  return `${m}-day streak`
}

/** One plain line for the card. */
export function milestoneLine(m: StreakMilestone): string {
  switch (m) {
    case 3:
      return 'Three days in a row. A habit is starting.'
    case 7:
      return 'A full week of guessing with the crowd.'
    case 14:
      return 'Two weeks without missing a day.'
    case 30:
      return 'A month of daily boards.'
    case 50:
      return 'Fifty days in a row.'
    case 100:
      return 'One hundred days in the Agora.'
  }
}

/** Spoiler-free share text: no prompt, no answers. */
export function milestoneShareText(
  m: StreakMilestone,
  subreddit: string,
): string {
  const sub = subreddit ? ` in r/${subreddit}` : ''
  return `${milestoneIcon(m)} ${m}-day Agora streak${sub}. One question a day, answered by the crowd.`
}

export type MilestoneReached = {milestone: StreakMilestone; at: number}

export type StreakMilestonesExtras = {
  current: number
  next: StreakMilestone | null
  reached: MilestoneReached[]
  /** Highest reached milestone not yet shown; null when nothing to celebrate. */
  pending: StreakMilestone | null
}

export type StreakMilestonesSeenReq = {milestone: number}
export type StreakMilestonesSeenRsp = {ok: true}

export function isStreakMilestonesExtras(
  v: unknown,
): v is StreakMilestonesExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as StreakMilestonesExtras
  return (
    typeof x.current === 'number' &&
    Array.isArray(x.reached) &&
    (x.pending === null || isStreakMilestone(x.pending))
  )
}

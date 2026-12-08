// Original thinker (feature "originality"): contract for GET api/f/originality/me,
// POST api/f/originality/seen, POST api/f/originality/clear and the extras payload in
// StateRsp.extras.originality. At rollover every answer that nobody else gave (a group of one
// after clustering and mod decisions) earns its author an "original thought".

export const OriginalityEndpoint = {
  /** GET: the player's lifetime originality stats and their last few unique answers. */
  Me: 'api/f/originality/me',
  /** POST {}: marks the latest original thought as seen (clears the hub badge). */
  Seen: 'api/f/originality/seen',
  /** POST {confirm: true}: forgets the player's originality record. */
  Clear: 'api/f/originality/clear',
} as const

/** Unique answers kept (and shown) per player. */
export const ORIGINALITY_RECENT_MAX = 5
/** Days with fewer answers than this do not count: with a tiny crowd everything is unique. */
export const ORIGINALITY_MIN_ANSWERS = 5

/** One of the player's own unique answers. */
export type OriginalItem = {
  /** Day the answer was given on. */
  day: number
  /** That day's prompt. */
  prompt: string
  /** The player's answer (display-cleaned). */
  answer: string
}

export type OriginalityStats = {
  /** Lifetime original thoughts. */
  originals: number
  /** Closed days the player answered on that counted (enough answers that day). */
  days: number
  /** Whole-number percent of counted days with an original thought (0 when days = 0). */
  percent: number
  /** Day of the latest original thought, or null. */
  lastDay: number | null
}

/** Community figures for one closed day (no user data). */
export type OriginalityDayStats = {
  day: number
  /** Answers given that day. */
  answers: number
  /** Answers nobody else gave. */
  originals: number
  /** False when the day had too few answers to count. */
  counted: boolean
}

export type OriginalityMeRsp = {
  stats: OriginalityStats
  /** The player's own latest unique answers, newest first (never anyone else's). */
  recent: OriginalItem[]
  /** Figures for the last closed day, or null when unknown. */
  lastClosed: OriginalityDayStats | null
  /** True when an original thought arrived since the panel was last opened. */
  unseen: boolean
}

export type OriginalitySeenRsp = {unseen: false}
export type OriginalityClearRsp = {cleared: true}

/** StateRsp.extras.originality (logged-in players only). */
export type OriginalityExtras = OriginalityStats & {unseen: boolean}

/** Whole-number percent of `days` with an original thought, clamped to 0..100. */
export function originalityPercent(originals: number, days: number): number {
  if (!(days > 0) || !(originals > 0)) return 0
  return Math.max(0, Math.min(100, Math.round((originals / days) * 100)))
}

/** A short title for the player's originality level (used by the hub panel). */
export function thinkerTitle(stats: OriginalityStats): string {
  if (stats.originals === 0) return 'Crowd thinker'
  if (stats.days >= 5 && stats.percent >= 50) return 'Free spirit'
  if (stats.originals >= 10) return 'Original thinker'
  if (stats.originals >= 3) return 'Independent mind'
  return 'Spark of originality'
}

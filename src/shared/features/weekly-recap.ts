// Feature "weekly-recap": contract for GET api/f/weekly-recap/card and the StateRsp extras.

export const WeeklyRecapEndpoint = {
  /** GET ?end=<board day> (optional): the week of boards ending at that day. */
  Card: 'api/f/weekly-recap/card',
} as const

/** Number of board days in one recap. */
export const RECAP_DAYS = 7

export type RecapConsensus = 'unanimous' | 'split' | 'chaotic'

/** One answer group on a recap day. */
export type RecapAnswer = {label: string; share: number}

/** One closed day (its board) in the recap. */
export type RecapDay = {
  /** Day whose answers built the board. */
  day: number
  prompt: string
  /** UTC date (YYYY-MM-DD) the question was asked, or null if unknown. */
  date: string | null
  /** Theme of the seed prompt (content feature), null for mod-queued prompts. */
  category: string | null
  /** Seeded boards use illustrative answers; they carry no answers here and never count in highlights. */
  seeded: boolean
  /** Valid answers that built the board (null for seeded boards). */
  answers: number | null
  /** Players who finished the guess game on this board. */
  players: number
  /** Up to three most popular answers (empty for seeded boards). */
  top: RecapAnswer[]
  /** Share of all answers covered by the board's tiles (null for seeded). */
  coverage: number | null
  consensus: RecapConsensus | null
}

export type RecapTrait = {
  id: string
  emoji: string
  name: string
  /** Sentence built from the week's real numbers. */
  blurb: string
}

export type RecapPostInfo = {
  url: string
  fromDay: number
  toDay: number
  postedAt: number
}

export type WeeklyRecapRsp = {
  subreddit: string
  /** First and last board day covered (inclusive); toDay < fromDay when there is nothing yet. */
  fromDay: number
  toDay: number
  /** Oldest first. Days whose board is missing are skipped. */
  days: RecapDay[]
  /** Days with a real (non-seeded) board. */
  realDays: number
  /** Day numbers of the highlights (real boards only), null when fewer than 2 real days. */
  mostUnanimous: number | null
  mostDivisive: number | null
  /** At most 3, strongest first; empty when there is not enough data. */
  traits: RecapTrait[]
  totals: {answers: number; plays: number}
  /** Navigation: previous/next week boundaries exist. */
  hasPrev: boolean
  hasNext: boolean
  /** Latest weekly recap post submitted to the subreddit, if any. */
  latestPost: RecapPostInfo | null
}

/** StateRsp.extras['weekly-recap']. */
export type WeeklyRecapExtras = {latestPost: RecapPostInfo | null}

export const consensusLabel: Record<RecapConsensus, string> = {
  unanimous: 'Unanimous',
  split: 'Split',
  chaotic: 'Chaotic',
}

/** Short UTC weekday name for a YYYY-MM-DD date ('' if invalid). */
export function recapWeekday(date: string | null): string {
  if (!date) return ''
  const t = Date.parse(`${date}T12:00:00Z`)
  if (!Number.isFinite(t)) return ''
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][
    new Date(t).getUTCDay()
  ] as string
}

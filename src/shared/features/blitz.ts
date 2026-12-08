// Blitz (feature "blitz"): a 60-second practice round on one past board. Answers are shown one at
// a time, a mix of real answers and plausible misses (what players wrongly guessed that day, or
// answers from other boards); the player taps "On the board" or "Not on it". The server holds
// the truth for each item and scores every call. No effect on streaks or leaderboards.

export const BlitzEndpoint = {
  /** GET -> BlitzMeRsp. */
  Me: 'api/f/blitz/me',
  /** POST {} -> BlitzStartRsp. */
  Start: 'api/f/blitz/start',
  /** POST BlitzAnswerReq -> BlitzAnswerRsp. */
  Answer: 'api/f/blitz/answer',
  /** POST {sessionId} -> BlitzResult (ends the round; idempotent). */
  End: 'api/f/blitz/end',
} as const

export const BLITZ_DURATION_MS = 60_000
/** Calls arriving this long after the clock ran out still count (network latency). */
export const BLITZ_GRACE_MS = 2_000
/** Real answers per deck at most (the rest are misses). */
export const BLITZ_REAL_MAX = 10

export type BlitzItem = {index: number; text: string}

export type BlitzStats = {best: number; played: number}

export type BlitzMeRsp = {
  signedIn: boolean
  available: boolean
  stats: BlitzStats
}

export type BlitzStartRsp = {
  sessionId: string
  prompt: string
  seeded: boolean
  /** Items in the deck. */
  total: number
  item: BlitzItem
  durationMs: number
  remainingMs: number
  stats: BlitzStats
}

export type BlitzAnswerReq = {
  sessionId: string
  index: number
  onBoard: boolean
}

export type BlitzEndReason = 'time' | 'deck' | 'quit'

export type BlitzResult = {
  reason: BlitzEndReason
  score: number
  wrong: number
  answered: number
  total: number
  prompt: string
  /** The board's answers, now shown. */
  tiles: {label: string; share: number}[]
  stats: BlitzStats
  newBest: boolean
}

export type BlitzAnswerRsp = {
  /** 'expired' when the clock had already run out. */
  result: 'right' | 'wrong' | 'expired'
  /** Truth for the item just answered (null when expired). */
  wasOnBoard: boolean | null
  score: number
  wrong: number
  remainingMs: number
  next: BlitzItem | null
  done: BlitzResult | null
}

/** Pure: m:ss for a clock. */
export function formatBlitzClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

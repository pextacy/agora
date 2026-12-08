// Rank order (feature "rank-order"): a practice mini-game built from past boards. Five answers of
// one past board are shown shuffled, without shares; the player puts them in order of share and
// scores one point per answer in the right place. Shares stay on the server until the order is
// submitted. No effect on streaks or leaderboards.

export const RankOrderEndpoint = {
  /** GET -> RankOrderMeRsp. */
  Me: 'api/f/rank-order/me',
  /** POST {} -> RankOrderStartRsp. */
  Start: 'api/f/rank-order/start',
  /** POST RankOrderSubmitReq -> RankOrderSubmitRsp. */
  Submit: 'api/f/rank-order/submit',
} as const

export const RANK_ORDER_SIZE = 5

export type RankOrderStats = {
  played: number
  /** Rounds with every answer in place. */
  perfect: number
  /** Answers placed right over all rounds. */
  placed: number
}

export type RankOrderMeRsp = {
  signedIn: boolean
  available: boolean
  stats: RankOrderStats
}

export type RankOrderStartRsp = {
  sessionId: string
  prompt: string
  seeded: boolean
  /** Answer labels in a random order. */
  items: string[]
}

export type RankOrderSubmitReq = {
  sessionId: string
  /** Indexes into `items`, biggest share first. */
  order: number[]
}

export type RankOrderPlace = {label: string; share: number; right: boolean}

export type RankOrderSubmitRsp = {
  /** Answers in the right place. */
  correct: number
  total: number
  /** The player's order, with shares revealed. */
  places: RankOrderPlace[]
  /** The true order. */
  answer: {label: string; share: number}[]
  stats: RankOrderStats
}

/**
 * Pure: which places are right for shares listed in the player's order. Answers with equal
 * shares may swap places freely.
 */
export function rightPlaces(shares: readonly number[]): boolean[] {
  const sorted = [...shares].sort((a, b) => b - a)
  return shares.map((s, i) => s === sorted[i])
}

/** Pure: `order` with places i and j swapped. */
export function swapPlaces<T>(order: readonly T[], i: number, j: number): T[] {
  const out = [...order]
  if (i < 0 || j < 0 || i >= out.length || j >= out.length) return out
  const tmp = out[i] as T
  out[i] = out[j] as T
  out[j] = tmp
  return out
}

/** Pure: true when `order` is a permutation of 0..n-1. */
export function isPermutation(order: unknown, n: number): order is number[] {
  if (!Array.isArray(order) || order.length !== n) return false
  const seen = new Set<number>()
  for (const x of order) {
    if (typeof x !== 'number' || !Number.isInteger(x) || x < 0 || x >= n)
      return false
    seen.add(x)
  }
  return seen.size === n
}

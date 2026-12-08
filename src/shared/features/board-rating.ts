// Board rating (feature "board-rating"): after finishing a game, players rate how fair/fun the
// board was (1-5 stars, one rating per player per board, changeable). Contract for
// POST api/f/board-rating/rate, GET api/f/board-rating/summary (mods only) and the extras payload
// in StateRsp.extras['board-rating'] / GuessRsp.extras['board-rating'] (finish hook).

export const BoardRatingEndpoint = {
  Rate: 'api/f/board-rating/rate',
  Summary: 'api/f/board-rating/summary',
} as const

export const RATING_MIN = 1
export const RATING_MAX = 5
/** A board can be rated (or re-rated) until this many days after its post day. */
export const RATING_WINDOW_DAYS = 7
/** Days the moderator summary covers (current post day and the ones before it). */
export const RATING_SUMMARY_DAYS = 14

/** Count of ratings per star value: index 0 = 1 star ... index 4 = 5 stars. */
export type RatingDistribution = [number, number, number, number, number]

/** Community aggregate for one board. */
export type RatingAggregate = {
  count: number
  /** Mean stars rounded to 2 decimals; null with no ratings. */
  average: number | null
  distribution: RatingDistribution
}

/** StateRsp.extras['board-rating'] and the finish extras. */
export type BoardRatingExtras = RatingAggregate & {
  /** Post day of the rated board. */
  day: number
  /** This player's stars (1-5), or null when not rated yet / logged out. */
  mine: number | null
  /** True when this player may rate now (logged in, game finished, inside the window). */
  canRate: boolean
  /** UI hint only: the server re-checks on the summary route. */
  isMod: boolean
}

export type BoardRatingRateReq = {stars: number}
export type BoardRatingRateRsp = {extras: BoardRatingExtras}

/** One post day in the moderator summary. */
export type BoardRatingDay = RatingAggregate & {
  day: number
  /** Prompt of the board played on that day ('' when unknown). */
  prompt: string
  seeded: boolean
}

export type BoardRatingSummaryRsp = {
  currentDay: number
  /** Newest first; days without a board are omitted. */
  days: BoardRatingDay[]
  /** Aggregate over every listed day. */
  overall: RatingAggregate
}

/** True for an integer star value in [RATING_MIN, RATING_MAX]. */
export function isStars(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= RATING_MIN &&
    v <= RATING_MAX
  )
}

/** Builds the aggregate from a distribution (negative / non-finite buckets read as 0). */
export function aggregateOf(dist: readonly number[]): RatingAggregate {
  const d: RatingDistribution = [0, 0, 0, 0, 0]
  for (let i = 0; i < 5; i++) {
    const n = dist[i]
    d[i] =
      typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const count = d.reduce((a, b) => a + b, 0)
  const sum = d.reduce((a, n, i) => a + n * (i + 1), 0)
  return {
    count,
    average: count > 0 ? Math.round((sum / count) * 100) / 100 : null,
    distribution: d,
  }
}

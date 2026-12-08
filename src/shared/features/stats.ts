// Lifetime player stats (feature "stats"): contract for GET api/f/stats/me and the
// onFinish extras returned in GuessRsp.extras.stats.

export const StatsEndpoint = {
  Me: 'api/f/stats/me',
} as const

/** Score distribution buckets: 0–9, 10–19, … 80–89, 90+ (hard mode's bonus can push scores past 100). */
export const STATS_BUCKETS = 10
export const STATS_RECENT = 10

export function statsBucketOf(score: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0
  return Math.min(STATS_BUCKETS - 1, Math.floor(score / 10))
}

export function statsBucketLabel(i: number): string {
  return i >= STATS_BUCKETS - 1 ? `${i * 10}+` : `${i * 10} to ${i * 10 + 9}`
}

/** One finished game as remembered by the stats feature. */
export type StatsGame = {
  /** Post day the game was played on. */
  day: number
  /** Final score (after hints / hard mode adjustments) as recorded on the leaderboard. */
  score: number
  won: boolean
  /** Won without a single strike. */
  perfect: boolean
  found: number
  tiles: number
  hits: number
  misses: number
  /** Board came from seed data, not real answers. */
  seeded: boolean
  /** Epoch ms of the finish. */
  at: number
}

export type StatsSummary = {
  /** Day of the first game recorded by this feature (stats only cover games since then), null if none. */
  since: number | null
  played: number
  won: number
  /** Whole percent, null when no games. */
  winPct: number | null
  currentStreak: number
  bestStreak: number
  /** One decimal, null when no games. */
  avgScore: number | null
  bestScore: number | null
  bestScoreDay: number | null
  /** Boards cleared without a strike. */
  perfect: number
  tilesFound: number
  tilesTotal: number
  hits: number
  misses: number
  /** Whole percent hits / (hits + misses), null when no counted guesses. */
  accuracy: number | null
  /** Games played on seeded boards (included in all numbers above). */
  seededPlayed: number
  /** Count of games per score bucket (length STATS_BUCKETS). */
  distribution: number[]
  /** Up to STATS_RECENT most recent games, oldest first. */
  recent: StatsGame[]
}

export type StatsMeRsp =
  | {signedIn: false}
  | ({signedIn: true; currentDay: number} & StatsSummary)

/** GuessRsp.extras.stats when a game finishes. */
export type StatsFinishExtras = {
  /** True when this game set a new personal best score (and was not the first game). */
  newBest: boolean
  played: number
  score: number
}

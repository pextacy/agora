// Guess efficiency (feature "guess-efficiency"): per-game hit rate, guesses per answer found and
// strikes used, as a 30-day trend. Lifetime totals live in the stats feature; this only covers
// the trend window. Contract for GET api/f/guess-efficiency/trend.

export const GuessEfficiencyEndpoint = {
  Trend: 'api/f/guess-efficiency/trend',
} as const

export const GUESS_EFFICIENCY_ID = 'guess-efficiency'
/** Game days covered by the trend, today included. */
export const TREND_DAYS = 30
/** Fewest games needed before a direction (improving / slipping) is shown. */
export const TREND_MIN_GAMES = 4

export type EfficiencyPoint = {
  /** Post day of the game. */
  day: number
  /** Whole percent of counted guesses that hit. Null when no guesses were counted. */
  hitRate: number | null
  /** Counted guesses per answer found, one decimal. Null when nothing was found. */
  guessesPerFind: number | null
  strikes: number
  strikesMax: number
}

export type TrendDirection = 'better' | 'worse' | 'flat'

export type EfficiencyMetric = {
  /** Mean over the window (one decimal), null without data. */
  avg: number | null
  /** Second half against first half of the window; null with fewer than TREND_MIN_GAMES games. */
  direction: TrendDirection | null
}

export type GuessEfficiencyRsp =
  | {signedIn: false}
  | {
      signedIn: true
      currentDay: number
      firstDay: number
      /** Games in the window, oldest first. */
      points: EfficiencyPoint[]
      hitRate: EfficiencyMetric
      guessesPerFind: EfficiencyMetric
      strikes: EfficiencyMetric
    }

const round1 = (n: number) => Math.round(n * 10) / 10

/** Pure: mean of the non-null values, one decimal; null when there are none. */
export function mean(values: readonly (number | null)[]): number | null {
  const xs = values.filter((v): v is number => v !== null && Number.isFinite(v))
  if (xs.length === 0) return null
  return round1(xs.reduce((a, b) => a + b, 0) / xs.length)
}

/**
 * Pure: compares the mean of the later half of `values` with the earlier half. `higherIsBetter`
 * flips the meaning for metrics where less is better. Changes under `tolerance` are flat.
 */
export function direction(
  values: readonly (number | null)[],
  higherIsBetter: boolean,
  tolerance: number,
): TrendDirection | null {
  const xs = values.filter((v): v is number => v !== null && Number.isFinite(v))
  if (xs.length < TREND_MIN_GAMES) return null
  const half = Math.floor(xs.length / 2)
  const early = mean(xs.slice(0, half))
  const late = mean(xs.slice(xs.length - half))
  if (early === null || late === null) return null
  const d = late - early
  if (Math.abs(d) < tolerance) return 'flat'
  return d > 0 === higherIsBetter ? 'better' : 'worse'
}

/** Pure: builds one point from raw game numbers. */
export function pointOf(
  day: number,
  hits: number,
  misses: number,
  found: number,
  strikes: number,
  strikesMax: number,
): EfficiencyPoint {
  const guesses = hits + misses
  return {
    day,
    hitRate: guesses > 0 ? Math.round((hits / guesses) * 100) : null,
    guessesPerFind: found > 0 ? round1(guesses / found) : null,
    strikes,
    strikesMax,
  }
}

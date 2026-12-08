// Score distribution (feature "score-distribution"): contract for GET api/f/score-distribution/today
// and the extras payload in StateRsp.extras / GuessRsp.extras['score-distribution'] (finished
// players only). Also the pure maths the server and client share (buckets, percentile wording).

export const ScoreDistributionEndpoint = {
  Today: 'api/f/score-distribution/today',
} as const

/** Width of one histogram bucket in points (0–9, 10–19, ...). */
export const SCORE_BUCKET_SIZE = 10
/** Buckets kept at most; the last one is open-ended ("190+"). */
export const SCORE_BUCKETS_MAX = 20
/** Buckets always shown (0–99), so a quiet day still has a full axis. */
export const SCORE_BUCKETS_MIN = 10
/** Highest score the server stores; anything above is clamped (defensive). */
export const SCORE_MAX = 10_000

export type ScoreBucket = {
  /** Lowest score in the bucket (inclusive). */
  min: number
  /** Highest score in the bucket (inclusive); null for the open-ended last bucket. */
  max: number | null
  count: number
}

/** StateRsp.extras / GuessRsp.extras['score-distribution'] and the Today route body. */
export type ScoreDistributionView = {
  /** Post day the distribution belongs to. */
  postDay: number
  /** Players who finished this board. */
  total: number
  /** Your final score (as stored on the leaderboard). */
  score: number
  /** Index into `buckets` of your score. */
  bucket: number
  buckets: ScoreBucket[]
  /** Other players who scored lower / the same / higher than you. */
  below: number
  tied: number
  above: number
  /** Share (0–100) of the other players you outscored; null when you are the only finisher. */
  percentile: number | null
  /** "Top N%" rank band (1–100). */
  topPercent: number
  /** Mean final score, one decimal. */
  average: number
  /** Median final score. */
  median: number
}

export type ScoreDistributionRsp = {distribution: ScoreDistributionView}

/** Bucket index of a score (clamped into 0..SCORE_BUCKETS_MAX-1). */
export function bucketOf(score: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0
  return Math.min(SCORE_BUCKETS_MAX - 1, Math.floor(score / SCORE_BUCKET_SIZE))
}

/** "0 to 9", "100 to 109", "190+". */
export function bucketLabel(b: ScoreBucket): string {
  return b.max === null ? `${b.min}+` : `${b.min} to ${b.max}`
}

/** Ordinal suffix: 1st, 2nd, 3rd, 11th, 22nd... */
export function ordinal(n: number): string {
  const m100 = n % 100
  if (m100 >= 11 && m100 <= 13) return `${n}th`
  switch (n % 10) {
    case 1:
      return `${n}st`
    case 2:
      return `${n}nd`
    case 3:
      return `${n}rd`
    default:
      return `${n}th`
  }
}

/** One-line percentile sentence for the results card (also read by screen readers). */
export function percentileText(v: ScoreDistributionView): string {
  if (v.total <= 1 || v.percentile === null) {
    return 'You are the first to finish this board today. Check back later to see how you compare.'
  }
  const others = v.total - 1
  if (v.below === others) {
    return `Top score so far: you beat all ${others} other ${others === 1 ? 'player' : 'players'}.`
  }
  if (v.above === 0) {
    return `You share the top score with ${v.tied} other ${v.tied === 1 ? 'player' : 'players'}.`
  }
  return `You scored higher than ${v.percentile}% of players (${ordinal(v.percentile)} percentile, top ${v.topPercent}%).`
}

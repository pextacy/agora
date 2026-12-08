// Feature "insights": community comparison ("You beat 64% of today's players") and a
// board insights card (consensus meter, total answers, hardest tile). Contract for
// GET api/f/insights/summary, StateRsp.extras.insights and GuessRsp.extras.insights.

export const InsightsEndpoint = {
  Summary: 'api/f/insights/summary',
} as const

/** A tile's found rate is only shown once this many players finished the board. */
export const INSIGHTS_MIN_FINISHERS = 3

/** How the player's final score compares with everyone who finished this post's board. */
export type InsightsComparison = {
  /** Players on this post's leaderboard (finished games), including the viewer. */
  players: number
  /** The viewer's final score as stored on the leaderboard. */
  score: number
  /** 1-based competition rank (ties share a rank). */
  rank: number
  /** Other players with a strictly lower score. */
  below: number
  /** Other players with a strictly higher score. */
  above: number
  /** Other players with exactly the same score. */
  tied: number
  /** Whole percent of the OTHER players the viewer beat; null when the viewer is the only finisher. */
  beatPct: number | null
  /** Mean final score of all finishers, one decimal; null if it cannot be computed exactly. */
  average: number | null
  /** Median final score of all finishers (may end in .5). */
  median: number | null
}

export type InsightsConsensus = 'unanimous' | 'split' | 'chaotic'

/** Found rate of one tile among players who finished this board. */
export type InsightsTileRate = {
  /** 1-based rank on the board. */
  rank: number
  label: string
  /** Whole percent of the board's answers. */
  share: number
  /** Finishers who found it. */
  found: number
  /** Whole percent of finishers who found it. */
  foundPct: number
}

export type InsightsBoard = {
  /** The board came from seed data: shares are illustrative, not real answers. */
  seeded: boolean
  /** Valid answers the board was built from. */
  totalAnswers: number
  /** Tiles still on the board. */
  tiles: number
  /** #1 tile. */
  topLabel: string | null
  topShare: number
  /** #2 tile share (0 when absent). */
  secondShare: number
  /** Sum of the top 3 shares. */
  top3Share: number
  consensus: InsightsConsensus
  /** Players whose finish this feature counted (the denominator of found rates). */
  finishers: number
  /** Lowest found rate; null until INSIGHTS_MIN_FINISHERS finished or when every tile was found equally often. */
  hardest: InsightsTileRate | null
  /** Highest found rate (same rules as hardest). */
  easiest: InsightsTileRate | null
}

/** extras.insights in StateRsp / GuessRsp and the body of GET api/f/insights/summary. */
export type InsightsPayload = {
  /** Post day the data belongs to. */
  postDay: number
  /** Null when logged out, the game is not finished, or the score is not on the leaderboard. */
  comparison: InsightsComparison | null
  /** Null when there is no board, or the viewer has not finished (avoids spoilers). */
  board: InsightsBoard | null
  /** Epoch ms when computed. */
  at: number
}

export const INSIGHTS_CONSENSUS_TEXT: Record<
  InsightsConsensus,
  {label: string; blurb: string}
> = {
  unanimous: {
    label: 'Unanimous',
    blurb: 'One answer clearly dominated.',
  },
  split: {
    label: 'Split',
    blurb: 'A few favourites shared the vote.',
  },
  chaotic: {
    label: 'Chaotic',
    blurb: 'Answers were spread all over the place.',
  },
}

/**
 * Pure, deterministic consensus classification from board shares (percent of all answers).
 * Unanimous: #1 holds at least 40% and at least twice #2. Split: the top 3 together hold
 * at least 45%. Otherwise chaotic.
 */
export function insightsConsensusOf(
  topShare: number,
  secondShare: number,
  top3Share: number,
): InsightsConsensus {
  if (topShare >= 40 && topShare >= 2 * secondShare) return 'unanimous'
  if (top3Share >= 45) return 'split'
  return 'chaotic'
}

// Reveal recap (feature "reveal-recap"): after the game ends, the player's own guesses in order,
// hit or miss, with the tile each hit found. Explains the share grid square by square.
// Contract for GET api/f/reveal-recap/recap.

export const RevealRecapEndpoint = {
  Recap: 'api/f/reveal-recap/recap',
} as const

/** Most steps returned (strikes and board size keep real runs far below this). */
export const RECAP_MAX_STEPS = 64

export type RecapStep = {
  /** 1-based position, matching the square in the share grid. */
  n: number
  outcome: 'hit' | 'miss'
  /** What the player typed for a miss; null for a hit (hit text is not stored). */
  guess: string | null
  /** Current 1-based rank of the tile hit; null for a miss or a tile a moderator removed. */
  rank: number | null
  /** Label of the tile hit; null for a miss or a removed tile. */
  label: string | null
  /** Share of the tile hit in percent; null for a miss. */
  share: number | null
  /** Board points after this step (before hint or hard mode adjustments). */
  points: number
  /** Strikes used after this step. */
  strikes: number
}

export type RevealRecapRsp = {
  postDay: number
  prompt: string
  status: 'won' | 'lost'
  strikesMax: number
  steps: RecapStep[]
  /** Visible tiles the player never found, in rank order. */
  missed: {rank: number; label: string; share: number}[]
}

/** One share-grid square per step, in the same order as the share text. */
export function gridOf(steps: readonly Pick<RecapStep, 'outcome'>[]): string {
  return steps.map(s => (s.outcome === 'hit' ? '🟩' : '🟥')).join('')
}

/** Plain sentence for one step (also used as its screen reader label). */
export function stepText(s: RecapStep): string {
  if (s.outcome === 'miss') {
    const what = s.guess ? `“${s.guess}”` : 'A guess'
    return `${what} missed. Strike ${s.strikes}.`
  }
  if (s.label === null) {
    return `Hit an answer moderators later removed, +${s.share ?? 0} points.`
  }
  return `Found #${s.rank ?? '?'} ${s.label}, +${s.share ?? 0} points.`
}

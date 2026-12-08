// Golden guess (feature "golden-guess"): once per game a player may arm a golden charge before a
// guess. If that next counted guess hits, the final score gets a bonus of GOLDEN_BONUS_PERCENT of
// the tile's share; if it misses, nothing extra happens but the charge is spent.
// Contract for POST api/f/golden-guess/arm and StateRsp.extras / GuessRsp.extras['golden-guess'].

export const GoldenGuessEndpoint = {
  Arm: 'api/f/golden-guess/arm',
} as const

/** Bonus as a percent of the share of the tile the golden guess finds. */
export const GOLDEN_BONUS_PERCENT = 50

/**
 * ready: charge available, not armed. armed: the next counted guess is golden.
 * hit / miss: the charge was spent on that outcome.
 */
export type GoldenStatus = 'ready' | 'armed' | 'hit' | 'miss'

/** StateRsp.extras['golden-guess'] and GuessRsp.extras['golden-guess']. */
export type GoldenGuessExtras = {
  status: GoldenStatus
  /** Bonus points earned (only non-zero for 'hit'); added to the final score. */
  bonus: number
  percent: number
  /** 1-based current rank of the tile a golden hit found (null otherwise or if removed). */
  rank: number | null
  /** Label of that tile (null otherwise). */
  label: string | null
  /** True while the game is in progress. */
  playing: boolean
  /** True when the charge can be armed or disarmed right now. */
  canToggle: boolean
}

/** POST body: arm (true) or disarm (false) the golden charge. */
export type GoldenArmReq = {armed: boolean}
export type GoldenArmRsp = {extras: GoldenGuessExtras}

/** Bonus points for a golden hit on a tile with `share` percent (whole points, never negative). */
export function goldenBonus(share: number): number {
  if (!Number.isFinite(share) || share <= 0) return 0
  return Math.round((share * GOLDEN_BONUS_PERCENT) / 100)
}

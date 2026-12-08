// Hints + give up (feature "hints"): contract for POST api/f/hints/use, POST api/f/hints/give-up
// and the extras payload in StateRsp.extras.hints / GuessRsp.extras.hints.
import type {GuessView, StreakView} from '../api.ts'

export const HintsEndpoint = {
  Use: 'api/f/hints/use',
  GiveUp: 'api/f/hints/give-up',
} as const

/** Hints a player may use per game. */
export const HINTS_MAX = 2
/** Points deducted from the final score per hint used. */
export const HINT_COST = 5

/** One hint as the player sees it. */
export type HintView = {
  /** Current 1-based rank of the hinted tile; null if a mod removed it since. */
  rank: number | null
  /** First letter or digit of the tile's label, upper-cased. */
  first: string
  /** Letters + digits in the label (spaces and punctuation not counted). */
  letters: number
  /** Letter count of each word, e.g. [5, 7] for "Phone charger". */
  words: number[]
  /** True once the player found the hinted tile (or the game ended and it was revealed). */
  found: boolean
}

/** StateRsp.extras.hints and GuessRsp.extras.hints. */
export type HintsExtras = {
  used: number
  max: number
  cost: number
  /** Points the hints will cost (or did cost) at the end of the game. */
  penalty: number
  hints: HintView[]
  /** True when the player ended this game with "Reveal the board". */
  gaveUp: boolean
  /** True when another hint can be used right now (game in progress, hints left, hidden tiles left). */
  canHint: boolean
}

export type HintUseRsp = {hint: HintView; extras: HintsExtras}

export type GiveUpReq = {confirm: true}
export type GiveUpRsp = {
  state: GuessView
  streak: StreakView
  /** Final score after feature adjustments (as stored on the leaderboard). */
  finalScore: number
  /** Finish-hook extras (achievements, stats...) keyed by feature id, like GuessRsp.extras. */
  extras: {[featureId: string]: unknown}
}

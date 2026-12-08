// Survival (feature "survival"): a practice run across random past boards. The player has one
// pool of three strikes for the whole run; clearing a board (finding every answer) moves on to
// the next one. Boards cleared is the score. Guesses are checked on the server with the core
// matcher, and hidden answers are only sent once found or when the run ends. No effect on
// streaks or leaderboards.

export const SurvivalEndpoint = {
  /** GET -> SurvivalMeRsp. */
  Me: 'api/f/survival/me',
  /** POST {} -> SurvivalStartRsp. */
  Start: 'api/f/survival/start',
  /** POST SurvivalGuessReq -> SurvivalGuessRsp. */
  Guess: 'api/f/survival/guess',
  /** POST {sessionId} -> SurvivalResult (ends the run; idempotent). */
  End: 'api/f/survival/end',
} as const

export const SURVIVAL_STRIKES = 3
export const SURVIVAL_GUESS_MAX = 40

/** A tile as the player sees it. Hidden tiles have label/share null. */
export type SurvivalTile = {
  rank: number
  label: string | null
  share: number | null
  found: boolean
}

export type SurvivalBoardView = {
  day: number
  prompt: string
  seeded: boolean
  tiles: SurvivalTile[]
}

export type SurvivalStats = {
  /** Most boards cleared in one run. */
  best: number
  /** Answers found in that best run. */
  bestTiles: number
  played: number
}

export type SurvivalMeRsp = {
  signedIn: boolean
  available: boolean
  stats: SurvivalStats
}

export type SurvivalStartRsp = {
  sessionId: string
  board: SurvivalBoardView
  strikesLeft: number
  stats: SurvivalStats
}

export type SurvivalGuessReq = {sessionId: string; guess: string}

export type SurvivalGuessResult = 'hit' | 'miss' | 'repeat' | 'invalid'

export type SurvivalEndReason = 'strikes' | 'quit' | 'all'

export type SurvivalResult = {
  reason: SurvivalEndReason
  cleared: number
  tilesFound: number
  /** The board the run ended on, every answer shown. */
  lastBoard: SurvivalBoardView
  stats: SurvivalStats
  newBest: boolean
}

export type SurvivalGuessRsp = {
  result: SurvivalGuessResult
  /** The board being played after this guess (the next one after a clear). */
  board: SurvivalBoardView
  /** The board this guess cleared, fully shown; null otherwise. */
  clearedBoard: SurvivalBoardView | null
  strikesLeft: number
  cleared: number
  tilesFound: number
  done: SurvivalResult | null
}

/** Pure: true when run `a` beats run `b` (boards cleared, then answers found). */
export function isBetterSurvival(
  a: {cleared: number; tiles: number},
  b: {cleared: number; tiles: number},
): boolean {
  return a.cleared > b.cleared || (a.cleared === b.cleared && a.tiles > b.tiles)
}

// Combo meter (feature "combo"): contract for GET api/f/combo/me and the extras payload in
// StateRsp.extras.combo / GuessRsp.extras.combo. Display-only: combos never change the score.
// The meter is derived from the server's own guess history, so a client can never inflate it.

export const ComboEndpoint = {
  /** GET: the player's personal combo record (hub panel). */
  Me: 'api/f/combo/me',
} as const

/** Smallest run of consecutive hits shown as a combo ("x2"). */
export const COMBO_MIN = 2
/** Games kept in the personal "recent games" list. */
export const COMBO_RECENT_MAX = 14

/** Length of the run of hits at the end of `history` (the live combo). */
export function currentRun(history: readonly string[]): number {
  let n = 0
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i] !== 'hit') break
    n++
  }
  return n
}

/** Longest run of consecutive hits anywhere in `history`. */
export function longestRun(history: readonly string[]): number {
  let best = 0
  let run = 0
  for (const x of history) {
    run = x === 'hit' ? run + 1 : 0
    if (run > best) best = run
  }
  return best
}

/** Multiplier label for a run: "x3" from 3 hits, '' below COMBO_MIN. */
export function comboLabel(run: number): string {
  return Number.isFinite(run) && run >= COMBO_MIN ? `x${Math.floor(run)}` : ''
}

/** StateRsp.extras.combo and GuessRsp.extras.combo. */
export type ComboExtras = {
  /** Consecutive hits ending at the latest counted guess (0 after a miss). */
  current: number
  /** Longest run of this game so far (best combo of the game). */
  gameBest: number
  /** Player's best combo over all finished games (0 when none / logged out). */
  personalBest: number
  /** True while the game is in progress. */
  playing: boolean
  /** Present on the finishing guess (GuessRsp only): the game's combo was just recorded. */
  final?: ComboFinal
}

export type ComboFinal = {
  gameBest: number
  /** Personal best before this game. */
  previousBest: number
  /** Personal best after this game. */
  personalBest: number
  /** True when this game set a new personal best (gameBest > previousBest and >= COMBO_MIN). */
  newBest: boolean
}

export type ComboRecentGame = {day: number; best: number}

export type ComboProfile = {
  /** Best combo ever (0 = none yet). */
  best: number
  /** Post day the best combo was set on; null if none. */
  bestDay: number | null
  /** Finished games counted. */
  games: number
  /** Finished games with a combo of at least COMBO_MIN. */
  comboGames: number
  /** Average best combo per finished game, one decimal. */
  average: number
  /** Most recent finished games first, at most COMBO_RECENT_MAX. */
  recent: ComboRecentGame[]
}

export type ComboMeRsp = {profile: ComboProfile}

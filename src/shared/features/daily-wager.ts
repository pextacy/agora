// Daily wager (feature "daily-wager"): before the first guess on today's post a player may wager
// how many answers they will find (WAGER_MIN..WAGER_MAX, capped at the board size). When the game
// ends, finding at least that many earns wager² laurel points (the feature's own currency, never
// the leaderboard score); falling short costs nothing.
// Contract for POST api/f/daily-wager/place, GET api/f/daily-wager/record and the extras payload
// in StateRsp.extras / GuessRsp.extras['daily-wager'].

export const DailyWagerEndpoint = {
  Place: 'api/f/daily-wager/place',
  Record: 'api/f/daily-wager/record',
} as const

export const WAGER_MIN = 1
export const WAGER_MAX = 8
/** Recent settled wagers kept per player (hub panel history). */
export const WAGER_RECENT_MAX = 14

/**
 * open: no wager yet and one can still be placed (today's post, before the first guess).
 * placed: a wager is set; it can be changed until the first counted guess (see canChange).
 * won / lost: the game ended and the wager was settled.
 * none: no wager on this game, and the window has passed (or this is an older post).
 */
export type WagerStatus = 'open' | 'placed' | 'won' | 'lost' | 'none'

/** A player's lifetime wager record. */
export type WagerTotals = {
  /** Laurel points earned in total. */
  points: number
  /** Wagers settled (won + lost). */
  wagers: number
  won: number
  lost: number
  /** Largest wager ever won (0 if none). */
  bestWin: number
  /** Consecutive won wagers, most recent first (a lost wager resets it). */
  streak: number
}

/** One settled wager, newest first in WagerRecordRsp.recent. */
export type WagerRecentEntry = {
  /** Post day the wager was played on. */
  day: number
  wager: number
  found: number
  won: boolean
  points: number
}

/** StateRsp.extras['daily-wager'] and GuessRsp.extras['daily-wager']. */
export type DailyWagerExtras = {
  loggedIn: boolean
  status: WagerStatus
  /** The player's wager on this game, or null. */
  wager: number | null
  min: number
  /** Highest wager allowed on this board (WAGER_MAX, or fewer on a small board). */
  max: number
  /** True when a wager can be placed, changed or withdrawn right now. */
  canChange: boolean
  /** False on older posts: wagers are only taken on today's board. */
  eligible: boolean
  /** True while the game is in progress. */
  playing: boolean
  /** Answers found so far (or at the end, once settled). */
  found: number
  /** Laurel points this wager pays if it comes in (wager²), 0 without a wager. */
  potential: number
  /** Laurel points earned on this game (only non-zero for 'won'). */
  earned: number
  /** Lifetime record; null when logged out. */
  totals: WagerTotals | null
}

/** POST body: a whole number WAGER_MIN..max, or null to withdraw the wager. */
export type WagerPlaceReq = {wager: number | null}
export type WagerPlaceRsp = {extras: DailyWagerExtras}

export type WagerRecordRsp = {
  totals: WagerTotals
  recent: WagerRecentEntry[]
}

/** Laurel points a won wager pays: the wager squared (0 for anything invalid). */
export function laurelPoints(wager: number): number {
  if (!Number.isInteger(wager) || wager < WAGER_MIN || wager > WAGER_MAX) {
    return 0
  }
  return wager * wager
}

/** Highest wager allowed on a board with `tiles` visible answers. */
export function wagerMax(tiles: number): number {
  if (!Number.isFinite(tiles) || tiles < WAGER_MIN) return 0
  return Math.min(WAGER_MAX, Math.floor(tiles))
}

export function emptyTotals(): WagerTotals {
  return {points: 0, wagers: 0, won: 0, lost: 0, bestWin: 0, streak: 0}
}

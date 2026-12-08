// Feature "popular-misses": "Everyone also guessed…" — the most common wrong guesses on a board.
// Contract for StateRsp.extras['popular-misses'], GuessRsp.extras['popular-misses'] and the
// api/f/popular-misses/* endpoints. Only sent once the viewer's own game is over.

export const PopularMissesEndpoint = {
  /** GET: top wrong guesses of the viewed post's board. The player's game must be over. */
  Top: 'api/f/popular-misses/top',
  /** POST {text} — moderators only: hides one wrong guess from this board's list. */
  Hide: 'api/f/popular-misses/hide',
} as const

/** Entries shown in the card. */
export const POPULAR_MISSES_TOP = 10
/**
 * A wrong guess is only shown once at least this many players made it, so one player can
 * never put their own text in front of everyone.
 */
export const POPULAR_MISSES_MIN_COUNT = 2

export type PopularMissEntry = {
  /** Normalised guess text (lowercase, trimmed, single spaces). */
  text: string
  /** Players who made this wrong guess (each player counts once per guess). */
  count: number
  /** True when the viewer also made this wrong guess. */
  mine: boolean
}

/** StateRsp / GuessRsp extras and the Top response. */
export type PopularMissesExtras = {
  /** Day whose answers built the board (post day - 1). */
  boardDay: number
  /** Top wrong guesses, most common first (at most POPULAR_MISSES_TOP). */
  entries: PopularMissEntry[]
  /** Wrong guesses recorded on this board in total (all players, all texts). */
  totalMisses: number
  /** True when the viewer may hide entries. */
  isMod: boolean
}

export type PopularMissesHideReq = {text: string}
export type PopularMissesHideRsp = PopularMissesExtras

/** Lowercase, trimmed, single-spaced form used as the counted member. Pure. */
export function normaliseMissText(raw: string): string {
  if (typeof raw !== 'string') return ''
  return raw
    .normalize('NFC')
    .replace(/[\p{Cc}​-‏‪-‮⁠⁦-⁩﻿]/gu, ' ')
    .toLocaleLowerCase('en-US')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** "1 player" / "12 players". */
export function popularMissCountText(n: number): string {
  const v = Math.max(0, Math.round(n))
  return `${v} ${v === 1 ? 'player' : 'players'}`
}

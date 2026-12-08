// Feature "on-this-day": "One week ago r/sub said..." A card with the real boards from 7 and 30
// days ago (top answers and shares), only once those boards are fully public: archived and past
// the leaderboard credit window, the same rule that opens archive practice.
// Contract for GET api/f/on-this-day/card. isBoardPublic / toArchiveDay are shared with the
// prompt-search and board-records features.

import type {ArchiveDay} from './archive.ts'
import {isCreditablePostDay} from './leaderboards.ts'

export const ON_THIS_DAY_ID = 'on-this-day'

export const OnThisDayEndpoint = {
  Card: 'api/f/on-this-day/card',
} as const

/** How far back the card looks, in game days. */
export const ON_THIS_DAY_OFFSETS = [7, 30] as const

/** Top answers shown per board. */
export const ON_THIS_DAY_TILES = 3

export type OnThisDayTile = {rank: number; label: string; share: number}

export type OnThisDayEntry = {
  /** Game days before the current day. */
  ago: number
  /** Day the question was asked (the board's day). */
  day: number
  prompt: string
  totalAnswers: number
  /** Visible tiles on the board (after mod removals). */
  tileCount: number
  tiles: OnThisDayTile[]
}

export type OnThisDayRsp = {
  subreddit: string
  entries: OnThisDayEntry[]
}

/**
 * True once a board's answers may be shown to anyone: it is not today's live board and its post
 * (day + 1) no longer earns leaderboard credit. Same rule as archive practice.
 */
export function isBoardPublic(day: number, currentDay: number): boolean {
  return (
    Number.isInteger(day) &&
    day >= 0 &&
    day <= currentDay - 2 &&
    !isCreditablePostDay(day + 1, currentDay)
  )
}

/** "One week ago", "30 days ago", "Yesterday". */
export function agoText(ago: number): string {
  if (ago === 1) return 'Yesterday'
  if (ago === 7) return 'One week ago'
  if (ago === 14) return 'Two weeks ago'
  return `${ago} days ago`
}

/** Archive entry for a public board, enough to open archive practice on it. */
export function toArchiveDay(b: {
  day: number
  prompt: string
  seeded: boolean
  totalAnswers: number
  tileCount: number
}): ArchiveDay {
  return {
    day: b.day,
    postDay: b.day + 1,
    prompt: b.prompt,
    seeded: b.seeded,
    totalAnswers: b.totalAnswers,
    tiles: b.tileCount,
    players: null,
    myScore: null,
    realStatus: 'none',
    postUrl: null,
    practiceOpen: true,
  }
}

import {isoWeekId, isoWeekStart} from '../util.ts'
// Feature "leaderboards": weekly (ISO week, UTC) + all-time leaderboards and the rivalry line.
// Types shared by src/server/features/leaderboards.ts and src/client/leaderboard.ts.

export const LB_SCOPES = ['today', 'week', 'all'] as const
export type LbScope = (typeof LB_SCOPES)[number]

export function isLbScope(v: unknown): v is LbScope {
  return typeof v === 'string' && (LB_SCOPES as readonly string[]).includes(v)
}

/** A ranked player. `games` = finished games counted in this scope (1 for 'today'). */
export type LbEntry = {
  rank: number
  username: string
  score: number
  games: number
}

/** A neighbour of the player in the ranking; `gap` = absolute point difference to the player. */
export type LbRival = {
  rank: number
  username: string
  score: number
  gap: number
}

/** GET api/f/leaderboards/board?scope=today|week|all */
export type LbBoardRsp = {
  scope: LbScope
  /** Human label of the period ("Day 12", "Dec 1 – Dec 7", "All time"). */
  label: string
  /** ISO week id for 'week' ("2026-W49"), the day number for 'today', '' for 'all'. */
  period: string
  /** Players ranked in this scope. */
  players: number
  entries: LbEntry[]
  /** The caller's position; null when logged out or not ranked in this scope. */
  me: {rank: number; score: number; games: number} | null
  /** Players directly above / below the caller (null at the edges or when unranked). */
  rivals: {above: LbRival | null; below: LbRival | null}
  loggedIn: boolean
  /** 'week': epoch ms when the weekly board resets (next Monday 00:00 UTC). */
  resetsAt: number | null
  /** 'week': last week's podium (up to 3), shown while the new week is young. */
  previous: LbEntry[] | null
}

/** Payload of GuessRsp.extras.leaderboards when a game finishes (what was credited). */
export type LbFinishExtras = {
  credited: boolean
  weekScore: number | null
  allScore: number | null
}

const dayMs = 24 * 60 * 60 * 1000

const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

function shortDate(ms: number): string {
  const d = new Date(ms)
  return `${months[d.getUTCMonth()] ?? ''} ${d.getUTCDate()}`
}

/** "Dec 1 to Dec 7" for the ISO week containing `ms` (UTC). */
export function isoWeekLabel(ms: number): string {
  const monday = isoWeekStart(ms)
  return `${shortDate(monday)} to ${shortDate(monday + 6 * dayMs)}`
}

/**
 * Days after a board's post day during which finishing it still earns weekly / all-time
 * credit (1 = today's post plus yesterday's, for games that straddle the rollover).
 * Older posts stay playable but no longer score here, and only those are open to
 * archive practice, so practice can never reveal a board that still earns credit.
 */
export const CREDIT_GRACE_DAYS = 1

/** True while a finish on the post of `postDay` earns weekly / all-time credit. */
export function isCreditablePostDay(
  postDay: number,
  currentDay: number,
): boolean {
  return postDay >= currentDay - CREDIT_GRACE_DAYS
}

export {isoWeekId, isoWeekStart}

// Community goal (feature "community-goal"): "If N players finish today's board, everyone who
// played earns a 🌿 laurel." Contract for GET api/f/community-goal/history and the extras payload
// in StateRsp.extras['community-goal'] / GuessRsp.extras['community-goal'].

export const CommunityGoalEndpoint = {
  /** GET: the last GOAL_HISTORY_DAYS goals (newest first), your laurels and today's goal. */
  History: 'api/f/community-goal/history',
} as const

/** The goal never asks for fewer finishers than this. */
export const GOAL_MIN = 10
/** The goal never asks for more finishers than this (sanity cap). */
export const GOAL_MAX = 100_000
/** Share of the recent average daily players the goal asks to finish. */
export const GOAL_SHARE = 0.75
/** Days of player counts averaged to set the next goal. */
export const GOAL_WINDOW_DAYS = 7
/** Days listed in the hub history panel. */
export const GOAL_HISTORY_DAYS = 14

/** StateRsp.extras['community-goal'] and GuessRsp.extras['community-goal']. */
export type CommunityGoalExtras = {
  /** Game day of the goal (the current day's board). */
  day: number
  /** Finishers needed. */
  target: number
  /** Players who finished today's board so far. */
  finishers: number
  /** Distinct players who made at least one guess on today's board. */
  players: number
  achieved: boolean
  /** Epoch ms when the goal was reached, or null. */
  achievedAt: number | null
  /** The requesting player made at least one guess on today's board (false when logged out). */
  played: boolean
  /** Goal reached and the player played: today's laurel is (or will be) theirs. */
  earned: boolean
  /** Lifetime laurels of the requesting player; null when logged out. */
  laurels: number | null
  /** True only on the finishing guess that completed the goal. */
  achievedNow: boolean
}

/** One day of goal history. */
export type CommunityGoalDay = {
  day: number
  target: number
  finishers: number
  players: number
  achieved: boolean
  /** The requesting player played that day's board. */
  youPlayed: boolean
  /** The requesting player earned a laurel that day. */
  youEarned: boolean
}

export type CommunityGoalHistoryRsp = {
  /** Newest first; days without any goal record are omitted. */
  days: CommunityGoalDay[]
  /** Goals reached among `days`. */
  achievedCount: number
  /** Lifetime laurels of the requesting player. */
  laurels: number
  /** Today's goal (same shape as the state extras), or null if unavailable. */
  today: CommunityGoalExtras | null
}

/** Whole-number percent of the goal reached, clamped to 0..100. */
export function goalPercent(finishers: number, target: number): number {
  if (!Number.isFinite(finishers) || !Number.isFinite(target) || target <= 0)
    return 0
  return Math.max(0, Math.min(100, Math.floor((finishers / target) * 100)))
}

/** Finishers still needed (never negative). */
export function goalRemaining(finishers: number, target: number): number {
  if (!Number.isFinite(finishers) || !Number.isFinite(target)) return 0
  return Math.max(0, Math.ceil(target) - Math.floor(finishers))
}

const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0

/** Runtime guard for untrusted extras payloads. */
export function isCommunityGoalExtras(v: unknown): v is CommunityGoalExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Record<string, unknown>
  return (
    isCount(x.day) &&
    isCount(x.target) &&
    x.target > 0 &&
    isCount(x.finishers) &&
    isCount(x.players) &&
    typeof x.achieved === 'boolean' &&
    (x.achievedAt === null || typeof x.achievedAt === 'number') &&
    typeof x.played === 'boolean' &&
    typeof x.earned === 'boolean' &&
    (x.laurels === null || isCount(x.laurels)) &&
    typeof x.achievedNow === 'boolean'
  )
}

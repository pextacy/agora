// Streak repair (feature "streak-repair"): a streak that broke in the last 48 hours (one or two
// missed game days) can be mended once every 30 game days for drachmas from the drachma-shop
// purse. The server checks everything; the client only sends the day it saw the offer on.

export const StreakRepairEndpoint = {
  Status: 'api/f/streak-repair/status',
  Repair: 'api/f/streak-repair/repair',
} as const

export const STREAK_REPAIR_ID = 'streak-repair'
/** Drachmas a repair costs. */
export const REPAIR_PRICE = 20
/** Game days between two repairs. */
export const REPAIR_COOLDOWN_DAYS = 30
/** Most missed game days a repair can cover (48 hours). */
export const REPAIR_MAX_MISSED = 2
/** Shortest streak worth repairing. */
export const REPAIR_MIN_STREAK = 2

export type RepairReason =
  /** A repair is on offer. */
  | 'ok'
  | 'logged-out'
  /** No broken streak within the window (or the streak is alive). */
  | 'none'
  /** A banked streak freeze will cover the gap when today's board is finished. */
  | 'freeze'
  /** Repaired too recently. */
  | 'cooldown'
  /** Already repaired today. */
  | 'done'

export type StreakRepairStatus = {
  reason: RepairReason
  price: number
  /** Drachmas in the purse (0 when logged out). */
  balance: number
  /** Streak length that would be restored (before today's game). */
  lostStreak: number
  /** Missed game days the repair covers. */
  missedDays: number[]
  /** First game day a repair is possible again, when on cooldown. */
  nextRepairDay: number | null
  /** Game day of the last repair, or null. */
  lastRepairDay: number | null
  currentDay: number
}

/** StateRsp.extras['streak-repair'] and GET api/f/streak-repair/status. */
export type StreakRepairStatusRsp = StreakRepairStatus

export type StreakRepairReq = {day: number}

export type StreakRepairRsp = {
  /** Streak after the repair. */
  current: number
  best: number
  balance: number
  /** True when this request found the repair already done (a retry). */
  already: boolean
}

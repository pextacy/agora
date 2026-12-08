// Streak freeze feature contract (server <-> client).

export const STREAK_FREEZE_ID = 'streak-freeze'
/** Most freezes a player can bank at once. */
export const STREAK_FREEZE_MAX = 2
/** A freeze is earned each time the streak reaches a multiple of this. */
export const STREAK_FREEZE_EVERY = 7
/** Number of game days shown in the calendar (5 weeks). */
export const STREAK_CALENDAR_DAYS = 35

/** StateRsp.extras['streak-freeze']. Null fields when logged out. */
export type StreakFreezeState = {
  loggedIn: boolean
  /** Freezes currently banked (0..max). */
  freezes: number
  max: number
  every: number
  /** Days of play until the streak hits the next multiple of `every` (0 if logged out / no streak). */
  nextEarnIn: number
  /** True when the player missed yesterday and a banked freeze will bridge it when they finish today's game. */
  pendingBridge: boolean
  /** Most recent missed day a freeze bridged, or null. */
  lastBridgedDay: number | null
  /** Day on which the most recent freeze was earned, or null. */
  lastEarnedDay: number | null
}

/** GuessRsp.extras['streak-freeze'] when a game finishes. */
export type StreakFreezeFinish = {
  /** A freeze was earned by this finish. */
  earned: boolean
  /** The streak hit a multiple of `every` but the bank was already full. */
  capped: boolean
  /** Missed day bridged by a freeze consumed in this finish, or null. */
  bridgedDay: number | null
  freezes: number
  max: number
  streak: number
}

export type StreakCalendarDay = {
  day: number
  /** Final score if a game on that day's post was finished, else null. */
  score: number | null
  /** True when the game was finished after its day had passed (does not count toward the streak). */
  late: boolean
  /** True when a streak freeze covered this (missed) day. */
  frozen: boolean
}

/** GET api/f/streak-freeze/calendar */
export type StreakCalendarRsp = {
  currentDay: number
  /** Oldest first, ending at currentDay; days < 1 are omitted. */
  days: StreakCalendarDay[]
  current: number
  best: number
  playedToday: boolean
  freezes: number
  max: number
  every: number
  nextEarnIn: number
  pendingBridge: boolean
  totalEarned: number
  totalUsed: number
}

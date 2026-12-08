// Weekly goal (feature "weekly-goal"): a player picks how many days a week they want to play
// (1 to 7). Weeks are blocks of seven game days (days 1-7, 8-14, ...), so they line up with the
// daily rollover rather than any time zone. Only on-time finishes (today's post) count.

export const WeeklyGoalEndpoint = {
  Me: 'api/f/weekly-goal/me',
  Set: 'api/f/weekly-goal/set',
} as const

export const WEEKLY_GOAL_ID = 'weekly-goal'
export const WEEK_DAYS = 7
export const GOAL_MIN = 1
export const GOAL_MAX = 7

/** 0-based week index of a game day (day 1 is the first day of week 0). */
export function weekOf(day: number): number {
  return Math.floor((Math.max(1, Math.floor(day)) - 1) / WEEK_DAYS)
}

/** First and last game day of a week. */
export function weekRange(week: number): {first: number; last: number} {
  const first = Math.max(0, Math.floor(week)) * WEEK_DAYS + 1
  return {first, last: first + WEEK_DAYS - 1}
}

/** True for a whole number in GOAL_MIN..GOAL_MAX. */
export function isGoal(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= GOAL_MIN &&
    v <= GOAL_MAX
  )
}

export type WeeklyGoalWeek = {
  week: number
  firstDay: number
  lastDay: number
  /** Game days of this week the player finished on time, ascending. */
  played: number[]
  /** Days of the week still open (today included when not yet played). */
  daysLeft: number
}

export type WeeklyGoalView = {
  loggedIn: boolean
  /** Chosen days per week, or null when no goal is set. */
  target: number | null
  currentDay: number
  /** Whether the player already finished today's board. */
  playedToday: boolean
  week: WeeklyGoalWeek
  /** True once this week's played days reach the target. */
  met: boolean
  /** True when the target can no longer be reached this week. */
  outOfReach: boolean
  /** Weeks in a row the goal was met, ending with the latest met week (this one or the last). */
  weekRun: number
  /** Weeks the goal was met in total (as far as the data goes back). */
  weeksMet: number
}

/** StateRsp.extras['weekly-goal'] and GET api/f/weekly-goal/me. */
export type WeeklyGoalRsp = WeeklyGoalView

export type WeeklyGoalSetReq = {target: number | null}

/** GuessRsp.extras['weekly-goal'] when a game finishes. */
export type WeeklyGoalFinish = {
  view: WeeklyGoalView
  /** This finish is the one that reached the week's target. */
  reachedNow: boolean
  /** This finish counted toward the week (an on-time finish). */
  counted: boolean
}

/** Pure: whether `target` can still be reached with `played` days done and `daysLeft` open. */
export function reachable(
  target: number,
  played: number,
  daysLeft: number,
): boolean {
  return played + daysLeft >= target
}

/** Short progress line, e.g. "3 of 4 days this week". */
export function progressText(played: number, target: number): string {
  return `${Math.min(played, target)} of ${target} day${target === 1 ? '' : 's'} this week`
}

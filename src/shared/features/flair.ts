// Feature "flair": streak flair rewards (#33) + Citizen of the Week (#34).
// Types shared by src/server/features/flair.ts and src/client/features/flair.ts.

export const FLAIR_ID = 'flair'

/** Streak lengths that earn a flair, ascending. */
export const FLAIR_MILESTONES = [3, 7, 14, 30] as const

/** Subreddit setting name (fragment settings.subreddit). */
export const FLAIR_SETTING = 'flairRewards'

/** Flair text for a streak milestone ("7-day Agora streak"). */
export function streakFlairText(milestone: number): string {
  return `${milestone}-day Agora streak`
}

export const CITIZEN_FLAIR_TEXT = 'Agora Citizen of the Week'

/** Citizen flair text set by earlier versions; still recognised so it can be taken back. */
const LEGACY_CITIZEN_FLAIR_TEXT = '🏛️ Agora Citizen of the Week'

/** True for the Citizen of the Week flair text, current or legacy. */
export function isCitizenFlairText(text: string | null | undefined): boolean {
  return text === CITIZEN_FLAIR_TEXT || text === LEGACY_CITIZEN_FLAIR_TEXT
}

/** Highest milestone <= streak (0 when none reached). */
export function milestoneFor(streak: number): number {
  let best = 0
  for (const m of FLAIR_MILESTONES) if (streak >= m) best = m
  return best
}

/** Next milestone strictly above `streak`, or null past the last one. */
export function nextMilestone(streak: number): number | null {
  for (const m of FLAIR_MILESTONES) if (streak < m) return m
  return null
}

/** A ranked weekly player (public: same data as the daily leaderboards). */
export type CitizenEntry = {username: string; score: number; games: number}

/** The current (or a past) Citizen of the Week. */
export type CitizenView = {
  /** Stable id of the pick ("d12-18"). */
  week: string
  username: string
  /** Total leaderboard score over the window. */
  score: number
  /** Games finished in the window that counted. */
  games: number
  /** First and last post day of the 7-day window. */
  fromDay: number
  toDay: number
  /** "Dec 1 to Dec 7" (UTC dates the window's days started), '' if unknown. */
  label: string
  pickedAt: number
  /** Top 3 of the window, the citizen first. */
  podium: CitizenEntry[]
  /** True when the caller is the citizen. */
  isYou: boolean
}

/** Why a flair was not changed. */
export type FlairSkip =
  | 'disabled' // subreddit setting flairRewards is off
  | 'opted-out' // the player asked us not to touch their flair
  | 'custom' // the player has their own flair: never overwritten
  | 'citizen' // they hold the Citizen flair this week; streak flair waits
  | 'no-username'
  | 'error'

/** The caller's flair status. */
export type FlairMe = {
  /** Highest streak milestone ever reached while playing (0 = none). */
  milestone: number
  /** Next milestone above the current streak, null past 30. */
  next: number | null
  /** Days of play until `next` (null when none). */
  daysToNext: number | null
  /** Flair text Agora set for this player and still considers its own, or null. */
  ourFlair: string | null
  /** True when the player asked Agora never to change their flair. */
  optedOut: boolean
  /** True when the last attempt found a flair the player chose themselves. */
  customFlair: boolean
}

/** StateRsp.extras.flair (and GuessRsp.extras.flair on finish, same shape + award). */
export type FlairState = {
  /** Subreddit setting: flair rewards enabled by the mods. */
  enabled: boolean
  citizen: CitizenView | null
  /** null when logged out. */
  me: FlairMe | null
  /** Present on the finish payload when a new streak milestone was reached in this game. */
  award?: FlairAward | null
}

export type FlairAward = {
  milestone: number
  text: string
  /** True when the flair was actually set on Reddit. */
  applied: boolean
  skipped: FlairSkip | null
}

/** GET api/f/flair/citizens: current citizen + recent ones. */
export type CitizenHistoryRsp = {
  current: CitizenView | null
  past: CitizenView[]
  enabled: boolean
}

/** POST api/f/flair/prefs */
export type FlairPrefsReq = {optOut: boolean}
export type FlairPrefsRsp = {
  me: FlairMe
  /** What happened to the Reddit flair as a result. */
  change: 'set' | 'removed' | 'none'
  skipped: FlairSkip | null
}

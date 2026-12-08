// Player profile card (feature "profile-card"): contract for GET api/f/profile-card/me,
// GET api/f/profile-card/lookup?username=<name>, POST api/f/profile-card/visibility and the
// finish payload in GuessRsp.extras['profile-card'].

export const ProfileCardEndpoint = {
  /** GET: your own card + visibility (login required). */
  Me: 'api/f/profile-card/me',
  /** GET ?username=<name>: another player's public card (login required). */
  Lookup: 'api/f/profile-card/lookup',
  /** POST ProfileVisibilityReq: show or hide your card from other players. */
  Visibility: 'api/f/profile-card/visibility',
} as const

/** Reddit username: 3–20 letters, digits, _ or -. */
export const PROFILE_USERNAME_RE = /^[A-Za-z0-9_-]{3,20}$/

/** Longest raw lookup input accepted before parsing (links, u/ prefixes...). */
export const PROFILE_LOOKUP_MAX_INPUT = 120

/**
 * Accepts "name", "u/name", "/u/name", "@name" or a reddit.com/user/name link; returns the
 * bare username, or null when the input is not a valid Reddit username.
 */
export function parseProfileUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (s.length === 0 || s.length > PROFILE_LOOKUP_MAX_INPUT) return null
  s = s.replace(/^https?:\/\//i, '')
  s = s.replace(/^(www\.|old\.|new\.|sh\.)?reddit\.com\//i, '')
  s = s.replace(/^\/?(u|user)\//i, '')
  s = s.replace(/^@/, '')
  s = s.replace(/[/?#].*$/, '')
  return PROFILE_USERNAME_RE.test(s) ? s : null
}

/** A player's card, computed from the games recorded since the feature first saw them. */
export type ProfileCardView = {
  username: string
  /** Games finished. */
  played: number
  wins: number
  /** Whole-number percent of games won (0 when none played). */
  winRate: number
  /** Highest final score; null before the first game. */
  bestScore: number | null
  /** Post day of the best score. */
  bestScoreDay: number | null
  /** Mean final score, one decimal (0 when none played). */
  averageScore: number
  /** Wins with no strikes. */
  perfect: number
  currentStreak: number
  bestStreak: number
  /** First post day this player finished a game; null before the first game. */
  memberSinceDay: number | null
  /** Most recent post day finished; null before the first game. */
  lastPlayedDay: number | null
}

/** GET api/f/profile-card/me */
export type ProfileMeRsp = {
  card: ProfileCardView
  /** True when you opted out: other players cannot look your card up. */
  hidden: boolean
  /** True when other players can currently find your card (played at least once, not hidden). */
  listed: boolean
  /** Current game day, for "Day N" labels. */
  currentDay: number
}

/** GET api/f/profile-card/lookup */
export type ProfileLookupRsp = {
  card: ProfileCardView
  /** True when you looked yourself up (your own card is shown even when hidden). */
  isYou: boolean
  currentDay: number
}

export type ProfileVisibilityReq = {hidden: boolean}
export type ProfileVisibilityRsp = {hidden: boolean; listed: boolean}

/** GuessRsp.extras['profile-card'] once a game finishes. */
export type ProfileFinishExtras = {
  played: number
  /** True when this game set a new best score (not on the first game). */
  newBest: boolean
}

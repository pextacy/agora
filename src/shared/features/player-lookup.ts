// Player lookup (feature "player-lookup"): moderators look up a player's game record by username
// to support moderation decisions. Only game facts are returned, never answers.

export const PLAYER_LOOKUP_ID = 'player-lookup'

export const PlayerLookupEndpoint = {
  /** GET ?username= -> PlayerLookupRsp (mods only). */
  Lookup: 'api/f/player-lookup/lookup',
} as const

/** Days of history looked at (user data is kept 30 days). */
export const LOOKUP_WINDOW_DAYS = 30
/** Recent games listed. */
export const LOOKUP_RECENT_MAX = 10
export const LOOKUP_INPUT_MAX = 40

export type LookupGame = {postDay: number; score: number}

export type LookupFlag = {
  postDay: number
  status: 'pending' | 'approved' | 'banned'
  reasons: string[]
}

export type LookupBan = {
  /** Epoch ms when the ban ends. */
  until: number
  reason: string
  /** Moderator who set it ('' if unknown). */
  by: string
}

export type PlayerLookupRsp = {
  username: string
  windowDays: number
  /** Finished games in the window. */
  daysPlayed: number
  /** Latest first, at most LOOKUP_RECENT_MAX. */
  recent: LookupGame[]
  bestScore: number | null
  streak: {current: number; best: number} | null
  /** Tiles this player reported in the window, and on how many boards. */
  reports: {tiles: number; boards: number}
  /** Anti-cheat flags in the window, latest first. */
  flags: LookupFlag[]
  /** Banned from answering (mod dashboard). */
  answerBan: LookupBan | null
  /** Hidden from leaderboards (anti-cheat). */
  leaderboardBan: LookupBan | null
}

/** stateExtras: UI hint only; the route re-checks. */
export type PlayerLookupExtras = {isMod: boolean}

/** Strips "u/" and spaces; returns '' unless it is a Reddit-shaped username. */
export function parseLookupName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const t = raw
    .trim()
    .replace(/^\/?u\//i, '')
    .trim()
  return /^[A-Za-z0-9_-]{3,20}$/.test(t) ? t : ''
}

export function isPlayerLookupExtras(v: unknown): v is PlayerLookupExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as Record<string, unknown>).isMod === 'boolean'
  )
}

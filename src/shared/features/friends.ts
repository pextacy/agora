// Friends (feature "friends"): follow other players by username and compare today's scores.
// Contract for GET api/f/friends/list, POST api/f/friends/follow, POST api/f/friends/unfollow and
// the extras payload in StateRsp.extras.friends / GuessRsp.extras.friends (finish hook).

export const FRIENDS_ID = 'friends'

export const FriendsEndpoint = {
  List: 'api/f/friends/list',
  Follow: 'api/f/friends/follow',
  Unfollow: 'api/f/friends/unfollow',
} as const

/** Most players one user may follow. */
export const FRIENDS_MAX = 50

/** Reddit usernames: 3-20 letters, digits, '_' or '-'. */
export const USERNAME_RE = /^[A-Za-z0-9_-]{3,20}$/

/**
 * Normalises what a player typed into a bare username ("u/Name", "/u/Name", "@Name",
 * "reddit.com/user/Name" all become "Name"); null if it cannot be a Reddit username.
 */
export function parseUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (s.length === 0 || s.length > 120) return null
  s = s.replace(/^https?:\/\//i, '')
  s = s.replace(/^(www\.|old\.|new\.)?reddit\.com\//i, '')
  s = s.replace(/^\/?(u|user)\//i, '')
  s = s.replace(/^@/, '')
  s = s.replace(/\/+$/, '')
  return USERNAME_RE.test(s) ? s : null
}

/** One followed player. */
export type FriendView = {
  username: string
  /** Epoch ms when you followed them. */
  followedAt: number
  /** Their score on the viewed post, or null if they have not finished it (yet). */
  score: number | null
}

/** One row of the "Friends today" mini leaderboard. */
export type FriendsTodayEntry = {
  /** 1-based rank among you and the friends who finished (ties share a rank). */
  rank: number
  username: string
  score: number
  /** True for your own row. */
  isYou: boolean
}

/** "Friends today": scores of followed players on the viewed post, plus yours. */
export type FriendsToday = {
  postDay: number
  entries: FriendsTodayEntry[]
  /** Followed players who have not finished this post yet. */
  waiting: number
}

/**
 * StateRsp.extras.friends (logged-in players only) and GuessRsp.extras.friends (when the game
 * finishes). `today` is null while the game is still being played.
 */
export type FriendsExtras = {
  following: number
  max: number
  today: FriendsToday | null
}

export type FriendsFollowReq = {username: string}

/** Response to list / follow / unfollow. */
export type FriendsListRsp = {
  /** Most recently followed first. */
  following: FriendView[]
  max: number
  /** Fresh extras so the results card can update without a full refresh. */
  extras: FriendsExtras
  /** For follow/unfollow: the canonical username acted on. */
  changed?: string
}

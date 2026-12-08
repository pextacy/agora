// Feature "realtime": live presence ticker ("● 12 answers in the last hour · 5 finishes")
// and a live finisher feed ("u/olive_owl just found 8/8 🏛️") over a Devvit realtime
// channel per post. Contract for StateRsp.extras.realtime, the realtime messages and
// api/f/realtime/* endpoints.

export const RealtimeEndpoint = {
  /** POST: heartbeat while the view is visible; returns fresh counts (also the fallback when realtime is down). */
  Ping: 'api/f/realtime/ping',
  /** POST {hidden: boolean}: hide / show your username in the live finisher feed. */
  Privacy: 'api/f/realtime/privacy',
} as const

/** Rolling window for "in the last hour" counts. */
export const REALTIME_WINDOW_MS = 60 * 60_000
/** A viewer counts as "here now" for this long after their last heartbeat. */
export const REALTIME_PRESENCE_MS = 2 * 60_000
/** Client heartbeat interval while the view is visible. */
export const REALTIME_PING_MS = 60_000
/** Server accepts at most one heartbeat per user per this many seconds. */
export const REALTIME_PING_MIN_SECONDS = 20
/** Minimum gap between two feed toasts on a client. */
export const REALTIME_FEED_GAP_MS = 4_000
/** Minimum gap between two leaderboard refresh nudges on a client. */
export const REALTIME_LB_NUDGE_MS = 15_000

/** Live counts for one post. Every number comes straight from Redis. */
export type RealtimeCounts = {
  /** Distinct players who (last) answered this post's prompt in the last hour; null when answers are closed. */
  answersLastHour: number | null
  /** Players who finished this post's guess game (= leaderboard size). */
  finishes: number
  /** Of those, how many finished in the last hour. */
  finishesLastHour: number
  /** Signed-in players whose view sent a heartbeat in the last 2 minutes; null when unknown. */
  here: number | null
  /** Server time (epoch ms) the counts were read. */
  at: number
}

/** StateRsp.extras.realtime */
export type RealtimeState = {
  /** Channel to subscribe to (letters, digits and underscores only). */
  channel: string
  postDay: number
  /** True when this post is the live day (answers open). */
  live: boolean
  /** True if the viewer chose to stay anonymous in the finisher feed (false when logged out). */
  hidden: boolean
  /** True when the viewer is logged in. */
  signedIn: boolean
  /**
   * The viewer's opaque per-day feed token (matches `self` on their own finish message, so the
   * client can skip it); null when logged out. Not derived from the user id.
   */
  me: string | null
  counts: RealtimeCounts
}

/** Realtime message: someone answered this post's prompt. */
export type RealtimeAnswerMsg = {
  t: 'answer'
  postDay: number
  counts: RealtimeCounts
}

/** Realtime message: someone finished this post's guess game. */
export type RealtimeFinishMsg = {
  t: 'finish'
  postDay: number
  /**
   * Opaque random per-day token of the finisher (lets their own client skip it); never shown
   * and never the user id, so hidden players cannot be identified.
   */
  self: string
  /** Reddit username, or null when unknown or the player opted out of the feed. */
  who: string | null
  status: 'won' | 'lost'
  found: number
  tiles: number
  seeded: boolean
  counts: RealtimeCounts
}

export type RealtimeMsg = RealtimeAnswerMsg | RealtimeFinishMsg

/** Response of Ping. */
export type RealtimePingRsp = {counts: RealtimeCounts}

export type RealtimePrivacyReq = {hidden: boolean}
export type RealtimePrivacyRsp = {hidden: boolean}

/** Channel name for the post of `postDay` (realtime channels allow [A-Za-z0-9_] only). */
export function realtimeChannel(postDay: number): string {
  return `agora_live_day_${Math.max(0, Math.floor(postDay))}`
}

/** Runtime check for a message received from the channel. */
export function isRealtimeMsg(v: unknown): v is RealtimeMsg {
  if (typeof v !== 'object' || v === null) return false
  const m = v as Partial<RealtimeMsg>
  if (typeof m.postDay !== 'number' || !isCounts(m.counts)) return false
  if (m.t === 'answer') return true
  if (m.t !== 'finish') return false
  const f = m as Partial<RealtimeFinishMsg>
  return (
    typeof f.self === 'string' &&
    (f.who === null || typeof f.who === 'string') &&
    (f.status === 'won' || f.status === 'lost') &&
    typeof f.found === 'number' &&
    typeof f.tiles === 'number' &&
    typeof f.seeded === 'boolean'
  )
}

export function isCounts(v: unknown): v is RealtimeCounts {
  if (typeof v !== 'object' || v === null) return false
  const c = v as Partial<RealtimeCounts>
  return (
    (c.answersLastHour === null || typeof c.answersLastHour === 'number') &&
    typeof c.finishes === 'number' &&
    typeof c.finishesLastHour === 'number' &&
    (c.here === null || typeof c.here === 'number') &&
    typeof c.at === 'number'
  )
}

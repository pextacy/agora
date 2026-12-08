// Feature "cheers": players send one of four emoji cheers to everyone viewing the same post.
// Cheers travel over their own Devvit realtime channel per post day and float across the
// screen for a moment (reduced motion: the counter bumps instead). Contract for
// StateRsp.extras.cheers, the realtime messages and the api/f/cheers/* endpoints.

export const CheersEndpoint = {
  /** POST {kind, from?}: send a cheer to everyone on this post. */
  Send: 'api/f/cheers/send',
  /** GET: today's counts for this post (fallback when the realtime socket is down). */
  Counts: 'api/f/cheers/counts',
} as const

/** The four cheers, in display order. */
export const CHEER_KINDS = ['clap', 'fire', 'temple', 'olive'] as const
export type CheerKind = (typeof CHEER_KINDS)[number]

export const CHEER_EMOJI: Readonly<Record<CheerKind, string>> = {
  clap: '👏',
  fire: '🔥',
  temple: '🏛️',
  olive: '🫒',
}

/** Spoken names (aria labels, live-region text). */
export const CHEER_LABEL: Readonly<Record<CheerKind, string>> = {
  clap: 'Applause',
  fire: 'Fire',
  temple: 'Temple',
  olive: 'Olive branch',
}

/** Server accepts one cheer per user per this many seconds. */
export const CHEER_COOLDOWN_SECONDS = 5
/** Server accepts at most this many cheers per user per post day. */
export const CHEERS_PER_DAY_MAX = 300
/** Client polls counts this often while the socket is offline and the view visible. */
export const CHEERS_POLL_MS = 30_000

/** Cheer counts for one post day. */
export type CheerCounts = Record<CheerKind, number> & {total: number}

/** StateRsp.extras.cheers */
export type CheersState = {
  /** Realtime channel to subscribe to ([A-Za-z0-9_] only). */
  channel: string
  postDay: number
  counts: CheerCounts
  signedIn: boolean
  /** Cheers the viewer sent on this post day (0 when logged out). */
  mine: number
  /** Milliseconds until the viewer may cheer again (0 = now). */
  cooldownMs: number
}

/** Realtime message: someone cheered. Never carries a user id or name. */
export type CheerMsg = {
  t: 'cheer'
  postDay: number
  kind: CheerKind
  /** Sender's random per-tab nonce (lets the sender's own tab skip its echo); '' if none. */
  from: string
  counts: CheerCounts
  /** Server time (epoch ms). */
  at: number
}

export type CheerSendReq = {kind: CheerKind; from?: string}
export type CheerSendRsp = {
  kind: CheerKind
  counts: CheerCounts
  mine: number
  cooldownMs: number
  /** False when the realtime broadcast failed (the cheer is still counted). */
  delivered: boolean
}
export type CheersCountsRsp = {postDay: number; counts: CheerCounts}

/** Channel name for the post of `postDay` (realtime channels allow [A-Za-z0-9_] only). */
export function cheersChannel(postDay: number): string {
  const d = Number.isFinite(postDay) ? Math.max(0, Math.floor(postDay)) : 0
  return `agora_cheers_${d}`
}

export function isCheerKind(v: unknown): v is CheerKind {
  return typeof v === 'string' && (CHEER_KINDS as readonly string[]).includes(v)
}

/** Sender nonces: 8-32 lowercase letters / digits. */
export function isCheerNonce(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z0-9]{8,32}$/.test(v)
}

export function emptyCheerCounts(): CheerCounts {
  return {clap: 0, fire: 0, temple: 0, olive: 0, total: 0}
}

/**
 * Counts only grow within a day, so merging per kind by max makes out-of-order or stale
 * messages harmless.
 */
export function mergeCheerCounts(a: CheerCounts, b: CheerCounts): CheerCounts {
  const out = emptyCheerCounts()
  for (const k of CHEER_KINDS) {
    out[k] = Math.max(a[k], b[k])
    out.total += out[k]
  }
  return out
}

const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= 0

export function isCheerCounts(v: unknown): v is CheerCounts {
  if (typeof v !== 'object' || v === null) return false
  const c = v as Partial<CheerCounts>
  return CHEER_KINDS.every(k => isCount(c[k])) && isCount(c.total)
}

/** Runtime check for a message received from the cheers channel. */
export function isCheerMsg(v: unknown): v is CheerMsg {
  if (typeof v !== 'object' || v === null) return false
  const m = v as Partial<CheerMsg>
  return (
    m.t === 'cheer' &&
    typeof m.postDay === 'number' &&
    isCheerKind(m.kind) &&
    typeof m.from === 'string' &&
    typeof m.at === 'number' &&
    isCheerCounts(m.counts)
  )
}

export function isCheersState(v: unknown): v is CheersState {
  if (typeof v !== 'object' || v === null) return false
  const s = v as Partial<CheersState>
  return (
    typeof s.channel === 'string' &&
    /^[A-Za-z0-9_]+$/.test(s.channel) &&
    typeof s.postDay === 'number' &&
    typeof s.signedIn === 'boolean' &&
    isCount(s.mine) &&
    typeof s.cooldownMs === 'number' &&
    s.cooldownMs >= 0 &&
    isCheerCounts(s.counts)
  )
}

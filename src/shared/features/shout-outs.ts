// Shout-outs (feature "shout-outs"): send a preset kudos to a player on today's leaderboard.
// One shout-out per recipient per day, a daily cap per sender; recipients get it in their inbox
// and see today's tally. Contract for GET api/f/shout-outs/board, POST api/f/shout-outs/send and
// StateRsp.extras['shout-outs'].

export const SHOUT_OUTS_ID = 'shout-outs'

export const ShoutOutsEndpoint = {
  /** GET -> ShoutBoardRsp: today's leaderboard with what you already sent. */
  Board: 'api/f/shout-outs/board',
  /** POST ShoutSendReq -> ShoutSendRsp */
  Send: 'api/f/shout-outs/send',
} as const

export const SHOUT_KINDS = [
  'nice-board',
  'big-brain',
  'so-close',
  'respect',
] as const
export type ShoutKind = (typeof SHOUT_KINDS)[number]

export const SHOUT_LABEL: Readonly<Record<ShoutKind, string>> = {
  'nice-board': 'Nice board',
  'big-brain': 'Big brain',
  'so-close': 'So close',
  respect: 'Respect',
}

/** Shout-outs one player may send per day. */
export const SHOUTS_PER_DAY = 10
/** Leaderboard rows offered as recipients. */
export const SHOUT_BOARD_SIZE = 25

export function isShoutKind(v: unknown): v is ShoutKind {
  return typeof v === 'string' && (SHOUT_KINDS as readonly string[]).includes(v)
}

export type ShoutPlayer = {
  rank: number
  username: string
  score: number
  you: boolean
  /** What you already sent this player today, or null. */
  sent: ShoutKind | null
}

export type ShoutTally = Record<ShoutKind, number> & {total: number}

export type ShoutBoardRsp = {
  day: number
  players: ShoutPlayer[]
  sentToday: number
  limit: number
  /** Shout-outs you received today. */
  received: ShoutTally
}

export type ShoutSendReq = {to: string; kind: ShoutKind}
export type ShoutSendRsp = {to: string; kind: ShoutKind; sentToday: number}

/** StateRsp.extras['shout-outs'] */
export type ShoutOutsExtras = {
  loggedIn: boolean
  received: ShoutTally
}

export function emptyTally(): ShoutTally {
  return {'nice-board': 0, 'big-brain': 0, 'so-close': 0, respect: 0, total: 0}
}

/** "Nice board ×2 · Big brain ×1" for the kinds received; '' when none. */
export function tallyLine(t: ShoutTally): string {
  return SHOUT_KINDS.filter(k => t[k] > 0)
    .map(k => `${SHOUT_LABEL[k]} ×${t[k]}`)
    .join(' · ')
}

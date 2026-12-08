// Duels (feature "duels"): challenge another player by username on today's board. Both final
// scores (recorded by the feature's own finish hook, only for games finished on the day itself)
// are compared; accepting is implicit (the opponent just plays today). Contract for
// GET api/f/duels/list, POST api/f/duels/challenge, POST api/f/duels/withdraw and the extras in
// StateRsp.extras.duels / GuessRsp.extras.duels.

export const DUELS_ID = 'duels'

export const DuelsEndpoint = {
  /** GET: the caller's duels (today + recent) and W-L-D record. */
  List: 'api/f/duels/list',
  /** POST DuelChallengeReq. */
  Challenge: 'api/f/duels/challenge',
  /** POST DuelWithdrawReq. */
  Withdraw: 'api/f/duels/withdraw',
} as const

/** Outgoing challenges a player may send per game day. */
export const DUELS_PER_DAY = 5
/** Challenges one player may receive per game day (anti-spam). */
export const DUELS_INCOMING_PER_DAY = 20

/** Reddit usernames: 3-20 letters, digits, '_' or '-'. */
const USERNAME_RE = /^[A-Za-z0-9_-]{3,20}$/

/**
 * Cleans a typed username ("u/Alice", "/u/alice", "@alice ", "reddit.com/u/alice") into a bare
 * name, or null when it cannot be a Reddit username.
 */
export function normaliseUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let s = raw.trim()
  if (s.length > 64) return null
  s = s.replace(/^https?:\/\/(www\.|old\.|new\.)?reddit\.com/i, '')
  s = s.replace(/^\/?(u|user)\//i, '').replace(/^@/, '')
  s = s.replace(/\/+$/, '')
  return USERNAME_RE.test(s) ? s : null
}

export type DuelStatus =
  /** Waiting for one or both players to finish today's game. */
  | 'open'
  /** Both played (or the day ended with only one of them playing: a forfeit). */
  | 'finished'
  /** The day ended and neither played. */
  | 'expired'
  /** A player called it off before either played. */
  | 'withdrawn'

export type DuelOutcome = 'won' | 'lost' | 'draw'

/** One duel from the viewer's side. */
export type DuelView = {
  id: string
  /** Game day (post day) the duel is played on. */
  day: number
  /** The other player's username. */
  opponent: string
  /** True when the viewer sent the challenge. */
  outgoing: boolean
  createdAt: number
  /** Viewer's final score for the day, null until they finish. */
  myScore: number | null
  theirScore: number | null
  status: DuelStatus
  /** Viewer's outcome once finished; null otherwise. */
  outcome: DuelOutcome | null
  /** Winner's username once finished (null for a draw or while open). */
  winner: string | null
  /** Finished because the other side never played that day. */
  forfeit: boolean
  /** True while the viewer may withdraw (open and neither player has finished). */
  canWithdraw: boolean
}

export type DuelRecord = {wins: number; losses: number; draws: number}

/** StateRsp.extras.duels and GuessRsp.extras.duels (finish). */
export type DuelsExtras = {
  loggedIn: boolean
  /** Live day (duels are always played on it). */
  day: number
  /** The viewer's duels for today, newest first. */
  today: DuelView[]
  /** Challenges sent today. */
  outgoingToday: number
  limit: number
  /** Viewer finished today's game (their duel score is locked in). */
  played: boolean
}

export type DuelsListRsp = DuelsExtras & {
  /** Earlier duels still within the retention window, newest first. */
  past: DuelView[]
  /** W-L-D over every finished duel listed (today + past). */
  record: DuelRecord
}

export type DuelChallengeReq = {opponent: string}
export type DuelChallengeRsp = {
  duel: DuelView
  outgoingToday: number
  limit: number
}
export type DuelWithdrawReq = {id: string}
export type DuelWithdrawRsp = {duel: DuelView}

/** Duel id: "<day>-<8-16 lowercase alphanumerics>". */
export const DUEL_ID_RE = /^[0-9]{1,7}-[a-z0-9]{8,16}$/

/**
 * Pure resolution of a duel from the viewer's side. `dayOver` is true once the duel's day
 * rolled over (no more scores can arrive).
 */
export function resolveDuel(args: {
  myScore: number | null
  theirScore: number | null
  dayOver: boolean
  withdrawn: boolean
}): {
  status: DuelStatus
  outcome: DuelOutcome | null
  forfeit: boolean
} {
  const {myScore: me, theirScore: them, dayOver, withdrawn} = args
  if (withdrawn) return {status: 'withdrawn', outcome: null, forfeit: false}
  if (me !== null && them !== null) {
    const outcome: DuelOutcome = me > them ? 'won' : me < them ? 'lost' : 'draw'
    return {status: 'finished', outcome, forfeit: false}
  }
  if (!dayOver) return {status: 'open', outcome: null, forfeit: false}
  if (me !== null) return {status: 'finished', outcome: 'won', forfeit: true}
  if (them !== null) return {status: 'finished', outcome: 'lost', forfeit: true}
  return {status: 'expired', outcome: null, forfeit: false}
}

/** W-L-D over finished duels. */
export function duelRecord(duels: readonly DuelView[]): DuelRecord {
  const r: DuelRecord = {wins: 0, losses: 0, draws: 0}
  for (const d of duels) {
    if (d.status !== 'finished') continue
    if (d.outcome === 'won') r.wins++
    else if (d.outcome === 'lost') r.losses++
    else if (d.outcome === 'draw') r.draws++
  }
  return r
}

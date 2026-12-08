// Mod polls (feature "mod-polls"): contract for the poll routes and the extras payload in
// StateRsp.extras['mod-polls']. A moderator opens one poll at a time (question + 2-4 options);
// it closes at the next rollover. Players vote once and then see the results as bars.

export const ModPollsEndpoint = {
  /** GET: the active poll (same shape as the state extras). */
  Current: 'api/f/mod-polls/current',
  /** POST ModPollVoteReq -> ModPollVoteRsp. */
  Vote: 'api/f/mod-polls/vote',
  /** POST ModPollCreateReq -> ModPollCreateRsp (moderators only). */
  Create: 'api/f/mod-polls/create',
  /** POST ModPollCloseReq -> ModPollCloseRsp (moderators only). */
  Close: 'api/f/mod-polls/close',
} as const

export const POLL_QUESTION_MIN = 5
export const POLL_QUESTION_MAX = 120
export const POLL_OPTION_MAX = 40
export const POLL_OPTIONS_MIN = 2
export const POLL_OPTIONS_MAX = 4

/** Results of a poll; only sent to players who voted (and to moderators). */
export type ModPollResults = {
  /** Votes per option, same order as options. */
  counts: number[]
  /** Whole-number percent per option (sums to 100 when total > 0, else all 0). */
  percents: number[]
  total: number
}

/** A poll as one player sees it. */
export type ModPollView = {
  id: string
  question: string
  options: string[]
  /** Epoch ms when the poll closes (the rollover of the day it was opened). */
  closesAt: number
  /** Option index this player voted for, or null. */
  myVote: number | null
  /** Present once the player voted, or always for moderators. */
  results: ModPollResults | null
}

/** StateRsp.extras['mod-polls'] and the GET current response. */
export type ModPollsExtras = {
  poll: ModPollView | null
  /** UI hint only: every mod route re-checks on the server. */
  isMod: boolean
}

export type ModPollVoteReq = {pollId: string; option: number}
export type ModPollVoteRsp = {poll: ModPollView}

export type ModPollCreateReq = {question: string; options: string[]}
export type ModPollCreateRsp = {poll: ModPollView}

export type ModPollCloseReq = {pollId: string}
export type ModPollCloseRsp = {closed: true}

/**
 * Whole-number percents that sum to exactly 100 (largest remainder method; ties go to the
 * earlier option). All zeros when nobody voted.
 */
export function pollPercents(counts: readonly number[]): number[] {
  const safe = counts.map(n =>
    Number.isFinite(n) && n > 0 ? Math.floor(n) : 0,
  )
  const total = safe.reduce((a, b) => a + b, 0)
  if (total === 0) return safe.map(() => 0)
  const exact = safe.map(n => (n * 100) / total)
  const out = exact.map(Math.floor)
  let left = 100 - out.reduce((a, b) => a + b, 0)
  const order = exact
    .map((x, i) => ({i, r: x - Math.floor(x)}))
    .sort((a, b) => b.r - a.r || a.i - b.i)
  for (const {i} of order) {
    if (left <= 0) break
    out[i] = (out[i] ?? 0) + 1
    left--
  }
  return out
}

/** Runtime shape check for the extras payload (the client never trusts unknown data). */
export function isModPollsExtras(v: unknown): v is ModPollsExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<ModPollsExtras>
  if (typeof x.isMod !== 'boolean') return false
  if (x.poll === null) return true
  const p = x.poll as Partial<ModPollView> | undefined
  return (
    !!p &&
    typeof p.id === 'string' &&
    typeof p.question === 'string' &&
    Array.isArray(p.options) &&
    p.options.every(o => typeof o === 'string') &&
    typeof p.closesAt === 'number' &&
    (p.myVote === null || typeof p.myVote === 'number') &&
    (p.results === null ||
      (!!p.results &&
        Array.isArray(p.results.counts) &&
        Array.isArray(p.results.percents) &&
        typeof p.results.total === 'number'))
  )
}

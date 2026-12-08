// Crowd favourites (feature "crowd-favourites"): once a day's answers close, players vote for
// the funniest long-tail answers of that day (rare answers that passed moderation, shown without
// any author). One ballot per player per day with up to CROWD_PICKS_MAX picks; the top
// CROWD_TOP are shown on the results card and in the hub, and frozen at rollover. Moderators can
// hide an entry. Contract for the api/f/crowd-favourites/* endpoints and
// StateRsp.extras['crowd-favourites'].

export const CROWD_FAVOURITES_ID = 'crowd-favourites'

export const CrowdFavouritesEndpoint = {
  /** GET -> CrowdBallotRsp for today's ballot. */
  Ballot: 'api/f/crowd-favourites/ballot',
  /** POST CrowdVoteReq -> CrowdBallotRsp */
  Vote: 'api/f/crowd-favourites/vote',
  /** POST CrowdHideReq (mods only) -> CrowdBallotRsp */
  Hide: 'api/f/crowd-favourites/hide',
} as const

export const CROWD_PICKS_MAX = 3
/** Entries on one ballot. */
export const CROWD_BALLOT_SIZE = 12
/** Places shown as crowd favourites. */
export const CROWD_TOP = 3
/** Longest entry id (a cluster key) accepted from a client. */
export const CROWD_ID_MAX = 120

export type CrowdEntry = {
  id: string
  text: string
  /** True when the requesting player wrote this answer (they cannot vote for it). */
  yours: boolean
  /** Moderators only: hidden from players. */
  hidden: boolean
}

export type CrowdStanding = {rank: number; text: string; votes: number}

export type CrowdWinners = {day: number; prompt: string; top: CrowdStanding[]}

export type CrowdBallotRsp = {
  /** Live day the ballot belongs to (answers are from day - 1). */
  day: number
  /** Prompt the answers were written for. */
  prompt: string
  entries: CrowdEntry[]
  /** Ids you voted for, or null if you have not voted today. */
  voted: string[] | null
  picksMax: number
  /** Live standings (votes so far). */
  top: CrowdStanding[]
  /** Final favourites of the previous ballot, if any. */
  yesterday: CrowdWinners | null
  isMod: boolean
}

export type CrowdVoteReq = {ids: string[]}
export type CrowdHideReq = {id: string; hidden: boolean}

/** StateRsp.extras['crowd-favourites'] */
export type CrowdFavouritesExtras = {
  day: number
  /** A ballot exists for today. */
  open: boolean
  voted: boolean
  top: CrowdStanding[]
  yesterday: CrowdWinners | null
}

/**
 * Ranks tallies: most votes first, ties by text, zero votes left out; ranks are shared on ties
 * (1, 2, 2) and only the first `limit` rows are returned.
 */
export function rankStandings(
  rows: readonly {text: string; votes: number}[],
  limit: number = CROWD_TOP,
): CrowdStanding[] {
  const sorted = rows
    .filter(r => r.votes > 0)
    .sort(
      (a, b) =>
        b.votes - a.votes ||
        a.text.localeCompare(b.text, 'en-US', {sensitivity: 'base'}),
    )
  let rank = 0
  let prev: number | null = null
  return sorted.slice(0, limit).map((r, i) => {
    if (prev === null || r.votes !== prev) rank = i + 1
    prev = r.votes
    return {rank, text: r.text, votes: r.votes}
  })
}

/** Checks a ballot: 1..max unique ids, each on the ballot and not your own. */
export function validatePicks(
  raw: unknown,
  allowed: ReadonlySet<string>,
  own: ReadonlySet<string>,
  max: number = CROWD_PICKS_MAX,
): {ok: true; ids: string[]} | {ok: false; reason: string} {
  if (!Array.isArray(raw) || raw.length === 0) {
    return {ok: false, reason: 'Pick at least one answer.'}
  }
  if (raw.length > max) {
    return {ok: false, reason: `Pick up to ${max} answers.`}
  }
  const ids: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string' || v.length === 0 || v.length > CROWD_ID_MAX) {
      return {ok: false, reason: 'That answer is not on today’s ballot.'}
    }
    if (ids.includes(v)) continue
    if (!allowed.has(v)) {
      return {ok: false, reason: 'That answer is not on today’s ballot.'}
    }
    if (own.has(v)) {
      return {ok: false, reason: 'You cannot vote for your own answer.'}
    }
    ids.push(v)
  }
  return {ok: true, ids}
}

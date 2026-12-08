// Feature "crowd-favourites": a daily ballot of long-tail answers from the day that just closed.
// Entries come from hall-of-quotes' candidate rules (rare groups, off the board, passing the core
// moderation filter and the mods' custom blocklist), sampled deterministically per day. Authors
// are kept server-side only, to stop self-votes and to tell winners via the inbox.
//
// - The ballot for live day D (answers of D - 1) is built at rollover from the clusters the core
//   already computed, or lazily by the first ballot request when that did not happen.
// - One vote per player per day (SET NX), up to CROWD_PICKS_MAX picks, tallied in a hash.
// - Mods hide entries; hidden ones drop out of the ballot, tallies and frozen winners.
// - At the next rollover the top CROWD_TOP are frozen (SET NX gate, so retried hooks never notify
//   twice) and their authors get an inbox item.
import {redis} from '@devvit/web/server'
import {applyModDecisions, clusterAnswers, rankOf} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  CROWD_BALLOT_SIZE,
  CROWD_FAVOURITES_ID,
  CROWD_ID_MAX,
  CROWD_PICKS_MAX,
  CROWD_TOP,
  type CrowdBallotRsp,
  type CrowdEntry,
  CrowdFavouritesEndpoint,
  type CrowdFavouritesExtras,
  type CrowdStanding,
  type CrowdWinners,
  rankStandings,
  validatePicks,
} from '../../shared/features/crowd-favourites.ts'
import {fnv1a, toPosInt} from '../../shared/util.ts'
import {getAllAnswers} from '../answers.ts'
import {getBoard, getModDecisions, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {isModerator} from '../perm.ts'
import {boardKeys, pickCandidates} from './hall-of-quotes.ts'
import {pushInbox} from './inbox.ts'
import {isCustomBlocked} from './reports-blocklist.ts'

const ID = CROWD_FAVOURITES_ID
/** Writes (votes, hides) per user per minute. */
const WRITES_PER_MINUTE = 10
const READS_PER_MINUTE = 30
/** Rare = at most this many players gave the answer. */
const RARE_MAX = 2
/** Authors remembered per entry (anything past this is a very common "rare" answer). */
const AUTHORS_MAX = 25
/** Per-day vote keys outlive the day by a margin. */
const DAY_KEY_TTL_SECONDS = 3 * 24 * 60 * 60

export const CK = {
  /** string: JSON StoredBallot for live day `day`. Anonymous. TTL userDataTtlSeconds. */
  ballot: (day: number) => `agora:f:crowd-favourites:ballot:${day}`,
  /** hash: entry id -> JSON user ids who wrote it. TTL userDataTtlSeconds. */
  authors: (day: number) => `agora:f:crowd-favourites:authors:${day}`,
  /** hash: entry id -> '1' for entries a moderator hid. */
  hidden: (day: number) => `agora:f:crowd-favourites:hidden:${day}`,
  /** hash: entry id -> votes. */
  tally: (day: number) => `agora:f:crowd-favourites:tally:${day}`,
  /** string: JSON ids `userId` voted for on `day`. */
  voted: (day: number, userId: string) =>
    `agora:f:crowd-favourites:voted:${day}:${userId}`,
  /** string: JSON StoredWinners frozen at the rollover that closed `day`. */
  winners: (day: number) => `agora:f:crowd-favourites:winners:${day}`,
  rate: (kind: 'w' | 'r', userId: string, minute: number) =>
    `agora:f:crowd-favourites:rl:${kind}:${userId}:${minute}`,
} as const

export type StoredBallot = {
  day: number
  prompt: string
  entries: {id: string; text: string}[]
}
export type StoredWinners = {
  day: number
  prompt: string
  top: {id: string; text: string; votes: number}[]
}

// ------------------------------------------------------------------ pure helpers

/** Small stable string hash (FNV-1a) for the per-day shuffle. */
export {fnv1a as hash32}

/** Deterministic per-day sample, so every player sees the same ballot. */
export function sampleForDay<T extends {id: string}>(
  list: readonly T[],
  day: number,
  size: number = CROWD_BALLOT_SIZE,
): T[] {
  return [...list]
    .sort(
      (a, b) =>
        fnv1a(`${day}:${a.id}`) - fnv1a(`${day}:${b.id}`) ||
        (a.id < b.id ? -1 : 1),
    )
    .slice(0, size)
}

/** entry id -> user ids who wrote an answer in that group. */
export function authorsOf(
  ids: ReadonlySet<string>,
  clusters: readonly Cluster[],
  answers: Record<string, string>,
): Map<string, string[]> {
  const out = new Map<string, string[]>()
  if (ids.size === 0) return out
  for (const [userId, raw] of Object.entries(answers)) {
    if (typeof raw !== 'string') continue
    const hit = rankOf(clusters, raw)
    const key = hit?.cluster.key
    if (!key || !ids.has(key)) continue
    const list = out.get(key) ?? []
    if (list.length < AUTHORS_MAX) list.push(userId)
    out.set(key, list)
  }
  return out
}

export function parseBallot(
  raw: string | null | undefined,
): StoredBallot | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredBallot> | null
    if (!v || typeof v.day !== 'number' || !Array.isArray(v.entries)) {
      return null
    }
    return {
      day: v.day,
      prompt: typeof v.prompt === 'string' ? v.prompt : '',
      entries: v.entries.filter(
        (e): e is {id: string; text: string} =>
          !!e && typeof e.id === 'string' && typeof e.text === 'string',
      ),
    }
  } catch {
    return null
  }
}

export function parseWinners(
  raw: string | null | undefined,
): StoredWinners | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredWinners> | null
    if (!v || typeof v.day !== 'number' || !Array.isArray(v.top)) return null
    return {
      day: v.day,
      prompt: typeof v.prompt === 'string' ? v.prompt : '',
      top: v.top.filter(
        (t): t is {id: string; text: string; votes: number} =>
          !!t &&
          typeof t.id === 'string' &&
          typeof t.text === 'string' &&
          typeof t.votes === 'number',
      ),
    }
  } catch {
    return null
  }
}

/** Standings with entry ids, hidden entries left out. */
export function standingsWithIds(
  ballot: StoredBallot,
  tally: Record<string, string>,
  hidden: Record<string, string>,
  limit: number = CROWD_TOP,
): (CrowdStanding & {id: string})[] {
  const rows = ballot.entries
    .filter(e => !Object.hasOwn(hidden, e.id))
    .map(e => ({
      id: e.id,
      text: e.text,
      votes: Object.hasOwn(tally, e.id) ? toPosInt(tally[e.id]) : 0,
    }))
  const byText = new Map(rows.map(r => [r.text, r.id]))
  return rankStandings(rows, limit).map(s => ({
    ...s,
    id: byText.get(s.text) ?? '',
  }))
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`crowd-favourites: expire ${key} failed`, err)
  }
}

/**
 * Builds and stores the ballot for live day `day` from the clusters of day - 1. The first
 * stored ballot wins (SET NX); the stored one is returned.
 */
export async function buildBallot(
  day: number,
  clusters: readonly Cluster[],
  answers: Record<string, string>,
  board: StoredBoard | null,
  prompt: string,
): Promise<StoredBallot> {
  const pool = pickCandidates(clusters, boardKeys(board), RARE_MAX)
  const clean: {id: string; text: string}[] = []
  for (const c of sampleForDay(pool, day, CROWD_BALLOT_SIZE * 3)) {
    if (clean.length >= CROWD_BALLOT_SIZE) break
    if (await isCustomBlocked(c.text)) continue
    clean.push({id: c.id, text: c.text})
  }
  const ballot: StoredBallot = {day, prompt, entries: clean}
  // Authors are written before the ballot appears, so no vote can land while the self-vote
  // check has nothing to check against. Two racing builders write the same deterministic set.
  const authors = authorsOf(new Set(clean.map(e => e.id)), clusters, answers)
  if (authors.size > 0) {
    const fields: Record<string, string> = {}
    for (const [id, list] of authors) fields[id] = JSON.stringify(list)
    await redis.hSet(CK.authors(day), fields)
    await expireSafe(CK.authors(day), userDataTtlSeconds)
  }
  const ok = await redis.set(CK.ballot(day), JSON.stringify(ballot), {
    nx: true,
  })
  if (!ok) {
    return parseBallot(await redis.get(CK.ballot(day))) ?? ballot
  }
  await expireSafe(CK.ballot(day), userDataTtlSeconds)
  return ballot
}

/** Today's ballot, building it from the closed day's answers when the rollover did not. */
async function loadBallot(day: number): Promise<StoredBallot> {
  const stored = parseBallot(await redis.get(CK.ballot(day)))
  if (stored) return stored
  const from = day - 1
  if (from < 1) return {day, prompt: '', entries: []}
  const [answers, decisions, board, meta] = await Promise.all([
    getAllAnswers(from),
    getModDecisions(from),
    getBoard(from),
    getDayMeta(from),
  ])
  const clusters = applyModDecisions(
    clusterAnswers(Object.values(answers)),
    decisions,
  )
  return buildBallot(
    day,
    clusters,
    answers,
    board,
    meta?.prompt ?? board?.prompt ?? '',
  )
}

async function ownIds(day: number, userId: string): Promise<Set<string>> {
  const raw = (await redis.hGetAll(CK.authors(day))) ?? {}
  const out = new Set<string>()
  for (const [id, list] of Object.entries(raw)) {
    try {
      const ids = JSON.parse(list) as unknown
      if (Array.isArray(ids) && ids.includes(userId)) out.add(id)
    } catch {
      // A broken record only loses the "yours" mark.
    }
  }
  return out
}

async function readVoted(
  day: number,
  userId: string,
): Promise<string[] | null> {
  const raw = await redis.get(CK.voted(day, userId))
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as unknown
    return Array.isArray(v) ? v.filter(x => typeof x === 'string') : []
  } catch {
    return []
  }
}

async function winnersView(day: number): Promise<CrowdWinners | null> {
  if (day < 1) return null
  const [w, hidden] = await Promise.all([
    redis.get(CK.winners(day)),
    redis.hGetAll(CK.hidden(day)),
  ])
  const stored = parseWinners(w)
  if (!stored) return null
  const h = hidden ?? {}
  const top = rankStandings(
    stored.top.filter(t => !Object.hasOwn(h, t.id)),
    CROWD_TOP,
  )
  if (top.length === 0) return null
  return {day: stored.day, prompt: stored.prompt, top}
}

async function ballotView(
  day: number,
  userId: string | null,
  mod: boolean,
): Promise<CrowdBallotRsp> {
  const ballot = await loadBallot(day)
  const [tally, hidden, own, voted, yesterday] = await Promise.all([
    redis.hGetAll(CK.tally(day)),
    redis.hGetAll(CK.hidden(day)),
    userId ? ownIds(day, userId) : Promise.resolve(new Set<string>()),
    userId ? readVoted(day, userId) : Promise.resolve(null),
    winnersView(day - 1),
  ])
  const h = hidden ?? {}
  const entries: CrowdEntry[] = []
  for (const e of ballot.entries) {
    const isHidden = Object.hasOwn(h, e.id)
    if (isHidden && !mod) continue
    entries.push({
      id: e.id,
      text: e.text,
      yours: own.has(e.id),
      hidden: isHidden,
    })
  }
  return {
    day,
    prompt: ballot.prompt,
    entries,
    voted,
    picksMax: CROWD_PICKS_MAX,
    top: standingsWithIds(ballot, tally ?? {}, h).map(({id: _id, ...s}) => s),
    yesterday,
    isMod: mod,
  }
}

async function guard(req: FeatureReq, kind: 'w' | 'r'): Promise<string> {
  if (!req.userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to vote for crowd favourites.',
    )
  }
  const key = CK.rate(kind, req.userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  if (n > (kind === 'w' ? WRITES_PER_MINUTE : READS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  return req.userId
}

/** Freezes the top entries of the ballot of `day` and tells their authors. Idempotent. */
export async function finalise(day: number): Promise<StoredWinners | null> {
  const ballot = parseBallot(await redis.get(CK.ballot(day)))
  if (!ballot || ballot.entries.length === 0) return null
  const [tally, hidden] = await Promise.all([
    redis.hGetAll(CK.tally(day)),
    redis.hGetAll(CK.hidden(day)),
  ])
  const top = standingsWithIds(ballot, tally ?? {}, hidden ?? {})
  if (top.length === 0) return null
  const winners: StoredWinners = {
    day,
    prompt: ballot.prompt,
    top: top.map(t => ({id: t.id, text: t.text, votes: t.votes})),
  }
  const first = await redis.set(CK.winners(day), JSON.stringify(winners), {
    nx: true,
  })
  if (!first) return parseWinners(await redis.get(CK.winners(day)))
  await expireSafe(CK.winners(day), userDataTtlSeconds)
  const authors = (await redis.hGetAll(CK.authors(day))) ?? {}
  for (const t of top) {
    if (!Object.hasOwn(authors, t.id)) continue
    let ids: unknown
    try {
      ids = JSON.parse(authors[t.id] ?? '[]')
    } catch {
      continue
    }
    if (!Array.isArray(ids)) continue
    for (const uid of ids) {
      if (typeof uid !== 'string') continue
      await pushInbox(uid, {
        kind: 'crowd-favourite',
        from: null,
        text: t.text,
        n: t.rank,
      })
    }
  }
  return winners
}

function parseEntryId(v: unknown): string | null {
  if (typeof v !== 'string') return null
  if (v.length === 0 || v.length > CROWD_ID_MAX) return null
  return v
}

// ------------------------------------------------------------------ routes

registerRoute(CrowdFavouritesEndpoint.Ballot, 'GET', async req => {
  const userId = await guard(req, 'r')
  const mod = await isModerator(req.username)
  return await ballotView(req.currentDay, userId, mod)
})

registerRoute(CrowdFavouritesEndpoint.Vote, 'POST', async req => {
  const userId = await guard(req, 'w')
  const day = req.currentDay
  const ballot = await loadBallot(day)
  const [hidden, own] = await Promise.all([
    redis.hGetAll(CK.hidden(day)),
    ownIds(day, userId),
  ])
  const h = hidden ?? {}
  const allowed = new Set(
    ballot.entries.filter(e => !Object.hasOwn(h, e.id)).map(e => e.id),
  )
  if (allowed.size === 0) {
    throw new FeatureError(404, 'not_found', 'There is no ballot today.')
  }
  const check = validatePicks(req.body.ids, allowed, own)
  if (!check.ok) throw new FeatureError(400, 'blocked', check.reason)
  const claimed = await redis.set(
    CK.voted(day, userId),
    JSON.stringify(check.ids),
    {nx: true, expiration: new Date(Date.now() + DAY_KEY_TTL_SECONDS * 1000)},
  )
  if (!claimed) {
    throw new FeatureError(
      409,
      'already_answered',
      'You already voted today. Come back tomorrow.',
    )
  }
  for (const id of check.ids) await redis.hIncrBy(CK.tally(day), id, 1)
  await expireSafe(CK.tally(day), userDataTtlSeconds)
  return await ballotView(day, userId, await isModerator(req.username))
})

registerRoute(CrowdFavouritesEndpoint.Hide, 'POST', async req => {
  const userId = await guard(req, 'w')
  if (!(await isModerator(req.username))) {
    throw new FeatureError(403, 'blocked', 'Only moderators can hide entries.')
  }
  const id = parseEntryId(req.body.id)
  if (!id) throw new FeatureError(400, 'empty', 'Pick an entry.')
  const hide = req.body.hidden !== false
  // Today's ballot, or yesterday's frozen favourites.
  const days = [req.currentDay, req.currentDay - 1].filter(d => d >= 1)
  let day: number | null = null
  for (const d of days) {
    const b = parseBallot(await redis.get(CK.ballot(d)))
    if (b?.entries.some(e => e.id === id)) {
      day = d
      break
    }
  }
  if (day === null) {
    throw new FeatureError(404, 'not_found', 'That entry was not found.')
  }
  if (hide) {
    await redis.hSet(CK.hidden(day), {[id]: '1'})
    await expireSafe(CK.hidden(day), userDataTtlSeconds)
  } else {
    await redis.hDel(CK.hidden(day), [id])
  }
  return await ballotView(req.currentDay, userId, true)
})

// ------------------------------------------------------------------ hooks

onRollover(ID, async c => {
  await finalise(c.fromDay)
  // Ballot for the new live day from the clusters the core just built.
  // Seeded boards carry no ranked clusters: cluster the real answers here, with the mods'
  // merge/reject decisions applied, and use the question players actually answered (a seeded
  // fallback board has the seed's prompt).
  const [decisions, meta] =
    c.ranked.length > 0
      ? [null, null]
      : await Promise.all([getModDecisions(c.fromDay), getDayMeta(c.fromDay)])
  const clusters =
    c.ranked.length > 0
      ? c.ranked
      : applyModDecisions(
          clusterAnswers(Object.values(c.answers ?? {})),
          decisions,
        )
  await buildBallot(
    c.toDay,
    clusters,
    c.answers ?? {},
    c.board,
    meta?.prompt ?? c.board.prompt,
  )
})

onStateExtras(ID, async c => {
  const day = c.currentDay
  const [raw, tally, hidden, voted, yesterday] = await Promise.all([
    redis.get(CK.ballot(day)),
    redis.hGetAll(CK.tally(day)),
    redis.hGetAll(CK.hidden(day)),
    c.userId ? redis.exists(CK.voted(day, c.userId)) : Promise.resolve(0),
    winnersView(day - 1),
  ])
  const ballot = parseBallot(raw)
  const h = hidden ?? {}
  // Not built yet counts as open: the ballot route builds it on demand.
  const open = ballot
    ? ballot.entries.some(e => !Object.hasOwn(h, e.id))
    : day > 1
  const out: CrowdFavouritesExtras = {
    day,
    open,
    voted: voted > 0,
    top: ballot
      ? standingsWithIds(ballot, tally ?? {}, h).map(({id: _id, ...s}) => s)
      : [],
    yesterday,
  }
  return out
})

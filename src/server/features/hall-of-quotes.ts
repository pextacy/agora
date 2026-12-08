// Feature "hall-of-quotes": moderators feature up to HALL_MAX_PER_DAY standout rare answers from
// the day that just closed; they are shown anonymously in a header card on the post where that
// day's board is played (StateRsp.extras) and in a public hub archive.
//
// - GET candidates (mods): rare answer groups (at most HALL_RARE_MAX_COUNT players) of the closed
//   day, after the day's mod decisions, excluding anything on (or removed from) the board, each
//   label re-checked by the core moderation filter. Cached for a minute per day.
// - POST feature / unfeature (mods, rate-limited): the text always comes from the server-side
//   candidate list, never from the client. Featuring is only open for the closed day; quotes of
//   any archived day can be unfeatured. Writes use WATCH/MULTI so the cap holds under races.
// - GET archive (public): days with featured quotes, newest first, paged.
// Stored quotes carry no user id or username (anonymous content), so they are kept for the
// archive (capped at ARCHIVE_MAX_DAYS days) rather than expired with user data.
import {redis} from '@devvit/web/server'
import {applyModDecisions, clusterAnswers} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  HALL_ARCHIVE_PAGE,
  HALL_CANDIDATES_MAX,
  HALL_ID_MAX,
  HALL_MAX_PER_DAY,
  HALL_OF_QUOTES_ID,
  HALL_RARE_MAX_COUNT,
  type HallActionRsp,
  type HallArchiveRsp,
  type HallCandidatesRsp,
  type HallDayView,
  HallOfQuotesEndpoint,
  type HallOfQuotesExtras,
  type HallQuoteView,
} from '../../shared/features/hall-of-quotes.ts'
import {getAllAnswers} from '../answers.ts'
import {getBoard, getModDecisions, type StoredBoard} from '../board.ts'
import {limits} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {isCustomBlocked} from './reports-blocklist.ts'

const ID = HALL_OF_QUOTES_ID
/** Mod write actions per moderator per minute. */
const ACTIONS_PER_MINUTE = 20
const MAX_TX_ATTEMPTS = 4
/** Candidate list cache lifetime (seconds). */
const CANDIDATE_CACHE_SECONDS = 60
/** Most candidates kept in the cache (the route shows HALL_CANDIDATES_MAX of them). */
const CANDIDATE_CACHE_MAX = 2000
/** Days kept in the archive; older ones are dropped when a new day is featured. */
export const ARCHIVE_MAX_DAYS = 365
/** Upper bound accepted for the archive offset. */
const ARCHIVE_OFFSET_MAX = 10_000

export const HQ = {
  /** string: JSON StoredHallDay (anonymous featured quotes of one closed day). */
  day: (day: number) => `agora:f:hall-of-quotes:day:${day}`,
  /** zset: String(day) -> day, every day that has featured quotes. */
  index: 'agora:f:hall-of-quotes:index',
  /** string: JSON CandidateCache with a short expiry. */
  candidates: (day: number) => `agora:f:hall-of-quotes:cand:${day}`,
  /** string counter with TTL: per-mod action rate-limit bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:hall-of-quotes:rl:${userId}:${minute}`,
}

export type StoredQuote = {id: string; text: string; at: number}
export type StoredHallDay = {day: number; prompt: string; quotes: StoredQuote[]}

export type Candidate = {id: string; text: string; count: number}
type CandidateCache = {
  day: number
  prompt: string
  totalAnswers: number
  candidates: Candidate[]
}

// ------------------------------------------------------------------ pure helpers

/** Every normalised key a cluster may be known by. */
function keysOf(c: Cluster): string[] {
  return [c.key, ...Object.keys(c.variants)]
}

/** Keys of every tile of the board (shown or removed), with their aliases. */
export function boardKeys(board: StoredBoard | null): Set<string> {
  const out = new Set<string>()
  if (!board) return out
  for (const t of board.tiles) {
    out.add(t.key)
    for (const a of t.aliases ?? []) out.add(a)
  }
  for (const k of board.removed) out.add(k)
  return out
}

/**
 * Pure: rare answer groups that may be featured — at most `rareMax` players, no key shared with
 * `exclude` (board tiles), label passing the core moderation filter. Rarest first, then
 * alphabetical; duplicate texts (case-insensitive) are listed once.
 */
export function pickCandidates(
  clusters: readonly Cluster[],
  exclude: ReadonlySet<string>,
  rareMax: number = HALL_RARE_MAX_COUNT,
): Candidate[] {
  const seen = new Set<string>()
  const out: Candidate[] = []
  for (const c of clusters) {
    if (c.count < 1 || c.count > rareMax) continue
    if (!c.key || c.key.length > HALL_ID_MAX) continue
    if (keysOf(c).some(k => exclude.has(k))) continue
    const f = filterAnswer(c.label, limits.answerMaxLength)
    if (!f.ok) continue
    const lower = f.clean.toLocaleLowerCase('en-US')
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push({id: c.key, text: f.clean, count: c.count})
  }
  return out.sort(
    (a, b) =>
      a.count - b.count ||
      a.text.localeCompare(b.text, 'en-US', {sensitivity: 'base'}) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  )
}

export function parseHallDay(
  raw: string | null | undefined,
  day: number,
): StoredHallDay | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredHallDay>
    if (!v || typeof v !== 'object') return null
    const quotes = Array.isArray(v.quotes)
      ? v.quotes.filter(
          (q): q is StoredQuote =>
            !!q &&
            typeof q.id === 'string' &&
            typeof q.text === 'string' &&
            typeof q.at === 'number',
        )
      : []
    return {
      day,
      prompt: typeof v.prompt === 'string' ? v.prompt : '',
      quotes: quotes.slice(0, HALL_MAX_PER_DAY),
    }
  } catch (err) {
    console.error('hall-of-quotes: bad day JSON in redis', err)
    return null
  }
}

function toQuoteViews(rec: StoredHallDay | null): HallQuoteView[] {
  return (rec?.quotes ?? []).map(q => ({id: q.id, text: q.text}))
}

/** Parses a positive integer day from a body/query value. */
export function parseDay(v: unknown): number | null {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\d{1,9}$/.test(v)
        ? Number(v)
        : Number.NaN
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** Validates a candidate id from the client (a normalised cluster key). */
export function parseId(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const id = v.trim()
  if (id.length === 0 || id.length > HALL_ID_MAX) return null
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
  if (/[\u0000-\u001f\u007f]/.test(id)) return null
  return id
}

// ------------------------------------------------------------------ redis helpers

async function readDay(day: number): Promise<StoredHallDay | null> {
  return parseHallDay(await redis.get(HQ.day(day)), day)
}

async function promptOf(
  day: number,
  board: StoredBoard | null,
): Promise<string> {
  const meta = await getDayMeta(day)
  return meta?.prompt ?? board?.prompt ?? ''
}

/** Candidates of `day` from the short cache, else computed from that day's answers. */
async function loadCandidates(day: number): Promise<CandidateCache> {
  const raw = await redis.get(HQ.candidates(day))
  if (raw) {
    try {
      const c = JSON.parse(raw) as CandidateCache
      if (c && c.day === day && Array.isArray(c.candidates)) return c
    } catch (err) {
      console.error('hall-of-quotes: bad candidate cache', err)
    }
  }
  const [answers, decisions, board] = await Promise.all([
    getAllAnswers(day),
    getModDecisions(day),
    getBoard(day),
  ])
  const values = Object.values(answers)
  const clusters = applyModDecisions(clusterAnswers(values), decisions)
  const cache: CandidateCache = {
    day,
    prompt: await promptOf(day, board),
    totalAnswers: values.length,
    candidates: pickCandidates(clusters, boardKeys(board)).slice(
      0,
      CANDIDATE_CACHE_MAX,
    ),
  }
  try {
    await redis.set(HQ.candidates(day), JSON.stringify(cache))
    await redis.expire(HQ.candidates(day), CANDIDATE_CACHE_SECONDS)
  } catch (err) {
    console.error('hall-of-quotes: caching candidates failed', err)
  }
  return cache
}

/**
 * Read-modify-write of one day's record under WATCH/MULTI. `edit` returns the next record, or
 * null for "no change" (then the current record is returned). Errors thrown by `edit` propagate.
 */
async function updateDay(
  day: number,
  edit: (rec: StoredHallDay | null) => StoredHallDay | null,
): Promise<StoredHallDay | null> {
  const key = HQ.day(day)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>> | null = null
    try {
      tx = await redis.watch(key)
    } catch (err) {
      console.error('hall-of-quotes: watch failed; using compare-then-set', err)
    }
    const before = await redis.get(key)
    const rec = parseHallDay(before, day)
    let next: StoredHallDay | null
    try {
      next = edit(rec)
    } catch (err) {
      if (tx) await tx.unwatch().catch(() => undefined)
      throw err
    }
    if (next === null) {
      if (tx) await tx.unwatch().catch(() => undefined)
      return rec
    }
    const json = JSON.stringify(next)
    if (!tx) {
      if (((await redis.get(key)) ?? undefined) !== (before ?? undefined))
        continue
      await redis.set(key, json)
      return next
    }
    try {
      await tx.multi()
      await tx.set(key, json)
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) return next
    } catch (err) {
      console.error('hall-of-quotes: transaction failed', err)
      await tx.discard().catch(() => undefined)
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another moderator action. Please try again.',
  )
}

/** Keeps the archive index in step with a day's record; trims the oldest days past the cap. */
async function syncIndex(rec: StoredHallDay): Promise<void> {
  const member = String(rec.day)
  if (rec.quotes.length === 0) {
    await redis.zRem(HQ.index, [member])
    return
  }
  await redis.zAdd(HQ.index, {member, score: rec.day})
  try {
    const n = await redis.zCard(HQ.index)
    if (n <= ARCHIVE_MAX_DAYS) return
    const old = await redis.zRange(HQ.index, 0, n - ARCHIVE_MAX_DAYS - 1, {
      by: 'rank',
    })
    const members = old.map(o => o.member)
    if (members.length === 0) return
    await redis.zRem(HQ.index, members)
    await redis.del(...members.map(m => HQ.day(Number(m))))
  } catch (err) {
    console.error('hall-of-quotes: trimming archive failed', err)
  }
}

// ------------------------------------------------------------------ request guards

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can curate the Hall of Quotes.',
    )
  }
  return req.userId
}

async function rateLimit(userId: string): Promise<void> {
  const key = HQ.rate(userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > ACTIONS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many Hall of Quotes actions. Try again in a minute.',
    )
  }
}

/** The day whose answers can be featured now: the one that closed at the last rollover. */
function closedDay(req: FeatureReq): number {
  const day = req.currentDay - 1
  if (day < 1) {
    throw new FeatureError(
      404,
      'no_board',
      'No day has closed yet. Come back after the first rollover.',
    )
  }
  return day
}

function readFeatureReq(req: FeatureReq): {day: number; id: string} {
  const day = parseDay(req.body.day)
  const id = parseId(req.body.id)
  if (day === null || id === null) {
    throw new FeatureError(400, 'empty', 'Choose an answer to feature.')
  }
  return {day, id}
}

function actionRsp(day: number, rec: StoredHallDay | null): HallActionRsp {
  return {day, featured: toQuoteViews(rec), max: HALL_MAX_PER_DAY}
}

// ------------------------------------------------------------------ routes

registerRoute(HallOfQuotesEndpoint.Candidates, 'GET', async req => {
  await requireMod(req)
  const day = closedDay(req)
  const [cache, rec] = await Promise.all([loadCandidates(day), readDay(day)])
  const featured = new Set((rec?.quotes ?? []).map(q => q.id))
  const listed = cache.candidates.slice(0, HALL_CANDIDATES_MAX)
  const rsp: HallCandidatesRsp = {
    day,
    prompt: cache.prompt,
    totalAnswers: cache.totalAnswers,
    candidates: listed.map(c => ({...c, featured: featured.has(c.id)})),
    more: Math.max(0, cache.candidates.length - listed.length),
    featured: toQuoteViews(rec),
    max: HALL_MAX_PER_DAY,
  }
  return rsp
})

registerRoute(HallOfQuotesEndpoint.Feature, 'POST', async req => {
  const userId = await requireMod(req)
  const {day, id} = readFeatureReq(req)
  const open = closedDay(req)
  if (day !== open) {
    throw new FeatureError(
      409,
      'closed',
      'Only answers from the day that just closed can be featured.',
    )
  }
  await rateLimit(userId)
  const cache = await loadCandidates(day)
  const cand = cache.candidates.find(c => c.id === id)
  if (!cand) {
    throw new FeatureError(
      404,
      'not_found',
      'That answer is no longer available to feature.',
    )
  }
  // Defence in depth: the cached text passed the filter, re-check it before it goes public.
  const f = filterAnswer(cand.text, limits.answerMaxLength)
  if (!f.ok || (await isCustomBlocked(f.clean))) {
    throw new FeatureError(400, 'blocked', 'That answer cannot be featured.')
  }
  const now = Date.now()
  const rec = await updateDay(day, cur => {
    const quotes = cur?.quotes ?? []
    if (quotes.some(q => q.id === id)) return null
    if (quotes.length >= HALL_MAX_PER_DAY) {
      throw new FeatureError(
        409,
        'blocked',
        `Up to ${HALL_MAX_PER_DAY} answers can be featured per day. Unfeature one first.`,
      )
    }
    return {
      day,
      prompt: cur?.prompt || cache.prompt,
      quotes: [...quotes, {id, text: f.clean, at: now}],
    }
  })
  if (rec) await syncIndex(rec)
  return actionRsp(day, rec)
})

registerRoute(HallOfQuotesEndpoint.Unfeature, 'POST', async req => {
  const userId = await requireMod(req)
  const {day, id} = readFeatureReq(req)
  if (day >= req.currentDay) {
    throw new FeatureError(400, 'empty', 'That day has not closed yet.')
  }
  await rateLimit(userId)
  const rec = await updateDay(day, cur => {
    if (!cur?.quotes.some(q => q.id === id)) return null
    return {...cur, quotes: cur.quotes.filter(q => q.id !== id)}
  })
  if (rec) await syncIndex(rec)
  return actionRsp(day, rec)
})

registerRoute(HallOfQuotesEndpoint.Archive, 'GET', async req => {
  const rawOffset = req.query.get('offset') ?? '0'
  const offset = /^\d{1,6}$/.test(rawOffset)
    ? Math.min(Number(rawOffset), ARCHIVE_OFFSET_MAX)
    : 0
  const total = await redis.zCard(HQ.index)
  const rows = await redis.zRange(
    HQ.index,
    offset,
    offset + HALL_ARCHIVE_PAGE - 1,
    {by: 'rank', reverse: true},
  )
  const days = rows
    .map(r => parseDay(r.member))
    .filter((d): d is number => d !== null)
  const raws = days.length > 0 ? await redis.mGet(days.map(d => HQ.day(d))) : []
  const out: HallDayView[] = []
  days.forEach((d, i) => {
    const rec = parseHallDay(raws[i], d)
    if (rec && rec.quotes.length > 0) {
      out.push({day: d, prompt: rec.prompt, quotes: toQuoteViews(rec)})
    }
  })
  const next = offset + rows.length
  const rsp: HallArchiveRsp = {
    days: out,
    total,
    nextOffset: rows.length > 0 && next < total ? next : null,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  const day = c.postDay - 1
  if (day < 1) return undefined
  const rec = await readDay(day)
  const quotes = toQuoteViews(rec)
  const isMod = c.userId ? await c.isMod() : false
  if (quotes.length === 0 && !isMod) return undefined
  const extras: HallOfQuotesExtras = {
    day,
    prompt: rec?.prompt || c.board?.prompt || '',
    quotes,
    isMod,
    canCurate: isMod && c.postDay === c.currentDay,
  }
  return extras
})

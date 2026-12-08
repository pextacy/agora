// Feature "answer-history" ("My answers"): every answer a player submitted (recorded by
// onAnswerAccepted with the day's prompt), newest first and paginated, plus where it ranked once
// the day rolled over. Results are resolved eagerly by onRollover from ctx.ranked (within a time
// budget) and lazily on read from the core "your answer" record for anything the hook missed.
// Mod tile removals made after the rollover are applied when an entry is read, so a removed
// group is never echoed back as ranked.
import {redis} from '@devvit/web/server'
import {cleanDisplay, rankOf} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  ANSWER_HISTORY_MAX_ENTRIES,
  ANSWER_HISTORY_MAX_PAGE,
  ANSWER_HISTORY_PAGE_SIZE,
  type AnswerHistoryClearRsp,
  type AnswerHistoryExtras,
  type AnswerHistoryItem,
  type AnswerHistoryListRsp,
  type AnswerHistoryRemoveRsp,
  type AnswerOutcome,
} from '../../shared/features/answer-history.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getCurrentDay, getDayMeta} from '../days.ts'
import {
  FeatureError,
  onAnswerAccepted,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'answer-history'
/** List requests allowed per user per minute. */
export const READS_PER_MINUTE = 40
/** Remove / clear requests allowed per user per minute. */
export const WRITES_PER_MINUTE = 10
/** The rollover hook stops resolving after this long; the rest resolve lazily on read. */
export const ROLLOVER_BUDGET_MS = 10_000
/** Users looked up in parallel by the rollover hook. */
const ROLLOVER_CHUNK = 25
/** Longest prompt text kept per entry (prompts are short; this only guards against junk). */
const PROMPT_MAX = 300

export const AHK = {
  /** hash: day -> JSON StoredEntry. TTL userDataTtlSeconds, refreshed on each new answer. */
  entries: (userId: string) => `agora:f:answer-history:u:${userId}`,
  /** string: latest closed day whose result the player has seen in the panel. TTL userDataTtlSeconds. */
  seen: (userId: string) => `agora:f:answer-history:seen:${userId}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'read' | 'write', userId: string, minute: number) =>
    `agora:f:answer-history:rl:${kind}:${userId}:${minute}`,
}

/** Result as stored (compact field names keep the per-user hash small). */
export type StoredResult =
  | {s: 'ranked'; l: string; r: number; sh: number; ob: boolean; k?: string}
  | {s: 'seeded'}
  | {s: 'unranked'}

export type StoredEntry = {
  /** Day the answer was given on. */
  d: number
  /** That day's prompt. */
  p: string
  /** The (already filtered) answer. */
  a: string
  /** Accepted at, epoch ms. */
  t: number
  /** Result once the day closed. */
  res?: StoredResult
}

// ------------------------------------------------------------------ pure helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)

function parseResult(v: unknown): StoredResult | undefined {
  if (!v || typeof v !== 'object') return undefined
  const x = v as Record<string, unknown>
  if (x.s === 'seeded') return {s: 'seeded'}
  if (x.s === 'unranked') return {s: 'unranked'}
  if (
    x.s === 'ranked' &&
    typeof x.l === 'string' &&
    isInt(x.r) &&
    x.r >= 1 &&
    typeof x.sh === 'number' &&
    Number.isFinite(x.sh) &&
    typeof x.ob === 'boolean'
  ) {
    return {
      s: 'ranked',
      l: x.l,
      r: x.r,
      sh: Math.max(0, Math.min(100, Math.round(x.sh))),
      ob: x.ob,
      ...(typeof x.k === 'string' ? {k: x.k} : {}),
    }
  }
  return undefined
}

/** Parses one stored entry; null for junk (logged, never thrown). */
export function parseEntry(raw: string | null | undefined): StoredEntry | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (!v || typeof v !== 'object') return null
    if (!isInt(v.d) || v.d < 1 || typeof v.a !== 'string') return null
    const res = parseResult(v.res)
    return {
      d: v.d,
      p: typeof v.p === 'string' ? v.p : '',
      a: v.a,
      t: typeof v.t === 'number' && Number.isFinite(v.t) ? v.t : 0,
      ...(res ? {res} : {}),
    }
  } catch (err) {
    console.error('answer-history: bad entry JSON in redis', err)
    return null
  }
}

/** All valid entries of a stored hash, newest day first. */
export function sortedEntries(hash: Record<string, string>): StoredEntry[] {
  const out: StoredEntry[] = []
  for (const [field, raw] of Object.entries(hash)) {
    const e = parseEntry(raw)
    if (e && String(e.d) === field) out.push(e)
  }
  return out.sort((a, b) => b.d - a.d)
}

/** One page of `entries` (newest first): days strictly before `before`, at most `limit`. */
export function pageOf(
  entries: readonly StoredEntry[],
  before: number | null,
  limit: number,
): {page: StoredEntry[]; nextBefore: number | null} {
  const rest =
    before === null ? [...entries] : entries.filter(e => e.d < before)
  const page = rest.slice(0, limit)
  const last = page[page.length - 1]
  return {
    page,
    nextBefore: rest.length > limit && last ? last.d : null,
  }
}

/** Pure: where `raw` ranked against a closed day's board and ranked clusters. */
export function resolveResult(
  raw: string,
  board: StoredBoard,
  ranked: readonly Cluster[],
): StoredResult {
  if (board.seeded) return {s: 'seeded'}
  const hit = rankOf(ranked, raw)
  if (!hit) return {s: 'unranked'}
  const {cluster, index} = hit
  return {
    s: 'ranked',
    l: cleanDisplay(cluster.label),
    r: index + 1,
    sh: board.total > 0 ? Math.round((cluster.count / board.total) * 100) : 0,
    ob: board.tiles.some(t => t.key === cluster.key),
    k: cluster.key,
  }
}

/** Pure: a StoredResult from the core K.yourAnswer record (JSON StoredYourAnswer); null for junk. */
export function fromCoreRecord(
  raw: string | null | undefined,
): StoredResult | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (!v || typeof v !== 'object') return null
    const rank = isInt(v.rank) && v.rank >= 1 ? v.rank : null
    const status =
      v.status === 'ranked' || v.status === 'seeded' || v.status === 'unranked'
        ? v.status
        : rank !== null
          ? 'ranked'
          : 'seeded'
    if (status === 'seeded') return {s: 'seeded'}
    if (status === 'unranked' || rank === null) return {s: 'unranked'}
    const share =
      typeof v.share === 'number' && Number.isFinite(v.share) ? v.share : 0
    return {
      s: 'ranked',
      l: typeof v.label === 'string' ? v.label : '',
      r: rank,
      sh: Math.max(0, Math.min(100, Math.round(share))),
      ob: v.onBoard === true,
      ...(typeof v.key === 'string' ? {k: v.key} : {}),
    }
  } catch (err) {
    console.error('answer-history: bad core record JSON', err)
    return null
  }
}

/**
 * Pure: the outcome a player sees for a stored result, against the live board (mods may have
 * removed tiles since the rollover). A group whose tile was removed reads as unranked, never
 * as its label.
 */
export function liveOutcome(
  res: StoredResult,
  board: StoredBoard | null,
): AnswerOutcome {
  if (res.s === 'seeded') return {status: 'seeded'}
  if (res.s === 'unranked') return {status: 'unranked'}
  const out = {
    status: 'ranked' as const,
    label: res.l,
    rank: res.r,
    share: res.sh,
    onBoard: res.ob,
  }
  if (!board) return out
  const key = res.k ?? board.tiles.find(t => t.label === res.l)?.key ?? null
  if (key !== null && board.removed.includes(key)) return {status: 'unranked'}
  if (out.onBoard) {
    const idx = key === null ? -1 : board.tiles.findIndex(t => t.key === key)
    if (idx >= 0) out.rank = idx + 1
  } else {
    // Removed tiles all ranked above any off-board group.
    out.rank = Math.max(1, out.rank - board.removed.length)
  }
  return out
}

/** Optional positive integer query/body value; null when absent. Throws 400 on junk. */
export function parsePositiveInt(
  raw: unknown,
  what: string,
  {required = false}: {required?: boolean} = {},
): number | null {
  if (raw === null || raw === undefined || raw === '') {
    if (required) throw new FeatureError(400, 'empty', `Missing ${what}.`)
    return null
  }
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d{1,9}$/.test(raw)
        ? Number(raw)
        : Number.NaN
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new FeatureError(400, 'empty', `Invalid ${what}.`)
  }
  return n
}

/** Page size from the query: default, clamped to 1..ANSWER_HISTORY_MAX_PAGE. */
export function parseLimit(raw: string | null): number {
  const n = parsePositiveInt(raw === '0' ? '1' : raw, 'limit')
  if (n === null) return ANSWER_HISTORY_PAGE_SIZE
  return Math.min(ANSWER_HISTORY_MAX_PAGE, n)
}

// ------------------------------------------------------------------ redis helpers

async function rateLimited(
  kind: 'read' | 'write',
  userId: string,
  now: number,
): Promise<boolean> {
  const key = AHK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > (kind === 'read' ? READS_PER_MINUTE : WRITES_PER_MINUTE)
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`answer-history: expire ${key} failed`, err)
  }
}

/** Drops the oldest entries beyond ANSWER_HISTORY_MAX_ENTRIES. */
async function prune(userId: string): Promise<void> {
  const key = AHK.entries(userId)
  if ((await redis.hLen(key)) <= ANSWER_HISTORY_MAX_ENTRIES) return
  const fields = Object.keys(await redis.hGetAll(key))
    .map(f => ({f, d: Number(f)}))
    .sort((a, b) => (b.d || 0) - (a.d || 0))
  const drop = fields.slice(ANSWER_HISTORY_MAX_ENTRIES).map(x => x.f)
  if (drop.length > 0) await redis.hDel(key, drop)
}

/** Stores the answer `userId` just gave on `day` (replaces a withdrawn-then-resubmitted one). */
export async function recordAnswer(
  userId: string,
  day: number,
  answer: string,
  now: number,
): Promise<void> {
  const meta = await getDayMeta(day)
  const entry: StoredEntry = {
    d: day,
    p: (meta?.prompt ?? '').slice(0, PROMPT_MAX),
    a: answer.slice(0, limits.answerMaxLength * 2),
    t: now,
  }
  const key = AHK.entries(userId)
  await redis.hSet(key, {[String(day)]: JSON.stringify(entry)})
  await expireSafe(key)
  await prune(userId)
}

/** Writes `res` onto the entry for `day`, only if that entry still exists unresolved. */
async function saveResult(
  userId: string,
  entry: StoredEntry,
  res: StoredResult,
): Promise<void> {
  const key = AHK.entries(userId)
  const field = String(entry.d)
  // Re-read: the player may have removed the entry or cleared their history meanwhile.
  const current = parseEntry(await redis.hGet(key, field))
  if (!current || current.res || current.t !== entry.t) return
  await redis.hSet(key, {[field]: JSON.stringify({...current, res})})
}

/**
 * Resolves an entry of a closed day from the core "your answer" record. Returns the result,
 * 'withdrawn' when the day has records but none for this player (answer withdrawn before the
 * close), or null when nothing is known any more.
 */
async function resolveLazily(
  userId: string,
  entry: StoredEntry,
): Promise<StoredResult | 'withdrawn' | null> {
  const core = await redis.hGet(K.yourAnswer(entry.d), userId)
  if (core) {
    const res = fromCoreRecord(core)
    if (res) {
      await saveResult(userId, entry, res)
      return res
    }
    return null
  }
  if (await redis.exists(K.yourAnswer(entry.d))) return 'withdrawn'
  return null
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

/** Outcome of one page entry (removes entries whose answer was withdrawn). */
async function outcomeOf(
  userId: string,
  entry: StoredEntry,
  currentDay: number,
  boards: Map<number, Promise<StoredBoard | null>>,
): Promise<AnswerOutcome | 'gone'> {
  if (entry.d >= currentDay) {
    // Still open: the player may have withdrawn the answer since.
    const live = await redis.hGet(K.answers(entry.d), userId)
    return live ? {status: 'pending'} : 'gone'
  }
  let res: StoredResult | 'withdrawn' | null | undefined = entry.res
  if (!res) res = await resolveLazily(userId, entry)
  if (res === 'withdrawn') return 'gone'
  if (res === null) return {status: 'unknown'}
  if (res.s !== 'ranked') return liveOutcome(res, null)
  let board = boards.get(entry.d)
  if (!board) {
    board = getBoard(entry.d).catch(err => {
      console.error(`answer-history: board ${entry.d} read failed`, err)
      return null
    })
    boards.set(entry.d, board)
  }
  return liveOutcome(res, await board)
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/answer-history/list', 'GET', async req => {
  const userId = requireUser(req, 'see your answers')
  const before = parsePositiveInt(req.query.get('before'), 'page')
  const limit = parseLimit(req.query.get('limit'))
  if (await rateLimited('read', userId, Date.now())) throw tooMany()
  const currentDay = req.currentDay || (await getCurrentDay())
  const all = sortedEntries(await redis.hGetAll(AHK.entries(userId)))
  const {page, nextBefore} = pageOf(all, before, limit)
  const boards = new Map<number, Promise<StoredBoard | null>>()
  const outcomes = await Promise.all(
    page.map(async e => {
      try {
        return await outcomeOf(userId, e, currentDay, boards)
      } catch (err) {
        console.error(`answer-history: resolving day ${e.d} failed`, err)
        return {status: 'unknown'} as AnswerOutcome
      }
    }),
  )
  const items: AnswerHistoryItem[] = []
  const gone: string[] = []
  page.forEach((e, i) => {
    const outcome = outcomes[i]
    if (!outcome) return
    if (outcome === 'gone') {
      gone.push(String(e.d))
      return
    }
    items.push({day: e.d, prompt: e.p, answer: e.a, at: e.t, outcome})
  })
  if (gone.length > 0) {
    try {
      await redis.hDel(AHK.entries(userId), gone)
    } catch (err) {
      console.error('answer-history: dropping withdrawn entries failed', err)
    }
  }
  // Opening the first page counts as having seen the latest results.
  if (before === null && currentDay > 1) {
    try {
      await redis.set(AHK.seen(userId), String(currentDay - 1))
      await expireSafe(AHK.seen(userId))
    } catch (err) {
      console.error('answer-history: saving seen marker failed', err)
    }
  }
  const rsp: AnswerHistoryListRsp = {
    items,
    total: Math.max(0, all.length - gone.length),
    nextBefore,
    currentDay,
  }
  return rsp
})

registerRoute('api/f/answer-history/remove', 'POST', async req => {
  const userId = requireUser(req, 'see your answers')
  const day = parsePositiveInt(req.body.day, 'day', {required: true})
  if (day === null) throw new FeatureError(400, 'empty', 'Missing day.')
  if (await rateLimited('write', userId, Date.now())) throw tooMany()
  const key = AHK.entries(userId)
  const removed = (await redis.hDel(key, [String(day)])) > 0
  const rsp: AnswerHistoryRemoveRsp = {removed, total: await redis.hLen(key)}
  return rsp
})

registerRoute('api/f/answer-history/clear', 'POST', async req => {
  const userId = requireUser(req, 'see your answers')
  if (req.body.confirm !== true) {
    throw new FeatureError(400, 'empty', 'Confirm to clear your answers.')
  }
  if (await rateLimited('write', userId, Date.now())) throw tooMany()
  const key = AHK.entries(userId)
  const cleared = await redis.hLen(key)
  await redis.del(key, AHK.seen(userId))
  const rsp: AnswerHistoryClearRsp = {cleared}
  return rsp
})

// ------------------------------------------------------------------ hooks

onAnswerAccepted(ID, async c => {
  try {
    await recordAnswer(c.userId, c.postDay, c.clean, Date.now())
  } catch (err) {
    console.error('answer-history: recording answer failed', err)
  }
})

/**
 * Resolves the closed day's entries for everyone who answered. Bounded by ROLLOVER_BUDGET_MS;
 * entries it does not reach are resolved on read from the core record.
 */
export async function resolveDay(
  c: {
    fromDay: number
    board: StoredBoard
    ranked: readonly Cluster[]
    answers: Record<string, string>
  },
  budgetMs = ROLLOVER_BUDGET_MS,
): Promise<{resolved: number; complete: boolean}> {
  const deadline = Date.now() + budgetMs
  const field = String(c.fromDay)
  const users = Object.entries(c.answers)
  let resolved = 0
  for (let i = 0; i < users.length; i += ROLLOVER_CHUNK) {
    if (Date.now() > deadline) return {resolved, complete: false}
    const chunk = users.slice(i, i + ROLLOVER_CHUNK)
    const done = await Promise.all(
      chunk.map(async ([userId, raw]) => {
        try {
          const key = AHK.entries(userId)
          const entry = parseEntry(await redis.hGet(key, field))
          if (!entry || entry.res) return 0
          const res = resolveResult(raw, c.board, c.ranked)
          await redis.hSet(key, {
            [field]: JSON.stringify({...entry, a: entry.a || raw, res}),
          })
          return 1
        } catch (err) {
          console.error(`answer-history: resolving ${userId} failed`, err)
          return 0
        }
      }),
    )
    resolved += done.reduce<number>((a, b) => a + b, 0)
  }
  return {resolved, complete: true}
}

onRollover(ID, async c => {
  const out = await resolveDay(c)
  if (!out.complete) {
    console.log(
      `answer-history: day ${c.fromDay} resolved ${out.resolved} entries before the budget; the rest resolve on read`,
    )
  }
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const prev = c.currentDay - 1
  const [count, latest, seen] = await Promise.all([
    redis.hLen(AHK.entries(c.userId)),
    prev >= 1
      ? redis.hGet(AHK.entries(c.userId), String(prev))
      : Promise.resolve(undefined),
    redis.get(AHK.seen(c.userId)),
  ])
  const seenDay = Number(seen ?? 0) || 0
  const extras: AnswerHistoryExtras = {
    count,
    unseen: !!latest && seenDay < prev,
  }
  return extras
})

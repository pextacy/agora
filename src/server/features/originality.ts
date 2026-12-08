// Feature "originality" ("Original thinker"): when a day rolls over, every answer nobody else
// gave (a group of one after clustering and mod merges/rejections) earns its author an
// "original thought". Players see their lifetime count, the share of their answered days that
// were original, and their own last few unique answers in a hub panel. Other players' answers
// are never exposed: the panel only ever reads the caller's own record.
//
// Crediting is idempotent per (day, user) via a per-day marker hash written with HSETNX before
// the counters move, so a retried rollover hook never double-counts (a crash between the marker
// and the counters under-counts that one day instead).
import {redis} from '@devvit/web/server'
import {answerKey, cleanDisplay} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  ORIGINALITY_MIN_ANSWERS,
  ORIGINALITY_RECENT_MAX,
  type OriginalItem,
  type OriginalityClearRsp,
  type OriginalityDayStats,
  type OriginalityExtras,
  type OriginalityMeRsp,
  type OriginalitySeenRsp,
  type OriginalityStats,
  originalityPercent,
} from '../../shared/features/originality.ts'
import {getModDecisions, previewClusters} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onRollover,
  onStateExtras,
  type RolloverCtx,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {requireUser} from './util.ts'

const ID = 'originality'
/** GET requests allowed per user per minute. */
export const READS_PER_MINUTE = 30
/** Seen / clear requests allowed per user per minute. */
export const WRITES_PER_MINUTE = 10
/** The rollover hook stops after this long and throws, so the core retries it later. */
export const ROLLOVER_BUDGET_MS = 10_000
/** Users credited in parallel by the rollover hook. */
const ROLLOVER_CHUNK = 25
/** Longest prompt kept per recent item. */
const PROMPT_MAX = 300
/** Per-day idempotency markers only need to outlive rollover retries. */
const MARKER_TTL_SECONDS = 14 * 24 * 60 * 60

export const OK = {
  /**
   * hash: o (originals), d (counted days), last (day of the latest original), seen (latest day
   * seen in the panel), r (JSON StoredItem[] newest first). TTL userDataTtlSeconds, refreshed
   * whenever a day is credited.
   */
  user: (userId: string) => `agora:f:originality:u:${userId}`,
  /** hash: userId -> '1' original / '0' not, for one closed day (idempotency). TTL 14 days. */
  credited: (day: number) => `agora:f:originality:day:${day}:credited`,
  /** hash: answers, originals, counted ('1'/'0') for one closed day. TTL userDataTtlSeconds. */
  dayStats: (day: number) => `agora:f:originality:day:${day}:stats`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'read' | 'write', userId: string, minute: number) =>
    `agora:f:originality:rl:${kind}:${userId}:${minute}`,
}

/** Recent item as stored (compact keys). */
export type StoredItem = {d: number; p: string; a: string}

// ------------------------------------------------------------------ pure helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)

/** Non-negative integer from a stored hash field (junk -> 0). */
export function parseCount(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return 0
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

/** Parses the stored recent list; junk entries are dropped, never thrown. */
export function parseRecent(raw: string | null | undefined): StoredItem[] {
  if (!raw) return []
  try {
    const v: unknown = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    const out: StoredItem[] = []
    for (const x of v) {
      if (!x || typeof x !== 'object') continue
      const e = x as Record<string, unknown>
      if (!isInt(e.d) || e.d < 1 || typeof e.a !== 'string' || !e.a) continue
      out.push({d: e.d, p: typeof e.p === 'string' ? e.p : '', a: e.a})
    }
    return out.sort((a, b) => b.d - a.d).slice(0, ORIGINALITY_RECENT_MAX)
  } catch (err) {
    console.error('originality: bad recent JSON in redis', err)
    return []
  }
}

/** `item` added to `list` (replacing the same day), newest first, capped. */
export function pushRecent(
  list: readonly StoredItem[],
  item: StoredItem,
): StoredItem[] {
  return [item, ...list.filter(x => x.d !== item.d)]
    .sort((a, b) => b.d - a.d)
    .slice(0, ORIGINALITY_RECENT_MAX)
}

/** Lifetime stats from the player's stored hash. */
export function statsOf(hash: Record<string, string>): OriginalityStats {
  const days = parseCount(hash.d)
  // Counters move independently; never report more originals than counted days.
  const originals = Math.min(parseCount(hash.o), days)
  const last = parseCount(hash.last)
  return {
    originals,
    days,
    percent: originalityPercent(originals, days),
    lastDay: originals > 0 && last > 0 ? last : null,
  }
}

/** True when the latest original thought has not been seen in the panel. */
export function isUnseen(hash: Record<string, string>): boolean {
  const last = parseCount(hash.last)
  return last > 0 && parseCount(hash.o) > 0 && parseCount(hash.seen) < last
}

/**
 * Pure: user ids whose answer nobody else gave. An answer is original when its normalised key
 * is the only variant of a group of one in `clusters` (so mod merges make a group non-original
 * and mod-rejected groups never count), and no other player's answer has the same key.
 */
export function findOriginals(
  answers: Readonly<Record<string, string>>,
  clusters: readonly Cluster[],
): Set<string> {
  const singles = new Set<string>()
  for (const c of clusters) {
    if (c.count !== 1) continue
    const variants = Object.entries(c.variants)
    if (variants.length !== 1) continue
    const [key, n] = variants[0] ?? ['', 0]
    if (key && n === 1) singles.add(key)
  }
  const keyOf = new Map<string, string>()
  const perKey = new Map<string, number>()
  for (const [userId, raw] of Object.entries(answers)) {
    if (typeof raw !== 'string') continue
    const key = answerKey(raw)
    if (!key) continue
    keyOf.set(userId, key)
    perKey.set(key, (perKey.get(key) ?? 0) + 1)
  }
  const out = new Set<string>()
  for (const [userId, key] of keyOf) {
    if (singles.has(key) && perKey.get(key) === 1) out.add(userId)
  }
  return out
}

/** Display text for a stored answer, or null if the current filter would reject it. */
export function displayAnswer(raw: string): string | null {
  const f = filterAnswer(raw, limits.answerMaxLength)
  return f.ok ? cleanDisplay(f.clean) : null
}

export function toItem(s: StoredItem): OriginalItem {
  return {day: s.d, prompt: s.p, answer: s.a}
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`originality: expire ${key} failed`, err)
  }
}

async function rateLimited(
  kind: 'read' | 'write',
  userId: string,
  now: number,
): Promise<boolean> {
  const key = OK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  return n > (kind === 'read' ? READS_PER_MINUTE : WRITES_PER_MINUTE)
}

async function readUser(userId: string): Promise<Record<string, string>> {
  return (await redis.hGetAll(OK.user(userId))) ?? {}
}

/** Credits one player for closed day `day`; no-op if they were already credited. */
async function creditUser(
  day: number,
  userId: string,
  item: StoredItem | null,
): Promise<'skipped' | 'counted' | 'original'> {
  const fresh = await redis.hSetNX(OK.credited(day), userId, item ? '1' : '0')
  if (!fresh) return 'skipped'
  const key = OK.user(userId)
  await redis.hIncrBy(key, 'd', 1)
  if (item) {
    await redis.hIncrBy(key, 'o', 1)
    // Only the (locked, serialised) rollover writes `r` and `last`.
    const h = await readUser(userId)
    const recent = pushRecent(parseRecent(h.r), item)
    const last = Math.max(parseCount(h.last), day)
    await redis.hSet(key, {r: JSON.stringify(recent), last: String(last)})
  }
  await expireSafe(key, userDataTtlSeconds)
  return item ? 'original' : 'counted'
}

async function readDayStats(day: number): Promise<OriginalityDayStats | null> {
  if (day < 1) return null
  const h = (await redis.hGetAll(OK.dayStats(day))) ?? {}
  if (h.answers === undefined) return null
  return {
    day,
    answers: parseCount(h.answers),
    originals: parseCount(h.originals),
    counted: h.counted === '1',
  }
}

// ------------------------------------------------------------------ rollover

/** Clusters for the closed day: the core's ranked list, or our own for seeded boards. */
async function clustersFor(c: RolloverCtx): Promise<Cluster[]> {
  if (c.ranked.length > 0) return c.ranked
  const answers = Object.values(c.answers)
  if (answers.length === 0) return []
  return previewClusters(answers, await getModDecisions(c.fromDay))
}

/** Credits every player of a closed day. Exported for tests. */
export async function creditDay(
  c: RolloverCtx,
  budgetMs = ROLLOVER_BUDGET_MS,
): Promise<{originals: number; counted: number; complete: boolean}> {
  const started = Date.now()
  const day = c.fromDay
  const entries = Object.entries(c.answers).filter(
    ([u, raw]) => typeof u === 'string' && u && typeof raw === 'string',
  )
  const counted = entries.length >= ORIGINALITY_MIN_ANSWERS
  const originals = counted
    ? findOriginals(c.answers, await clustersFor(c))
    : new Set<string>()
  const prompt = (c.board.prompt ?? '').slice(0, PROMPT_MAX)
  // Items are built up front: originals whose text the current filter rejects are not credited.
  const items = new Map<string, StoredItem>()
  for (const userId of originals) {
    const shown = displayAnswer(c.answers[userId] ?? '')
    if (shown) items.set(userId, {d: day, p: prompt, a: shown})
  }
  const statsKey = OK.dayStats(day)
  await redis.hSet(statsKey, {
    answers: String(entries.length),
    originals: String(items.size),
    counted: counted ? '1' : '0',
  })
  await expireSafe(statsKey, userDataTtlSeconds)
  if (!counted) return {originals: 0, counted: 0, complete: true}

  const markers = OK.credited(day)
  let done = 0
  for (let i = 0; i < entries.length; i += ROLLOVER_CHUNK) {
    if (Date.now() - started > budgetMs) {
      await expireSafe(markers, MARKER_TTL_SECONDS)
      return {originals: items.size, counted: done, complete: false}
    }
    const chunk = entries.slice(i, i + ROLLOVER_CHUNK)
    await Promise.all(
      chunk.map(async ([userId]) => {
        try {
          await creditUser(day, userId, items.get(userId) ?? null)
        } catch (err) {
          console.error(`originality: crediting ${userId} failed`, err)
        }
      }),
    )
    done += chunk.length
    if (i === 0) await expireSafe(markers, MARKER_TTL_SECONDS)
  }
  return {originals: items.size, counted: done, complete: true}
}

onRollover(ID, async c => {
  const out = await creditDay(c)
  if (!out.complete) {
    // Not marked done: a later scheduler tick retries; markers skip players already credited.
    throw Error(
      `originality: ran out of time after ${out.counted} players of day ${c.fromDay}`,
    )
  }
})

// ------------------------------------------------------------------ routes

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

registerRoute('api/f/originality/me', 'GET', async req => {
  const userId = requireUser(req, 'see your original thoughts')
  if (await rateLimited('read', userId, Date.now())) throw tooMany()
  const [h, lastClosed] = await Promise.all([
    readUser(userId),
    readDayStats(req.currentDay - 1),
  ])
  const rsp: OriginalityMeRsp = {
    stats: statsOf(h),
    recent: parseRecent(h.r).map(toItem),
    lastClosed,
    unseen: isUnseen(h),
  }
  return rsp
})

registerRoute('api/f/originality/seen', 'POST', async req => {
  const userId = requireUser(req, 'see your original thoughts')
  if (await rateLimited('write', userId, Date.now())) throw tooMany()
  const key = OK.user(userId)
  const h = await readUser(userId)
  const last = parseCount(h.last)
  if (last > 0 && parseCount(h.seen) < last) {
    await redis.hSet(key, {seen: String(last)})
    await expireSafe(key, userDataTtlSeconds)
  }
  const rsp: OriginalitySeenRsp = {unseen: false}
  return rsp
})

registerRoute('api/f/originality/clear', 'POST', async req => {
  const userId = requireUser(req, 'see your original thoughts')
  if (req.body.confirm !== true) {
    throw new FeatureError(400, 'empty', 'Confirm to clear your record.')
  }
  if (await rateLimited('write', userId, Date.now())) throw tooMany()
  await redis.del(OK.user(userId))
  const rsp: OriginalityClearRsp = {cleared: true}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const h = await readUser(c.userId)
  const x: OriginalityExtras = {...statsOf(h), unseen: isUnseen(h)}
  return x
})

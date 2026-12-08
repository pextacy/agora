// Feature "hivemind-score": at every rollover each player's answer to the closed day is matched
// against the ranked groups (core cluster matching, the same rankOf the "your answer" card uses).
// An answer whose group made the top board is "in sync with the crowd"; its group's share of all
// answers is recorded too. Lifetime totals (days, in sync, share sum) are kept per player with
// atomic counters guarded by a per-day HSETNX, so a retried rollover hook never counts twice.
// State extras carry the summary + latest day for the ask card; a paginated history route and a
// reset route back the hub panel. Mod tile removals made after the rollover are applied on read
// so a removed group's label is never echoed back.
import {redis} from '@devvit/web/server'
import {cleanDisplay, rankOf} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  emptyHivemindSummary,
  HIVEMIND_MAX_DAYS,
  HIVEMIND_MAX_PAGE,
  HIVEMIND_PAGE_SIZE,
  type HivemindDay,
  type HivemindExtras,
  type HivemindHistoryRsp,
  type HivemindOutcome,
  type HivemindResetRsp,
  type HivemindSummary,
} from '../../shared/features/hivemind-score.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {visibleTiles} from '../guess.ts'
import {
  FeatureError,
  onRollover,
  onStateExtras,
  type RolloverCtx,
  registerRoute,
} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'hivemind-score'
/** History requests allowed per user per minute. */
export const READS_PER_MINUTE = 30
/** Reset requests allowed per user per minute. */
export const WRITES_PER_MINUTE = 5
/** The rollover hook gives up (and is retried by a later scheduler tick) after this long. */
export const ROLLOVER_BUDGET_MS = 12_000
/** Players scored in parallel by the rollover hook. */
const ROLLOVER_CHUNK = 25
/** Longest prompt text kept per record (prompts are short; this only guards against junk). */
const PROMPT_MAX = 300
/** Community per-day sync stats are kept this long (not user data). */
const DAY_STATS_TTL_SECONDS = 120 * 24 * 60 * 60
/** Trim the per-player history list every this many scored days. */
const TRIM_EVERY = 10

export const HMK = {
  /**
   * hash per player: `n` days scored, `s` days in sync, `sh` sum of shares in tenths of a
   * percent, and `d:<day>` -> JSON StoredDay. TTL userDataTtlSeconds, refreshed on every write.
   */
  user: (userId: string) => `agora:f:hivemind-score:u:${userId}`,
  /** hash per closed day: `answered`, `sync` counters and `_done` once the hook finished. */
  day: (day: number) => `agora:f:hivemind-score:day:${day}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'read' | 'write', userId: string, minute: number) =>
    `agora:f:hivemind-score:rl:${kind}:${userId}:${minute}`,
} as const

const DAY_FIELD = /^d:(\d{1,9})$/
const dayField = (day: number) => `d:${day}`

/** Compact stored record of one scored day. */
export type StoredDay = {
  /** Outcome. */
  o: HivemindOutcome
  /** Answer (display-cleaned). */
  a: string
  /** Prompt of that day. */
  p: string
  /** Group label (sync / off only). */
  l?: string
  /** Tile rank at rollover (sync only). */
  r?: number
  /** Share of the group in tenths of a percent (0..1000). */
  sh: number
  /** Cluster key of the group (to apply later mod removals). */
  k?: string
}

// ------------------------------------------------------------------ pure helpers

const OUTCOMES: readonly HivemindOutcome[] = [
  'sync',
  'off',
  'unranked',
  'hidden',
]

/** Share of `count` among `total` in tenths of a percent, clamped to 0..1000. */
export function shareTenths(count: number, total: number): number {
  if (!(total > 0) || !(count > 0)) return 0
  return Math.max(0, Math.min(1000, Math.round((count / total) * 1000)))
}

/** Pure: scores one raw answer against the closed day's board and ranked groups. */
export function scoreAnswer(
  raw: string,
  board: StoredBoard,
  ranked: readonly Cluster[],
): StoredDay {
  const a = Array.from(cleanDisplay(raw))
    .slice(0, limits.answerMaxLength)
    .join('')
  const p = board.prompt.slice(0, PROMPT_MAX)
  const hit = rankOf(ranked, raw)
  if (!hit) return {o: 'unranked', a, p, sh: 0}
  const {cluster} = hit
  const sh = shareTenths(cluster.count, board.total)
  if (board.removed.includes(cluster.key)) {
    return {o: 'hidden', a, p, sh, k: cluster.key}
  }
  const visible = visibleTiles(board)
  const idx = visible.findIndex(t => t.key === cluster.key)
  const tile = idx >= 0 ? visible[idx] : undefined
  if (tile) {
    return {o: 'sync', a, p, l: tile.label, r: idx + 1, sh, k: cluster.key}
  }
  return {o: 'off', a, p, l: cluster.label, sh, k: cluster.key}
}

/** Parses a stored record; null for junk. */
export function parseDay(raw: string | null | undefined): StoredDay | null {
  if (!raw) return null
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return null
  }
  if (!v || typeof v !== 'object') return null
  const x = v as Record<string, unknown>
  if (!OUTCOMES.includes(x.o as HivemindOutcome)) return null
  if (typeof x.a !== 'string') return null
  const sh =
    typeof x.sh === 'number' && Number.isFinite(x.sh)
      ? Math.max(0, Math.min(1000, Math.round(x.sh)))
      : 0
  const out: StoredDay = {
    o: x.o as HivemindOutcome,
    a: x.a,
    p: typeof x.p === 'string' ? x.p : '',
    sh,
  }
  if (typeof x.l === 'string' && (out.o === 'sync' || out.o === 'off')) {
    out.l = x.l
  }
  if (
    out.o === 'sync' &&
    typeof x.r === 'number' &&
    Number.isInteger(x.r) &&
    x.r > 0
  ) {
    out.r = x.r
  }
  if (typeof x.k === 'string') out.k = x.k
  return out
}

function intField(v: string | undefined): number {
  const n = v === undefined ? 0 : Number.parseInt(v, 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** Day records of a player's hash, newest first. */
export function recordsOf(
  hash: Record<string, string> | null | undefined,
): {day: number; rec: StoredDay}[] {
  const out: {day: number; rec: StoredDay}[] = []
  for (const [field, value] of Object.entries(hash ?? {})) {
    const m = DAY_FIELD.exec(field)
    if (!m) continue
    const day = Number(m[1])
    if (!(day > 0)) continue
    const rec = parseDay(value)
    if (rec) out.push({day, rec})
  }
  return out.sort((a, b) => b.day - a.day)
}

/** Consecutive in-sync days from the newest record; a skipped or off day ends it. */
export function syncStreak(records: readonly {day: number; rec: StoredDay}[]) {
  let streak = 0
  let prev: number | null = null
  for (const {day, rec} of records) {
    if (rec.o !== 'sync') break
    if (prev !== null && day !== prev - 1) break
    streak++
    prev = day
  }
  return streak
}

/** Pure: lifetime summary from a player's hash. */
export function summarise(
  hash: Record<string, string> | null | undefined,
): HivemindSummary {
  const h = hash ?? {}
  const days = intField(h.n)
  if (days === 0) return emptyHivemindSummary()
  const inSync = Math.min(days, intField(h.s))
  const shareSum = intField(h.sh)
  return {
    days,
    inSync,
    syncPct: Math.round((inSync / days) * 100),
    avgShare: Math.min(100, Math.round(shareSum / days) / 10),
    streak: syncStreak(recordsOf(h)),
  }
}

/** Percent of a day's answerers in sync, or null when unknown. */
export function crowdSyncOf(
  stats: Record<string, string> | null | undefined,
): number | null {
  const answered = intField(stats?.answered)
  if (answered === 0) return null
  return Math.round(
    (Math.min(answered, intField(stats?.sync)) / answered) * 100,
  )
}

/**
 * Pure: the client view of a record against the live board (mods may have removed tiles since
 * the rollover). A removed group keeps its outcome but loses its label and rank.
 */
export function liveDay(
  day: number,
  rec: StoredDay,
  board: StoredBoard | null,
  crowdSync: number | null,
): HivemindDay {
  const view: HivemindDay = {
    day,
    prompt: rec.p,
    answer: rec.a,
    outcome: rec.o,
    label: rec.o === 'sync' || rec.o === 'off' ? (rec.l ?? null) : null,
    rank: rec.o === 'sync' ? (rec.r ?? null) : null,
    share: rec.o === 'unranked' ? 0 : rec.sh / 10,
    crowdSync,
  }
  if (!board || board.day !== day || !rec.k) return view
  if (board.removed.includes(rec.k)) {
    view.label = null
    view.rank = null
    return view
  }
  if (rec.o === 'sync') {
    const idx = visibleTiles(board).findIndex(t => t.key === rec.k)
    if (idx >= 0) view.rank = idx + 1
  }
  return view
}

/** Validates an optional positive integer query/body value. */
export function parsePositiveInt(raw: unknown, what: string): number | null {
  if (raw === null || raw === undefined || raw === '') return null
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d{1,9}$/.test(raw)
        ? Number(raw)
        : Number.NaN
  if (!Number.isInteger(n) || n < 1 || n > 999_999_999) {
    throw new FeatureError(400, 'empty', `Invalid ${what}.`)
  }
  return n
}

export function parseLimit(raw: string | null): number {
  const n = parsePositiveInt(raw === '0' ? '1' : raw, 'limit')
  if (n === null) return HIVEMIND_PAGE_SIZE
  return Math.min(HIVEMIND_MAX_PAGE, n)
}

/** Pure: newest-first page of records strictly older than `before`. */
export function pageOf<T extends {day: number}>(
  all: readonly T[],
  before: number | null,
  limit: number,
): {page: T[]; nextBefore: number | null} {
  const from = before === null ? all : all.filter(r => r.day < before)
  const page = from.slice(0, limit)
  const last = page[page.length - 1]
  return {
    page,
    nextBefore: from.length > page.length && last ? last.day : null,
  }
}

// ------------------------------------------------------------------ redis helpers

async function rateLimited(
  kind: 'read' | 'write',
  userId: string,
  now: number,
): Promise<boolean> {
  const key = HMK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > (kind === 'read' ? READS_PER_MINUTE : WRITES_PER_MINUTE)
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`hivemind-score: expire ${key} failed`, err)
  }
}

/** Keeps the newest HIVEMIND_MAX_DAYS day records of a player (totals are untouched). */
async function trimUser(userId: string): Promise<void> {
  const key = HMK.user(userId)
  const records = recordsOf(await redis.hGetAll(key))
  const old = records.slice(HIVEMIND_MAX_DAYS).map(r => dayField(r.day))
  if (old.length > 0) await redis.hDel(key, old)
}

/**
 * Scores one player for `day`. Idempotent: the day record is written with HSETNX first and
 * the counters only move when that write was new. Returns the record when it was counted.
 */
export async function recordDay(
  userId: string,
  day: number,
  rec: StoredDay,
): Promise<boolean> {
  const key = HMK.user(userId)
  const fresh = await redis.hSetNX(key, dayField(day), JSON.stringify(rec))
  if (!fresh) return false
  const n = await redis.hIncrBy(key, 'n', 1)
  if (rec.o === 'sync') await redis.hIncrBy(key, 's', 1)
  if (rec.o !== 'unranked' && rec.sh > 0) {
    await redis.hIncrBy(key, 'sh', rec.sh)
  }
  await expireSafe(key, userDataTtlSeconds)
  if (n % TRIM_EVERY === 0) {
    try {
      await trimUser(userId)
    } catch (err) {
      console.error('hivemind-score: trim failed', err)
    }
  }
  return true
}

/** Scores every answer of the closed day. Throws past the time budget so the hook is retried. */
export async function scoreDay(
  c: Pick<RolloverCtx, 'fromDay' | 'board' | 'ranked' | 'answers'>,
  budgetMs: number = ROLLOVER_BUDGET_MS,
): Promise<{scored: number; skipped: boolean}> {
  if (c.board.seeded || c.ranked.length === 0) return {scored: 0, skipped: true}
  const dayKey = HMK.day(c.fromDay)
  if (await redis.hGet(dayKey, '_done')) {
    return {scored: 0, skipped: true}
  }
  const started = Date.now()
  const entries = Object.entries(c.answers).filter(
    ([u, raw]) => typeof u === 'string' && u !== '' && typeof raw === 'string',
  )
  let scored = 0
  for (let i = 0; i < entries.length; i += ROLLOVER_CHUNK) {
    if (Date.now() - started > budgetMs) {
      throw Error(
        `budget exhausted after ${scored} players for day ${c.fromDay}; a retry resumes`,
      )
    }
    const chunk = entries.slice(i, i + ROLLOVER_CHUNK)
    const results = await Promise.all(
      chunk.map(async ([userId, raw]) => {
        try {
          const rec = scoreAnswer(raw, c.board, c.ranked)
          return (await recordDay(userId, c.fromDay, rec)) ? rec : null
        } catch (err) {
          console.error(`hivemind-score: scoring ${userId} failed`, err)
          return null
        }
      }),
    )
    const counted = results.filter((r): r is StoredDay => r !== null)
    const sync = counted.filter(r => r.o === 'sync').length
    if (counted.length > 0) {
      await redis.hIncrBy(dayKey, 'answered', counted.length)
      if (sync > 0) await redis.hIncrBy(dayKey, 'sync', sync)
    }
    scored += counted.length
  }
  await redis.hSet(dayKey, {_done: String(Date.now())})
  await expireSafe(dayKey, DAY_STATS_TTL_SECONDS)
  return {scored, skipped: false}
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

// ------------------------------------------------------------------ routes

registerRoute('api/f/hivemind-score/history', 'GET', async req => {
  const userId = requireUser(req, 'see your hive-mind score')
  const before = parsePositiveInt(req.query.get('before'), 'page')
  const limit = parseLimit(req.query.get('limit'))
  if (await rateLimited('read', userId, Date.now())) throw tooMany()
  const hash = await redis.hGetAll(HMK.user(userId))
  const all = recordsOf(hash)
  const {page, nextBefore} = pageOf(all, before, limit)
  const items = await Promise.all(
    page.map(async ({day, rec}) => {
      const [board, stats] = await Promise.all([
        rec.k
          ? getBoard(day).catch((err: unknown) => {
              console.error(`hivemind-score: board ${day} failed`, err)
              return null
            })
          : Promise.resolve(null),
        redis.hGetAll(HMK.day(day)).catch((err: unknown) => {
          console.error(`hivemind-score: day stats ${day} failed`, err)
          return {}
        }),
      ])
      return liveDay(day, rec, board, crowdSyncOf(stats))
    }),
  )
  const rsp: HivemindHistoryRsp = {
    summary: summarise(hash),
    items,
    total: all.length,
    nextBefore,
  }
  return rsp
})

registerRoute('api/f/hivemind-score/reset', 'POST', async req => {
  const userId = requireUser(req, 'see your hive-mind score')
  if (req.body.confirm !== true) {
    throw new FeatureError(
      400,
      'empty',
      'Confirm to reset your hive-mind score.',
    )
  }
  if (await rateLimited('write', userId, Date.now())) throw tooMany()
  const key = HMK.user(userId)
  const cleared = intField((await redis.hGetAll(key))?.n)
  await redis.del(key)
  const rsp: HivemindResetRsp = {cleared, summary: emptyHivemindSummary()}
  return rsp
})

// ------------------------------------------------------------------ hooks

onRollover(ID, async c => {
  const out = await scoreDay(c)
  if (!out.skipped) {
    console.log(
      `hivemind-score: day ${c.fromDay}: scored ${out.scored} players`,
    )
  }
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const hash = await redis.hGetAll(HMK.user(c.userId))
  const summary = summarise(hash)
  const newest = recordsOf(hash)[0]
  let last: HivemindDay | null = null
  if (newest) {
    let crowd: number | null = null
    try {
      crowd = crowdSyncOf(await redis.hGetAll(HMK.day(newest.day)))
    } catch (err) {
      console.error('hivemind-score: day stats failed', err)
    }
    last = liveDay(newest.day, newest.rec, c.board, crowd)
  }
  const extras: HivemindExtras = {summary, last}
  return extras
})

// Feature "score-distribution": a histogram of every final score on a board (buckets of 10) for
// players who finished it. Each fresh finish is counted once (onFinish): a per-post hash of exact
// score -> count gives both the histogram and an exact percentile in one read, and a per-post
// userId -> score hash (hSetNX) makes counting idempotent, so a finish seen again (self-heal on
// state, leaderboard backfill on the route) never counts twice. Scores always come from the
// server (finish hook / leaderboard), never from the client.
import {redis} from '@devvit/web/server'
import {
  bucketOf,
  SCORE_BUCKET_SIZE,
  SCORE_BUCKETS_MAX,
  SCORE_BUCKETS_MIN,
  SCORE_MAX,
  type ScoreBucket,
  type ScoreDistributionRsp,
  type ScoreDistributionView,
} from '../../shared/features/score-distribution.ts'
import {getBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'score-distribution'
/** Today-route reads allowed per user per minute (the card's refresh button). */
const READS_PER_MINUTE = 30
/** Leaderboards up to this size are reconciled into the counts on a route read. */
const BACKFILL_MAX = 2000

export const SDK = {
  /** hash: exact score -> number of players who finished `postDay` with it. TTL userDataTtlSeconds. */
  counts: (postDay: number) =>
    `agora:f:score-distribution:post:${postDay}:counts`,
  /** hash: userId -> counted score for `postDay` (idempotency). TTL userDataTtlSeconds. */
  counted: (postDay: number) =>
    `agora:f:score-distribution:post:${postDay}:counted`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:score-distribution:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** Server-side score sanitising: integer in 0..SCORE_MAX, null when not a number. */
export function cleanScore(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(SCORE_MAX, Math.round(n)))
}

/** Parses the counts hash into score -> count, dropping malformed fields. */
export function parseCounts(
  raw: Record<string, string> | null | undefined,
): Map<number, number> {
  const out = new Map<number, number>()
  for (const [field, value] of Object.entries(raw ?? {})) {
    if (!/^\d+$/.test(field)) continue
    const score = cleanScore(Number(field))
    const count = Number.parseInt(value, 10)
    if (score === null || !Number.isFinite(count) || count <= 0) continue
    out.set(score, (out.get(score) ?? 0) + count)
  }
  return out
}

/** Buckets of SCORE_BUCKET_SIZE from 0 up to the highest non-empty one (at least SCORE_BUCKETS_MIN). */
export function toBuckets(
  counts: ReadonlyMap<number, number>,
  ensure = 0,
): ScoreBucket[] {
  let last = Math.max(SCORE_BUCKETS_MIN - 1, bucketOf(ensure))
  for (const [score, n] of counts)
    if (n > 0) last = Math.max(last, bucketOf(score))
  last = Math.min(last, SCORE_BUCKETS_MAX - 1)
  const buckets: ScoreBucket[] = Array.from({length: last + 1}, (_, i) => ({
    min: i * SCORE_BUCKET_SIZE,
    max:
      i === SCORE_BUCKETS_MAX - 1
        ? null
        : i * SCORE_BUCKET_SIZE + SCORE_BUCKET_SIZE - 1,
    count: 0,
  }))
  for (const [score, n] of counts) {
    const b = buckets[bucketOf(score)]
    if (b && n > 0) b.count += n
  }
  return buckets
}

function medianOf(counts: ReadonlyMap<number, number>, total: number): number {
  if (total <= 0) return 0
  const sorted = [...counts.entries()].sort((a, b) => a[0] - b[0])
  const at = (idx: number): number => {
    let seen = 0
    for (const [score, n] of sorted) {
      seen += n
      if (idx < seen) return score
    }
    return sorted[sorted.length - 1]?.[0] ?? 0
  }
  const mid = Math.floor(total / 2)
  const m = total % 2 === 1 ? at(mid) : (at(mid - 1) + at(mid)) / 2
  return Math.round(m * 10) / 10
}

/**
 * Distribution as `score`'s owner sees it. The owner is always counted (added when the counts
 * do not include them yet, e.g. read before their own count landed).
 */
export function summarize(
  postDay: number,
  raw: ReadonlyMap<number, number>,
  myScore: number,
): ScoreDistributionView {
  const score = cleanScore(myScore) ?? 0
  const counts = new Map(raw)
  if ((counts.get(score) ?? 0) < 1) counts.set(score, 1)
  let total = 0
  let below = 0
  let above = 0
  let sum = 0
  for (const [s, n] of counts) {
    total += n
    sum += s * n
    if (s < score) below += n
    else if (s > score) above += n
  }
  const tied = Math.max(0, total - below - above - 1)
  const others = total - 1
  return {
    postDay,
    total,
    score,
    bucket: bucketOf(score),
    buckets: toBuckets(counts, score),
    below,
    tied,
    above,
    percentile: others > 0 ? Math.round((100 * below) / others) : null,
    topPercent: Math.max(
      1,
      Math.min(100, Math.ceil((100 * (above + 1)) / total)),
    ),
    average: Math.round((sum / total) * 10) / 10,
    median: medianOf(counts, total),
  }
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`score-distribution: expire ${key} failed`, err)
  }
}

/**
 * Counts `userId`'s final score on `postDay` once. Returns true when this call counted it.
 * hSetNX on the per-user marker is the idempotency gate; the counter is an atomic hIncrBy.
 */
export async function countScore(
  postDay: number,
  userId: string,
  rawScore: number,
): Promise<boolean> {
  const score = cleanScore(rawScore)
  if (score === null) return false
  const markerKey = SDK.counted(postDay)
  const fresh = await redis.hSetNX(markerKey, userId, String(score))
  if (fresh !== 1) return false
  const countsKey = SDK.counts(postDay)
  await redis.hIncrBy(countsKey, String(score), 1)
  await Promise.all([expireSafe(markerKey), expireSafe(countsKey)])
  return true
}

export async function readCounts(
  postDay: number,
): Promise<Map<number, number>> {
  return parseCounts(await redis.hGetAll(SDK.counts(postDay)))
}

/** The player's stored (server-authoritative) final score, or null if they have not finished. */
async function storedScore(
  postDay: number,
  userId: string,
): Promise<number | null> {
  const s = await redis.zScore(K.leaderboard(postDay), userId)
  return s === undefined || s === null ? null : cleanScore(s)
}

/**
 * Counts leaderboard entries recorded before this feature saw them (feature installed mid-day,
 * a finish hook that timed out). Idempotent; skipped for very large leaderboards.
 */
export async function backfill(postDay: number): Promise<number> {
  const lbKey = K.leaderboard(postDay)
  const [players, counted] = await Promise.all([
    redis.zCard(lbKey),
    redis.hLen(SDK.counted(postDay)),
  ])
  if (players <= counted || players > BACKFILL_MAX) return 0
  const entries = await redis.zRange(lbKey, 0, -1, {by: 'rank'})
  let added = 0
  for (const e of entries) {
    if (await countScore(postDay, e.member, e.score)) added++
  }
  return added
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = SDK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

/** Distribution for a finished player; self-heals a missing count of their own score. */
async function viewFor(
  postDay: number,
  userId: string,
  score: number,
): Promise<ScoreDistributionView> {
  try {
    await countScore(postDay, userId, score)
  } catch (err) {
    console.error('score-distribution: self-count failed', err)
  }
  return summarize(postDay, await readCounts(postDay), score)
}

// ------------------------------------------------------------------ route

registerRoute(
  'api/f/score-distribution/today',
  'GET',
  async (req): Promise<ScoreDistributionRsp> => {
    const userId = requireUser(req, 'see how everyone scored')
    if (await rateLimited(userId, Date.now())) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const postDay = req.postDay
    if (!(await getBoard(postDay - 1))) {
      throw new FeatureError(404, 'no_board', 'There is no board to play yet.')
    }
    const score = await storedScore(postDay, userId)
    if (score === null) {
      throw new FeatureError(
        404,
        'not_found',
        'Finish the game to see how everyone scored.',
      )
    }
    try {
      await backfill(postDay)
    } catch (err) {
      console.error('score-distribution: backfill failed', err)
    }
    return {distribution: await viewFor(postDay, userId, score)}
  },
)

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  try {
    await countScore(c.postDay, c.userId, c.score)
  } catch (err) {
    console.error('score-distribution: counting a finish failed', err)
  }
  return summarize(c.postDay, await readCounts(c.postDay), c.score)
})

onStateExtras(ID, async c => {
  if (!c.userId || !c.board || !c.guess || c.guess.status === 'playing') {
    return undefined
  }
  const score = await storedScore(c.postDay, c.userId)
  if (score === null) return undefined
  return viewFor(c.postDay, c.userId, score)
})

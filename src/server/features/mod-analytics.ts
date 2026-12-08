// Feature "mod-analytics": moderator-only analytics for the last 30 game days.
//
// Collection (own hooks, never blocking the core game; every hook catches and logs):
// - onFinish: a player finishing the guess game of post day d is added to a per-day zset
//   (userId -> score, short TTL) whose zAdd result dedupes; first finishes bump the day's
//   aggregate counters (finishers, wins, scoreSum). Retention: if the same user finished day d-1
//   (or d+1, for a late archive play) a per-day "retained" zset records the pair exactly once.
// - onAnswerAccepted: bumps the day's "submitted" counter.
// - onRollover: stores the closed day's final answer count.
// Aggregate counters hold no user data and live ~40 days; per-user zsets expire after a week.
//
// Routes: GET api/f/mod-analytics/summary (?days=7..30), mods only, rate-limited.
// stateExtras: {isMod} for logged-in users (UI hint only).
import {redis} from '@devvit/web/server'
import {
  ANALYTICS_DAYS_MAX,
  clampWindow,
  type DayStat,
  isoDate,
  MOD_ANALYTICS_ID,
  ModAnalyticsEndpoint,
  type ModAnalyticsExtras,
  type ModAnalyticsRsp,
  parseCounters,
  toDayStat,
  totalsOf,
} from '../../shared/features/mod-analytics.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onAnswerAccepted,
  onFinish,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {isModerator} from '../perm.ts'

const ID = MOD_ANALYTICS_ID
const daySeconds = 24 * 60 * 60

/** Aggregate (anonymous) per-day counters: window + margin. */
export const COUNTERS_TTL_SECONDS = (ANALYTICS_DAYS_MAX + 10) * daySeconds
/** Per-user membership sets: long enough for retention pairs, well inside the user-data rule. */
export const MEMBERS_TTL_SECONDS = Math.min(7 * daySeconds, userDataTtlSeconds)
/** Summary reads per moderator per minute. */
export const READS_PER_MINUTE = 30
/** Highest score counted (guards the sum against a broken adjuster). */
const SCORE_CAP = 100_000

export const AK = {
  /** hash: finishers, wins, scoreSum, submitted, answersFinal, retained. TTL COUNTERS_TTL_SECONDS. */
  day: (day: number) => `agora:f:mod-analytics:day:${day}`,
  /** zset: userId -> final score of finishers of post day `day`. TTL MEMBERS_TTL_SECONDS. */
  players: (day: number) => `agora:f:mod-analytics:players:${day}`,
  /** zset: userId -> 1 for finishers of `day` who also finished `day`-1. TTL MEMBERS_TTL_SECONDS. */
  retained: (day: number) => `agora:f:mod-analytics:retained:${day}`,
  /** string counter with TTL: per-mod read rate limit bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:mod-analytics:rl:${userId}:${minute}`,
}

// ------------------------------------------------------------------ helpers

function validDay(day: unknown): day is number {
  return typeof day === 'number' && Number.isInteger(day) && day > 0
}

function cleanScore(score: unknown): number {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0
  return Math.max(0, Math.min(SCORE_CAP, Math.round(score)))
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`mod-analytics: expire ${key} failed`, err)
  }
}

async function bump(day: number, field: string, by = 1): Promise<void> {
  const key = AK.day(day)
  await redis.hIncrBy(key, field, by)
  await expireSafe(key, COUNTERS_TTL_SECONDS)
}

/** Records the retention pair (day-1, day) for `userId` exactly once. */
async function markRetained(day: number, userId: string): Promise<boolean> {
  const key = AK.retained(day)
  const added = await redis.zAdd(key, {member: userId, score: 1})
  if (added !== 1) return false
  await expireSafe(key, MEMBERS_TTL_SECONDS)
  await bump(day, 'retained')
  return true
}

/**
 * Counts one finished game. Idempotent per (day, user). Returns false when it was already counted.
 * Exported for tests.
 */
export async function recordFinish(
  day: number,
  userId: string,
  score: number,
  won: boolean,
): Promise<boolean> {
  if (!validDay(day) || !userId) return false
  const s = cleanScore(score)
  const key = AK.players(day)
  const added = await redis.zAdd(key, {member: userId, score: s})
  if (added !== 1) return false
  await expireSafe(key, MEMBERS_TTL_SECONDS)
  const dayKey = AK.day(day)
  await redis.hIncrBy(dayKey, 'finishers', 1)
  if (s > 0) await redis.hIncrBy(dayKey, 'scoreSum', s)
  if (won) await redis.hIncrBy(dayKey, 'wins', 1)
  await expireSafe(dayKey, COUNTERS_TTL_SECONDS)
  const [prev, next] = await Promise.all([
    day > 1 ? redis.zScore(AK.players(day - 1), userId) : undefined,
    redis.zScore(AK.players(day + 1), userId),
  ])
  if (prev !== undefined && prev !== null) await markRetained(day, userId)
  if (next !== undefined && next !== null) await markRetained(day + 1, userId)
  return true
}

/** Throws unless the requester is a logged-in moderator. */
async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can see analytics.',
    )
  }
  return req.userId
}

async function rateLimit(userId: string): Promise<void> {
  const key = AK.rate(userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > READS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

/** Builds the summary for the `window` days ending at `lastDay` (oldest first). Exported for tests. */
export async function buildSummary(
  lastDay: number,
  window: number,
  now: number,
): Promise<ModAnalyticsRsp> {
  const w = clampWindow(window)
  const first = Math.max(1, lastDay - w + 1)
  const span: number[] = []
  for (let d = first; d <= lastDay; d++) span.push(d)
  const [counters, prev, metas] = await Promise.all([
    Promise.all(span.map(d => redis.hGetAll(AK.day(d)))),
    first > 1 ? redis.hGetAll(AK.day(first - 1)) : Promise.resolve({}),
    Promise.all(
      span.map(d =>
        getDayMeta(d).catch(err => {
          console.error(`mod-analytics: meta ${d} failed`, err)
          return null
        }),
      ),
    ),
  ])
  let prevFinishers = parseCounters(prev).finishers
  const days: DayStat[] = span.map((d, i) => {
    const c = parseCounters(counters[i])
    const stat = toDayStat(d, c, prevFinishers, isoDate(metas[i]?.startedAt))
    prevFinishers = c.finishers
    return stat
  })
  return {
    currentDay: lastDay,
    window: w,
    days,
    totals: totalsOf(days),
    generatedAt: now,
  }
}

// ------------------------------------------------------------------ routes

registerRoute(ModAnalyticsEndpoint.Summary, 'GET', async req => {
  const userId = await requireMod(req)
  await rateLimit(userId)
  const window = clampWindow(req.query.get('days') ?? undefined)
  if (!validDay(req.currentDay)) {
    throw new FeatureError(404, 'not_found', 'Agora has not started yet.')
  }
  return buildSummary(req.currentDay, window, Date.now())
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const extras: ModAnalyticsExtras = {isMod: await c.isMod()}
  return extras
})

onFinish(ID, async c => {
  try {
    await recordFinish(c.postDay, c.userId, c.score, c.view.status === 'won')
  } catch (err) {
    console.error('mod-analytics: recording finish failed', err)
  }
  return undefined
})

onAnswerAccepted(ID, async c => {
  try {
    if (validDay(c.postDay)) await bump(c.postDay, 'submitted')
  } catch (err) {
    console.error('mod-analytics: recording answer failed', err)
  }
})

onRollover(ID, async c => {
  try {
    if (!validDay(c.fromDay)) return
    const n = Object.keys(c.answers ?? {}).length
    const key = AK.day(c.fromDay)
    await redis.hSet(key, {answersFinal: String(n)})
    await expireSafe(key, COUNTERS_TTL_SECONDS)
  } catch (err) {
    console.error('mod-analytics: recording rollover failed', err)
  }
})

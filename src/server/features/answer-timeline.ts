// Feature "answer-timeline": counts answer submissions per hour of each ask day (onAnswerAccepted,
// one atomic HINCRBY per answer) and shows players who answered a bar chart of the day so far
// (StateRsp extras / GET today), plus the timelines of earlier days (GET history, hub panel).
// Counts are aggregate (no user ids stored); withdrawn answers are not subtracted (no hook).
import {redis} from '@devvit/web/server'
import {
  type AnswerTimelineExtras,
  type AnswerTimelineHistoryRsp,
  HOUR_MS,
  peakIndex,
  TIMELINE_DEFAULT_HOURS,
  TIMELINE_HISTORY_DAYS,
  TIMELINE_MAX_HOURS,
  type TimelineHistoryItem,
  type TimelineView,
} from '../../shared/features/answer-timeline.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  onAnswerAccepted,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'answer-timeline'
/** Timeline reads allowed per user per minute. */
export const ACTIONS_PER_MINUTE = 30
/** Timelines are aggregate (no user data) but only the last couple of weeks are ever shown. */
export const TIMELINE_TTL_SECONDS = userDataTtlSeconds

export const ATK = {
  /** hash: fields start, end (epoch ms) and h:<i> -> submissions in hour i of the ask `day`. */
  day: (day: number) => `agora:f:answer-timeline:day:${day}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:answer-timeline:rl:${userId}:${minute}`,
}

// ------------------------------------------------------------------ pure helpers

/** Hour bucket of `at` for a day starting at `start`, clamped to [0, TIMELINE_MAX_HOURS - 1]. */
export function bucketIndex(at: number, start: number): number {
  if (!Number.isFinite(at) || !Number.isFinite(start)) return 0
  const i = Math.floor((at - start) / HOUR_MS)
  return Math.max(0, Math.min(TIMELINE_MAX_HOURS - 1, i))
}

/** Number of hourly buckets for a day spanning [start, end); default when `end` is unknown. */
export function hourCount(start: number, end: number): number {
  if (!(start > 0) || !(end > start)) return TIMELINE_DEFAULT_HOURS
  return Math.max(
    1,
    Math.min(TIMELINE_MAX_HOURS, Math.ceil((end - start) / HOUR_MS)),
  )
}

/**
 * Builds the view from a stored timeline hash. `fallback` supplies start/end when the hash lacks
 * them (e.g. older data). Returns null when there is no usable start time.
 */
export function buildTimeline(
  day: number,
  raw: Record<string, string> | null | undefined,
  opts: {open: boolean; fallbackStart?: number; fallbackEnd?: number},
): TimelineView | null {
  const h = raw ?? {}
  const start = toPosInt(h.start) || (opts.fallbackStart ?? 0)
  if (!(start > 0)) return null
  const end = toPosInt(h.end) || (opts.fallbackEnd ?? 0)
  const counts = new Map<number, number>()
  let last = -1
  for (const [field, value] of Object.entries(h)) {
    const m = /^h:(\d{1,3})$/.exec(field)
    if (!m) continue
    const i = Number(m[1])
    const n = toPosInt(value)
    if (i >= TIMELINE_MAX_HOURS || n === 0) continue
    counts.set(i, n)
    if (i > last) last = i
  }
  const length = Math.min(
    TIMELINE_MAX_HOURS,
    Math.max(hourCount(start, end), last + 1),
  )
  const hours = Array.from({length}, (_, i) => counts.get(i) ?? 0)
  return {
    day,
    start,
    hours,
    total: hours.reduce((a, b) => a + b, 0),
    peak: peakIndex(hours),
    open: opts.open,
  }
}

// ------------------------------------------------------------------ storage

/** Adds one submission at `at` to the timeline of ask `day`. */
export async function recordAnswer(day: number, at: number): Promise<void> {
  const key = ATK.day(day)
  let start = toPosInt(await redis.hGet(key, 'start'))
  if (!start) {
    const meta = await getDayMeta(day)
    const candidate =
      meta && meta.startedAt > 0 && meta.startedAt <= at
        ? meta.startedAt
        : Math.floor(at / HOUR_MS) * HOUR_MS
    // First writer wins, so concurrent first answers agree on the start.
    const created = await redis.hSetNX(key, 'start', String(candidate))
    if (created) {
      if (meta && meta.closesAt > candidate) {
        await redis.hSetNX(key, 'end', String(meta.closesAt))
      }
      await redis.expire(key, TIMELINE_TTL_SECONDS)
    }
    start = toPosInt(await redis.hGet(key, 'start')) || candidate
  }
  await redis.hIncrBy(key, `h:${bucketIndex(at, start)}`, 1)
}

async function readTimeline(
  day: number,
  open: boolean,
  meta?: {startedAt: number; closesAt: number} | null,
): Promise<TimelineView | null> {
  const raw = await redis.hGetAll(ATK.day(day))
  if (!raw || Object.keys(raw).length === 0) return null
  return buildTimeline(day, raw, {
    open,
    fallbackStart: meta?.startedAt,
    fallbackEnd: meta?.closesAt,
  })
}

async function hasAnswered(day: number, userId: string): Promise<boolean> {
  return (await redis.hGet(K.answers(day), userId)) !== undefined
}

// ------------------------------------------------------------------ routes

async function rateLimit(userId: string, now: number): Promise<void> {
  const key = ATK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > ACTIONS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

/** Parses an optional positive integer query parameter, clamped to [1, max]. */
export function parseLimit(raw: string | null, max: number): number {
  if (raw === null || raw.trim() === '') return max
  if (!/^\d{1,4}$/.test(raw.trim())) {
    throw new FeatureError(400, 'empty', 'limit must be a whole number.')
  }
  return Math.max(1, Math.min(max, Number(raw.trim())))
}

registerRoute(
  'api/f/answer-timeline/today',
  'GET',
  async (req): Promise<AnswerTimelineExtras> => {
    const userId = requireUser(req, 'see the answer timeline')
    await rateLimit(userId, Date.now())
    const day = req.postDay
    if (!(day > 0) || !(await hasAnswered(day, userId))) {
      throw new FeatureError(
        404,
        'not_found',
        "Answer today's prompt to see how the answers came in.",
      )
    }
    const meta = await getDayMeta(day)
    const view = await readTimeline(day, day === req.currentDay, meta)
    if (!view) {
      throw new FeatureError(404, 'not_found', 'No timeline for this day yet.')
    }
    return view
  },
)

registerRoute(
  'api/f/answer-timeline/history',
  'GET',
  async (req): Promise<AnswerTimelineHistoryRsp> => {
    const userId = requireUser(req, 'see the answer timeline')
    await rateLimit(userId, Date.now())
    const limit = parseLimit(req.query.get('limit'), TIMELINE_HISTORY_DAYS)
    const days: number[] = []
    for (let d = req.currentDay - 1; d >= 1 && days.length < limit; d--)
      days.push(d)
    const items = await Promise.all(
      days.map(async (day): Promise<TimelineHistoryItem | null> => {
        const meta = await getDayMeta(day)
        const view = await readTimeline(day, false, meta)
        if (!view || view.total === 0) return null
        return {...view, prompt: meta?.prompt ?? ''}
      }),
    )
    return {days: items.filter((x): x is TimelineHistoryItem => x !== null)}
  },
)

// ------------------------------------------------------------------ hooks

onAnswerAccepted(ID, async c => {
  try {
    await recordAnswer(c.postDay, Date.now())
  } catch (err) {
    console.error('answer-timeline: recording answer failed', err)
  }
})

onStateExtras(ID, async c => {
  if (!c.userId || !(c.postDay > 0)) return undefined
  if (!(await hasAnswered(c.postDay, c.userId))) return undefined
  const view = await readTimeline(c.postDay, c.postDay === c.currentDay, c.meta)
  return view && view.total > 0 ? view : undefined
})

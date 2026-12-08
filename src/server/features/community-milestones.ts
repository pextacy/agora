// Feature "community-milestones": subreddit-wide counters (answers given, games finished,
// perfect boards, unique players). Each counter moves by atomic HINCRBY from the core hooks; the
// one increment that lands exactly on a ladder step (100, 500, 1000, 5000 ...) records the
// milestone with the game day (HSETNX, so it is recorded once). The newest milestone of the last
// 24 hours is sent as a header banner in StateRsp.extras (per-user dismissible), and the hub
// panel reads GET overview for every milestone reached and progress to the next targets.
import {redis} from '@devvit/web/server'
import {
  BANNER_WINDOW_MS,
  type CommunityMilestonesDismissRsp,
  type CommunityMilestonesExtras,
  type CommunityMilestonesFinishExtras,
  type CommunityMilestonesOverviewRsp,
  crossedThresholds,
  type MetricView,
  MILESTONE_METRICS,
  type MilestoneMetric,
  type MilestoneView,
  milestoneId,
  nextThreshold,
  parseMilestoneId,
  previousThreshold,
  progressToNext,
} from '../../shared/features/community-milestones.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onAnswerAccepted,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'community-milestones'
/** Overview reads allowed per user per minute. */
export const READS_PER_MINUTE = 30
/** Banner dismissals allowed per user per minute. */
export const DISMISSALS_PER_MINUTE = 10
/** Per-day "already counted this answer" markers live this long (the ask phase is one day). */
const ANSWERED_TTL_SECONDS = 3 * 24 * 60 * 60
/** Dismissals only matter while a banner can show (24h); keep them a little longer. */
const DISMISSED_TTL_SECONDS = 2 * 24 * 60 * 60

/** Every Redis key of this feature. */
export const CMK = {
  /** hash: metric -> count. Subreddit aggregate, no user data, no TTL. */
  counters: 'agora:f:community-milestones:counters',
  /** hash: milestone id ("games:1000") -> JSON {day, at}. No user data, no TTL. */
  reached: 'agora:f:community-milestones:reached',
  /** string counter: player seen marker (1 on first sight). TTL userDataTtlSeconds, refreshed. */
  seen: (userId: string) => `agora:f:community-milestones:seen:${userId}`,
  /** hash: userId -> '1' once that user's answer for `day` was counted. TTL 3 days. */
  answered: (day: number) => `agora:f:community-milestones:answered:${day}`,
  /** hash: userId -> '1' once that user's finished game of `postDay` was counted. TTL userDataTtlSeconds. */
  finished: (postDay: number) =>
    `agora:f:community-milestones:finished:${postDay}`,
  /** hash: milestone id -> epoch ms dismissed. TTL 2 days. */
  dismissed: (userId: string) =>
    `agora:f:community-milestones:dismissed:${userId}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'read' | 'dismiss', userId: string, minute: number) =>
    `agora:f:community-milestones:rl:${kind}:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** Non-negative integer counter value from a Redis field. */
export function parseCount(raw: string | undefined | null): number {
  if (typeof raw !== 'string') return 0
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** One reached-milestone record; null when the id or JSON is not valid. */
export function parseReached(
  id: string,
  raw: string | undefined | null,
): MilestoneView | null {
  const parsed = parseMilestoneId(id)
  if (!parsed || typeof raw !== 'string') return null
  try {
    const v = JSON.parse(raw) as {day?: unknown; at?: unknown}
    if (!v || typeof v !== 'object') return null
    const day = v.day
    const at = v.at
    if (
      typeof day !== 'number' ||
      !Number.isInteger(day) ||
      day < 0 ||
      typeof at !== 'number' ||
      !Number.isFinite(at) ||
      at <= 0
    ) {
      return null
    }
    return {id, metric: parsed.metric, threshold: parsed.threshold, day, at}
  } catch {
    return null
  }
}

/** Valid reached milestones from the hash, newest first (ties: bigger threshold first). */
export function listReached(
  all: Record<string, string> | undefined | null,
): MilestoneView[] {
  const out: MilestoneView[] = []
  for (const [id, raw] of Object.entries(all ?? {})) {
    const m = parseReached(id, raw)
    if (m) out.push(m)
  }
  return out.sort((a, b) => b.at - a.at || b.threshold - a.threshold)
}

/** Newest milestone reached within the banner window that is not dismissed. */
export function pickBanner(
  reached: readonly MilestoneView[],
  dismissed: ReadonlySet<string>,
  now: number,
): MilestoneView | null {
  for (const m of reached) {
    if (m.at > now) continue
    if (now - m.at >= BANNER_WINDOW_MS) continue
    if (dismissed.has(m.id)) continue
    return m
  }
  return null
}

export function metricViews(
  counters: Record<string, string> | undefined | null,
): MetricView[] {
  return MILESTONE_METRICS.map(metric => {
    const value = parseCount(counters?.[metric])
    return {
      metric,
      value,
      next: nextThreshold(value),
      prev: previousThreshold(value),
      progress: progressToNext(value),
    }
  })
}

// ------------------------------------------------------------------ counters

/**
 * Adds 1 to `metric` and records any milestone the increment crossed. Returns the milestones
 * this call recorded (normally none; exactly one caller records each step).
 */
export async function bump(
  metric: MilestoneMetric,
  day: number,
  now: number,
): Promise<MilestoneView[]> {
  const after = await redis.hIncrBy(CMK.counters, metric, 1)
  const out: MilestoneView[] = []
  for (const threshold of crossedThresholds(after - 1, after)) {
    const id = milestoneId(metric, threshold)
    const won = await redis.hSetNX(
      CMK.reached,
      id,
      JSON.stringify({day, at: now}),
    )
    if (won === 1) {
      out.push({id, metric, threshold, day, at: now})
      console.log(`community-milestones: reached ${id} on day ${day}`)
    }
  }
  return out
}

/** Counts `userId` as a player the first time they are seen (refreshes their marker TTL). */
async function notePlayer(
  userId: string,
  day: number,
  now: number,
): Promise<MilestoneView[]> {
  const key = CMK.seen(userId)
  const n = await redis.incrBy(key, 1)
  await redis.expire(key, userDataTtlSeconds)
  return n === 1 ? bump('players', day, now) : []
}

/** Marks `field` in a dedupe hash; true only the first time. */
async function firstTime(
  key: string,
  field: string,
  ttlSeconds: number,
): Promise<boolean> {
  const added = await redis.hSetNX(key, field, '1')
  if (added !== 1) return false
  await redis.expire(key, ttlSeconds)
  return true
}

/** True when the finished game found every visible tile (a perfect board). */
export function isPerfect(view: {
  status: string
  tiles: readonly {found: boolean}[]
}): boolean {
  return (
    view.status === 'won' &&
    view.tiles.length > 0 &&
    view.tiles.every(t => t.found)
  )
}

// ------------------------------------------------------------------ request helpers

async function rateLimited(
  kind: 'read' | 'dismiss',
  userId: string,
  max: number,
  now: number,
): Promise<boolean> {
  const key = CMK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

async function dismissedSet(userId: string | null): Promise<Set<string>> {
  if (!userId) return new Set()
  return new Set(Object.keys(await redis.hGetAll(CMK.dismissed(userId))))
}

// ------------------------------------------------------------------ routes

registerRoute(
  'api/f/community-milestones/overview',
  'GET',
  async (req): Promise<CommunityMilestonesOverviewRsp> => {
    const now = Date.now()
    // Community totals are public: lurkers may read them; logged-in reads are rate-limited.
    if (
      req.userId &&
      (await rateLimited('read', req.userId, READS_PER_MINUTE, now))
    ) {
      throw tooMany()
    }
    const [counters, reachedAll, dismissed] = await Promise.all([
      redis.hGetAll(CMK.counters),
      redis.hGetAll(CMK.reached),
      dismissedSet(req.userId),
    ])
    const reached = listReached(reachedAll)
    return {
      subreddit: req.subreddit,
      metrics: metricViews(counters),
      reached,
      banner: pickBanner(reached, dismissed, now),
    }
  },
)

registerRoute(
  'api/f/community-milestones/dismiss',
  'POST',
  async (req): Promise<CommunityMilestonesDismissRsp> => {
    const userId = requireUser(req, 'hide the banner')
    const id = req.body.id
    const parsed = parseMilestoneId(id)
    if (!parsed || typeof id !== 'string') {
      throw new FeatureError(400, 'empty', 'Unknown milestone.')
    }
    const now = Date.now()
    if (await rateLimited('dismiss', userId, DISMISSALS_PER_MINUTE, now)) {
      throw tooMany()
    }
    const rec = parseReached(id, await redis.hGet(CMK.reached, id))
    if (!rec) {
      throw new FeatureError(
        404,
        'not_found',
        'That milestone is not reached yet.',
      )
    }
    const key = CMK.dismissed(userId)
    await redis.hSet(key, {[id]: String(now)})
    await redis.expire(key, DISMISSED_TTL_SECONDS)
    return {dismissed: id}
  },
)

// ------------------------------------------------------------------ hooks

onAnswerAccepted(ID, async c => {
  try {
    const now = Date.now()
    // One answer per user per day counts, even if it is withdrawn and resubmitted.
    if (
      await firstTime(CMK.answered(c.postDay), c.userId, ANSWERED_TTL_SECONDS)
    ) {
      await bump('answers', c.postDay, now)
    }
    await notePlayer(c.userId, c.postDay, now)
  } catch (err) {
    console.error('community-milestones: answer count failed', err)
  }
})

onFinish(ID, async c => {
  const crossed: MilestoneView[] = []
  try {
    const now = Date.now()
    // Counted once per player and post; values come from the server's own view, never the client.
    if (
      await firstTime(CMK.finished(c.postDay), c.userId, userDataTtlSeconds)
    ) {
      crossed.push(...(await bump('games', c.currentDay, now)))
      if (isPerfect(c.view)) {
        crossed.push(...(await bump('perfect', c.currentDay, now)))
      }
    }
    crossed.push(...(await notePlayer(c.userId, c.currentDay, now)))
  } catch (err) {
    console.error('community-milestones: finish count failed', err)
  }
  if (crossed.length === 0) return undefined
  const out: CommunityMilestonesFinishExtras = {crossed}
  return out
})

onStateExtras(ID, async c => {
  const [reachedAll, dismissed] = await Promise.all([
    redis.hGetAll(CMK.reached),
    dismissedSet(c.userId),
  ])
  const out: CommunityMilestonesExtras = {
    banner: pickBanner(listReached(reachedAll), dismissed, Date.now()),
  }
  return out
})

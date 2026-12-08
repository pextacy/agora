// Feature "streak-milestones": when a finish leaves the player's streak at or past a milestone
// (3/7/14/30/50/100), the milestone is recorded once (HSETNX r:<m>). Only the highest new one is
// offered as a celebration; lower ones reached in the same finish (a player who already had a long
// streak when the feature arrived) are marked seen silently. The client confirms it showed the card
// through POST seen, so each milestone is celebrated once.
import {redis} from '@devvit/web/server'
import {
  isStreakMilestone,
  type MilestoneReached,
  milestonesReached,
  nextMilestone,
  STREAK_MILESTONES,
  type StreakMilestone,
  StreakMilestonesEndpoint,
  type StreakMilestonesExtras,
  type StreakMilestonesSeenRsp,
} from '../../shared/features/streak-milestones.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'

const ID = 'streak-milestones'
export const WRITES_PER_MINUTE = 10

export const SMK = {
  /** hash: r:<m> -> epoch ms reached, s:<m> -> '1' celebrated. TTL userDataTtlSeconds. */
  user: (userId: string) => `agora:f:streak-milestones:u:${userId}`,
  rate: (userId: string, minute: number) =>
    `agora:f:streak-milestones:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** Extras from the stored hash and the current streak. */
export function buildExtras(
  raw: Record<string, string>,
  current: number,
): StreakMilestonesExtras {
  const reached: MilestoneReached[] = []
  let pending: StreakMilestone | null = null
  for (const m of STREAK_MILESTONES) {
    const at = Number.parseInt(raw[`r:${m}`] ?? '', 10)
    if (!(at > 0)) continue
    reached.push({milestone: m, at})
    if (raw[`s:${m}`] !== '1') pending = m
  }
  const cur = Number.isFinite(current) && current > 0 ? Math.floor(current) : 0
  return {current: cur, next: nextMilestone(cur), reached, pending}
}

// ------------------------------------------------------------------ redis

/** Records milestones reached at `streak`; returns those newly recorded (ascending). */
export async function recordStreak(
  userId: string,
  streak: number,
  now: number,
): Promise<StreakMilestone[]> {
  const ms = milestonesReached(streak)
  if (ms.length === 0) return []
  const key = SMK.user(userId)
  const won = await Promise.all(
    ms.map(m => redis.hSetNX(key, `r:${m}`, String(now))),
  )
  const fresh = ms.filter((_, i) => won[i] === 1)
  // Only the highest new milestone gets a card; the rest are skipped quietly.
  const quiet = fresh.slice(0, -1)
  if (quiet.length > 0) {
    await redis.hSet(key, Object.fromEntries(quiet.map(m => [`s:${m}`, '1'])))
  }
  await redis.expire(key, userDataTtlSeconds)
  return fresh
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = SMK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > WRITES_PER_MINUTE
}

// ------------------------------------------------------------------ routes

registerRoute(StreakMilestonesEndpoint.Seen, 'POST', async req => {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', 'Log in first.')
  }
  const m = req.body.milestone
  if (!isStreakMilestone(m)) {
    throw new FeatureError(400, 'empty', 'Unknown milestone.')
  }
  if (await rateLimited(req.userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const key = SMK.user(req.userId)
  if (!(await redis.hGet(key, `r:${m}`))) {
    throw new FeatureError(404, 'not_found', 'You have not reached it yet.')
  }
  await redis.hSet(key, {[`s:${m}`]: '1'})
  const rsp: StreakMilestonesSeenRsp = {ok: true}
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  await recordStreak(c.userId, c.streak.current, Date.now())
  const raw = (await redis.hGetAll(SMK.user(c.userId))) ?? {}
  return buildExtras(raw, c.streak.current)
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const raw = (await redis.hGetAll(SMK.user(c.userId))) ?? {}
  return buildExtras(raw, c.streak.current)
})

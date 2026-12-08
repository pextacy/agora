// Feature "weekday-stats": a player's own results by weekday and time of day. Each fresh finish
// (onFinish; finishGame runs finish hooks once per recorded game) bumps three counters in the
// player's hash for the UTC hour of the week it happened in: games, summed final score, wins.
// The client folds the 168 cells into local weekdays and 4-hour buckets. The hash keeps a rolling
// userDataTtlSeconds TTL; the player can clear it. Only the caller's own record is ever read.
// - GET api/f/weekday-stats/me
// - POST api/f/weekday-stats/reset {confirm: true}
import {redis} from '@devvit/web/server'
import {
  HOURS_PER_WEEK,
  hourOfWeek,
  type WeekdayStatsResetRsp,
  type WeekdayStatsRsp,
} from '../../shared/features/weekday-stats.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, registerRoute} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'weekday-stats'
/** Reads allowed per user per minute. */
export const WEEKDAY_READS_PER_MINUTE = 30
/** Resets allowed per user per minute. */
export const WEEKDAY_RESETS_PER_MINUTE = 3

export const WSK = {
  /** hash: g:<how> games, s:<how> summed score, w:<how> wins; how = UTC hour of week. TTL userDataTtlSeconds. */
  user: (userId: string) => `agora:f:weekday-stats:user:${userId}`,
  /** string counter with TTL: per-minute bucket. */
  rate: (kind: 'read' | 'reset', userId: string, minute: number) =>
    `agora:f:weekday-stats:rl:${kind}:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** Pure: the hash into three dense arrays; junk fields and values are ignored. */
export function parseCells(
  raw: Record<string, string> | null | undefined,
): WeekdayStatsRsp {
  const games = new Array<number>(HOURS_PER_WEEK).fill(0)
  const scores = new Array<number>(HOURS_PER_WEEK).fill(0)
  const wins = new Array<number>(HOURS_PER_WEEK).fill(0)
  const target = {g: games, s: scores, w: wins} as const
  for (const [field, value] of Object.entries(raw ?? {})) {
    const m = /^([gsw]):(\d{1,3})$/.exec(field)
    if (!m) continue
    const how = Number(m[2])
    if (how >= HOURS_PER_WEEK) continue
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) continue
    target[m[1] as 'g' | 's' | 'w'][how] = Math.floor(n)
  }
  for (let i = 0; i < HOURS_PER_WEEK; i++) {
    wins[i] = Math.min(wins[i] ?? 0, games[i] ?? 0)
  }
  return {games, scores, wins}
}

// ------------------------------------------------------------------ redis helpers

export async function recordGame(
  userId: string,
  at: number,
  score: number,
  won: boolean,
): Promise<void> {
  const key = WSK.user(userId)
  const how = hourOfWeek(at)
  const s = Number.isFinite(score) ? Math.max(0, Math.round(score)) : 0
  const ops: Promise<unknown>[] = [redis.hIncrBy(key, `g:${how}`, 1)]
  if (s > 0) ops.push(redis.hIncrBy(key, `s:${how}`, s))
  if (won) ops.push(redis.hIncrBy(key, `w:${how}`, 1))
  await Promise.all(ops)
  await redis.expire(key, userDataTtlSeconds)
}

async function rateLimited(
  kind: 'read' | 'reset',
  userId: string,
  limit: number,
): Promise<boolean> {
  const key = WSK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > limit
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

// ------------------------------------------------------------------ routes

registerRoute(
  'api/f/weekday-stats/me',
  'GET',
  async (req): Promise<WeekdayStatsRsp> => {
    const userId = requireUser(req, 'see when you play best')
    if (await rateLimited('read', userId, WEEKDAY_READS_PER_MINUTE)) {
      throw tooMany()
    }
    return parseCells(await redis.hGetAll(WSK.user(userId)))
  },
)

registerRoute(
  'api/f/weekday-stats/reset',
  'POST',
  async (req): Promise<WeekdayStatsResetRsp> => {
    const userId = requireUser(req, 'see when you play best')
    if (req.body.confirm !== true) {
      throw new FeatureError(400, 'not_found', 'Confirm to clear your stats.')
    }
    if (await rateLimited('reset', userId, WEEKDAY_RESETS_PER_MINUTE)) {
      throw tooMany()
    }
    await redis.del(WSK.user(userId))
    return {ok: true}
  },
)

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  await recordGame(c.userId, Date.now(), c.score, c.view.status === 'won')
  return undefined
})

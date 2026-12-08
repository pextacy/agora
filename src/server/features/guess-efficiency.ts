// Feature "guess-efficiency": each finished game stores its hit and miss counts, answers found and
// strikes per post day; GET api/f/guess-efficiency/trend turns the last 30 game days into
// per-game points plus window averages and a direction. Totals stay with the stats feature.
import {redis} from '@devvit/web/server'
import {
  direction,
  type EfficiencyPoint,
  GUESS_EFFICIENCY_ID,
  type GuessEfficiencyRsp,
  mean,
  pointOf,
  TREND_DAYS,
} from '../../shared/features/guess-efficiency.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, registerRoute} from '../hooks.ts'

const ID = GUESS_EFFICIENCY_ID
const READS_PER_MINUTE = 20
/** Records older than this are pruned on write. */
const KEEP_DAYS = TREND_DAYS + 10
/** Pruning only runs past this many fields, so most writes stay cheap. */
const PRUNE_AT = KEEP_DAYS + 15

export const GEK = {
  /** hash: '<postDay>' -> 'hits:misses:found:strikes:strikesMax'. TTL userDataTtlSeconds. */
  games: (userId: string) => `agora:f:${ID}:g:${userId}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

function toInt(v: string | undefined): number {
  const n = Number.parseInt(v ?? '', 10)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

/** Pure: compact stored form of one game. */
export function encodeGame(g: {
  hits: number
  misses: number
  found: number
  strikes: number
  strikesMax: number
}): string {
  return [g.hits, g.misses, g.found, g.strikes, g.strikesMax]
    .map(n => Math.max(0, Math.floor(n)))
    .join(':')
}

/** Pure: a point from a stored field, or null when malformed. */
export function decodeGame(
  day: number,
  raw: string | undefined,
): EfficiencyPoint | null {
  if (!raw) return null
  const parts = raw.split(':')
  if (parts.length !== 5 || parts.some(p => !/^\d{1,4}$/.test(p))) return null
  const [hits, misses, found, strikes, strikesMax] = parts.map(p => toInt(p))
  return pointOf(
    day,
    hits ?? 0,
    misses ?? 0,
    found ?? 0,
    strikes ?? 0,
    strikesMax ?? 0,
  )
}

/** Pure: trend response from the stored hash for `currentDay`. */
export function buildTrend(
  raw: Record<string, string>,
  currentDay: number,
): Extract<GuessEfficiencyRsp, {signedIn: true}> {
  const day = Math.max(1, currentDay)
  const firstDay = Math.max(1, day - TREND_DAYS + 1)
  const points: EfficiencyPoint[] = []
  for (let d = firstDay; d <= day; d++) {
    const p = decodeGame(d, raw[String(d)])
    if (p) points.push(p)
  }
  const hit = points.map(p => p.hitRate)
  const gpf = points.map(p => p.guessesPerFind)
  const str = points.map(p => p.strikes)
  return {
    signedIn: true,
    currentDay: day,
    firstDay,
    points,
    hitRate: {avg: mean(hit), direction: direction(hit, true, 5)},
    guessesPerFind: {avg: mean(gpf), direction: direction(gpf, false, 0.2)},
    strikes: {avg: mean(str), direction: direction(str, false, 0.3)},
  }
}

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

registerRoute(
  'api/f/guess-efficiency/trend',
  'GET',
  async (req): Promise<GuessEfficiencyRsp> => {
    if (!req.userId) return {signedIn: false}
    const rl = GEK.rate(req.userId, Math.floor(Date.now() / 60_000))
    const n = await redis.incrBy(rl, 1)
    if (n === 1) await redis.expire(rl, 120)
    if (n > READS_PER_MINUTE) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const raw = (await redis.hGetAll(GEK.games(req.userId))) ?? {}
    return buildTrend(raw, req.currentDay)
  },
)

onFinish(ID, async c => {
  const key = GEK.games(c.userId)
  const hits = c.view.history.filter(x => x === 'hit').length
  const misses = c.view.history.filter(x => x === 'miss').length
  // First finish of a post wins (the hook only runs once per post anyway).
  await redis.hSetNX(
    key,
    String(c.postDay),
    encodeGame({
      hits,
      misses,
      found: c.view.tiles.filter(t => t.found).length,
      strikes: c.view.strikes,
      strikesMax: c.view.strikesMax,
    }),
  )
  await touch(key)
  if ((await redis.hLen(key)) > PRUNE_AT) {
    const cut = c.currentDay - KEEP_DAYS
    // Fields that are not a valid day are junk and go too.
    const old = Object.keys((await redis.hGetAll(key)) ?? {}).filter(f => {
      const d = Number.parseInt(f, 10)
      return !(d >= 1) || d < cut
    })
    if (old.length > 0) await redis.hDel(key, old)
  }
  return undefined
})

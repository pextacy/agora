// Feature "stats": lifetime player statistics recorded on every finished game (onFinish)
// and served by GET api/f/stats/me. All user data is keyed per user with a rolling TTL.
import {redis} from '@devvit/web/server'
import {
  STATS_BUCKETS,
  STATS_RECENT,
  StatsEndpoint,
  type StatsFinishExtras,
  type StatsGame,
  type StatsMeRsp,
  type StatsSummary,
  statsBucketOf,
} from '../../shared/features/stats.ts'
import {toInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {type FinishCtx, onFinish, registerRoute} from '../hooks.ts'
import {getStreak} from '../scores.ts'

const ID = 'stats'
/** Most games remembered individually (older ones still count in the totals). */
const MAX_GAMES = 400

const SK = {
  /** hash: counters played, won, perfect, scoreSum, best, bestDay, tilesFound, tilesTotal, hits, misses, seeded, since, b0..b9. */
  summary: (userId: string) => `agora:f:stats:u:${userId}`,
  /** hash: postDay -> JSON StatsGame (also the once-per-post guard). */
  games: (userId: string) => `agora:f:stats:games:${userId}`,
  /** zset: postDay -> finish time (ms), for the most recent games. */
  recent: (userId: string) => `agora:f:stats:recent:${userId}`,
}

async function touch(userId: string): Promise<void> {
  await Promise.all(
    [SK.summary(userId), SK.games(userId), SK.recent(userId)].map(k =>
      redis.expire(k, userDataTtlSeconds).catch(err => {
        console.error(`stats: expire ${k} failed`, err)
      }),
    ),
  )
}

function gameOf(c: FinishCtx): StatsGame {
  const hits = c.view.history.filter(x => x === 'hit').length
  const misses = c.view.history.filter(x => x === 'miss').length
  const won = c.view.status === 'won'
  return {
    day: c.postDay,
    score: Math.max(0, Math.round(c.score)),
    won,
    perfect: won && c.view.strikes === 0,
    found: c.view.tiles.filter(t => t.found).length,
    tiles: c.view.tiles.length,
    hits,
    misses,
    seeded: c.view.seeded,
    at: Date.now(),
  }
}

function parseGame(raw: string | undefined): StatsGame | null {
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as Partial<StatsGame>
    if (typeof g.day !== 'number' || typeof g.score !== 'number') return null
    return {
      day: g.day,
      score: g.score,
      won: g.won === true,
      perfect: g.perfect === true,
      found: typeof g.found === 'number' ? g.found : 0,
      tiles: typeof g.tiles === 'number' ? g.tiles : 0,
      hits: typeof g.hits === 'number' ? g.hits : 0,
      misses: typeof g.misses === 'number' ? g.misses : 0,
      seeded: g.seeded === true,
      at: typeof g.at === 'number' ? g.at : 0,
    }
  } catch {
    return null
  }
}

/** Records one finished game. Returns null if this post was already counted. */
export async function recordGame(
  c: FinishCtx,
): Promise<StatsFinishExtras | null> {
  const userId = c.userId
  const g = gameOf(c)
  const added = await redis.hSetNX(
    SK.games(userId),
    String(c.postDay),
    JSON.stringify(g),
  )
  if (!added) return null

  const key = SK.summary(userId)
  const prev = await redis.hGetAll(key)
  const prevPlayed = toInt(prev.played)
  const prevBest = prev.best === undefined ? null : toInt(prev.best)

  const incr: [string, number][] = [
    ['played', 1],
    ['won', g.won ? 1 : 0],
    ['perfect', g.perfect ? 1 : 0],
    ['scoreSum', g.score],
    ['tilesFound', g.found],
    ['tilesTotal', g.tiles],
    ['hits', g.hits],
    ['misses', g.misses],
    ['seeded', g.seeded ? 1 : 0],
    [`b${statsBucketOf(g.score)}`, 1],
  ]
  let played = prevPlayed + 1
  for (const [field, by] of incr) {
    if (by === 0) continue
    const v = await redis.hIncrBy(key, field, by)
    if (field === 'played') played = v
  }
  await redis.hSetNX(key, 'since', String(c.postDay))
  const isBest = prevBest === null || g.score > prevBest
  if (isBest) {
    await redis.hSet(key, {best: String(g.score), bestDay: String(c.postDay)})
  }
  if (prev.since !== undefined && c.postDay < toInt(prev.since)) {
    // An older post finished later: stats now cover games since that day.
    await redis.hSet(key, {since: String(c.postDay)})
  }

  const recentKey = SK.recent(userId)
  await redis.zAdd(recentKey, {member: String(c.postDay), score: g.at})
  const count = await redis.zCard(recentKey)
  if (count > MAX_GAMES) {
    const drop = await redis.zRange(recentKey, 0, count - MAX_GAMES - 1, {
      by: 'rank',
    })
    await redis.zRemRangeByRank(recentKey, 0, count - MAX_GAMES - 1)
    if (drop.length > 0)
      await redis.hDel(
        SK.games(userId),
        drop.map(d => d.member),
      )
  }
  await touch(userId)

  return {
    newBest: isBest && prevPlayed > 0 && prevBest !== null,
    played,
    score: g.score,
  }
}

function pct(n: number, d: number): number | null {
  return d > 0 ? Math.round((n / d) * 100) : null
}

export async function readSummary(
  userId: string,
  currentDay: number,
): Promise<StatsSummary> {
  const [h, streak, recentIds] = await Promise.all([
    redis.hGetAll(SK.summary(userId)),
    getStreak(userId, currentDay),
    redis.zRange(SK.recent(userId), 0, STATS_RECENT - 1, {
      by: 'rank',
      reverse: true,
    }),
  ])
  const gamesKey = SK.games(userId)
  const recent = (
    await Promise.all(recentIds.map(r => redis.hGet(gamesKey, r.member)))
  )
    .map(parseGame)
    .filter((g): g is StatsGame => g !== null)
    .reverse()

  const played = toInt(h.played)
  const won = toInt(h.won)
  const hits = toInt(h.hits)
  const misses = toInt(h.misses)
  const distribution: number[] = []
  for (let i = 0; i < STATS_BUCKETS; i++) distribution.push(toInt(h[`b${i}`]))
  return {
    since: h.since === undefined ? null : toInt(h.since),
    played,
    won,
    winPct: pct(won, played),
    currentStreak: streak.current,
    bestStreak: Math.max(streak.best, streak.current),
    avgScore:
      played > 0 ? Math.round((toInt(h.scoreSum) / played) * 10) / 10 : null,
    bestScore: played > 0 && h.best !== undefined ? toInt(h.best) : null,
    bestScoreDay:
      played > 0 && h.bestDay !== undefined ? toInt(h.bestDay) : null,
    perfect: toInt(h.perfect),
    tilesFound: toInt(h.tilesFound),
    tilesTotal: toInt(h.tilesTotal),
    hits,
    misses,
    accuracy: pct(hits, hits + misses),
    seededPlayed: toInt(h.seeded),
    distribution,
    recent,
  }
}

onFinish(ID, async c => {
  const out = await recordGame(c)
  return out ?? undefined
})

registerRoute(StatsEndpoint.Me, 'GET', async (req): Promise<StatsMeRsp> => {
  if (!req.userId) return {signedIn: false}
  const summary = await readSummary(req.userId, req.currentDay)
  return {signedIn: true, currentDay: req.currentDay, ...summary}
})

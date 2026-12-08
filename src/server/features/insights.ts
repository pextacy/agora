// Feature "insights": after a game ends, compares the player's final score with everyone
// who finished the same post ("You beat 64% of today's players · average 41 · median 38")
// and describes the board (consensus meter, total answers, hardest / easiest tile).
//
// Reads on the post leaderboard zset are bounded: zCard, zScore, two 1-member zRange-by-score
// probes + zRank (strictly-below / strictly-above counts), one 2-member zRange for the median.
// The average comes from counters this feature keeps on finish (n, sum) when they cover every
// leaderboard entry; otherwise it is recomputed exactly (boards up to 1000) and cached for 60 s.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  INSIGHTS_MIN_FINISHERS,
  type InsightsBoard,
  type InsightsComparison,
  InsightsEndpoint,
  type InsightsPayload,
  type InsightsTileRate,
  insightsConsensusOf,
} from '../../shared/features/insights.ts'
import {toInt} from '../../shared/util.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getGuess, toGuessView, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  type FinishCtx,
  type Json,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = 'insights'
/** Leaderboards up to this size may be read whole to compute an exact average. */
const MAX_FULL_READ = 1000
/** Summary refreshes allowed per user per minute. */
const SUMMARY_PER_MINUTE = 20

const IK = {
  /** hash: n (finishes counted), sum (sum of final scores), f:<tileKey> (finishers who found that tile). */
  agg: (postDay: number) => `agora:f:insights:post:${postDay}:agg`,
  /** hash: userId -> '1' once that player's finish was counted (idempotency). */
  seen: (postDay: number) => `agora:f:insights:post:${postDay}:seen`,
  /** string counter with TTL: summary rate limit bucket. */
  rl: (userId: string, minute: number) =>
    `agora:f:insights:rl:${userId}:${minute}`,
}

function pct(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

async function expire(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`insights: expire ${key} failed`, err)
  }
}

const isOver = (v: GuessView | null): v is GuessView =>
  v !== null && v.status !== 'playing'

// ------------------------------------------------------------------ recording

/** Counts one finished game (once per player per post): score sum and tiles found. */
async function recordFinish(c: FinishCtx): Promise<void> {
  const first = await redis.hSetNX(IK.seen(c.postDay), c.userId, '1')
  await expire(IK.seen(c.postDay))
  if (!first) return
  const key = IK.agg(c.postDay)
  const tiles = visibleTiles(c.board)
  const foundKeys: string[] = []
  c.view.tiles.forEach((t, i) => {
    const k = tiles[i]?.key
    if (t.found && k) foundKeys.push(k)
  })
  await redis.hIncrBy(key, 'n', 1)
  const score = Math.max(0, Math.round(c.score))
  if (score > 0) await redis.hIncrBy(key, 'sum', score)
  for (const k of foundKeys) await redis.hIncrBy(key, `f:${k}`, 1)
  await expire(key)
}

// ------------------------------------------------------------------ comparison

/** 0-based ascending index of the first member with score >= min (exclusive with '(' prefix), or null. */
async function firstIndexFrom(
  lbKey: string,
  min: string,
): Promise<number | null> {
  const hit = await redis.zRange(lbKey, min, '+inf', {
    by: 'score',
    limit: {offset: 0, count: 1},
  })
  const member = hit[0]?.member
  if (member === undefined) return null
  return (await redis.zRank(lbKey, member)) ?? null
}

async function medianOf(
  lbKey: string,
  players: number,
): Promise<number | null> {
  if (players <= 0) return null
  const lo = Math.floor((players - 1) / 2)
  const hi = Math.floor(players / 2)
  const mid = await redis.zRange(lbKey, lo, hi, {by: 'rank'})
  const a = mid[0]?.score
  const b = mid[mid.length - 1]?.score
  if (a === undefined || b === undefined) return null
  return lo === hi ? a : round1((a + b) / 2)
}

/** A cached exact average is reused for this long even if a few players finished since. */
const AVG_CACHE_MS = 60_000

async function averageOf(
  postDay: number,
  lbKey: string,
  players: number,
): Promise<number | null> {
  if (players <= 0) return null
  const aggKey = IK.agg(postDay)
  const agg = await redis.hGetAll(aggKey)
  const n = toInt(agg.n)
  if (n === players) return round1(toInt(agg.sum) / n)
  // Counters miss some finishes (finished before this feature, a failed increment, or a
  // finish between the core zAdd and our hIncrBy). Reuse a recent exact computation so a
  // busy post is not re-read on every state request.
  const cachedN = toInt(agg.avgN)
  const cachedAt = toInt(agg.avgAt)
  const now = Date.now()
  if (
    cachedN > 0 &&
    (cachedN === players || now - cachedAt < AVG_CACHE_MS) &&
    agg.avgSum !== undefined
  )
    return round1(toInt(agg.avgSum) / cachedN)
  // Read the board exactly if small; otherwise no average rather than a wrong one.
  if (players > MAX_FULL_READ) return null
  const all = await redis.zRange(lbKey, 0, players - 1, {by: 'rank'})
  if (all.length === 0) return null
  const sum = all.reduce((s, e) => s + Math.max(0, Math.round(e.score)), 0)
  try {
    await redis.hSet(aggKey, {
      avgN: String(all.length),
      avgSum: String(sum),
      avgAt: String(now),
    })
    await expire(aggKey)
  } catch (err) {
    console.error('insights: caching average failed', err)
  }
  return round1(sum / all.length)
}

async function comparisonFor(
  postDay: number,
  userId: string,
): Promise<InsightsComparison | null> {
  const lbKey = K.leaderboard(postDay)
  const [players, score] = await Promise.all([
    redis.zCard(lbKey),
    redis.zScore(lbKey, userId),
  ])
  if (score === undefined || players <= 0) return null
  const [belowIdx, aboveIdx, median, average] = await Promise.all([
    firstIndexFrom(lbKey, String(score)),
    firstIndexFrom(lbKey, `(${score}`),
    medianOf(lbKey, players),
    averageOf(postDay, lbKey, players),
  ])
  // belowIdx: members before the first one with score >= mine are strictly lower.
  const below = Math.max(0, belowIdx ?? 0)
  const above = aboveIdx === null ? 0 : Math.max(0, players - aboveIdx)
  const tied = Math.max(0, players - below - above - 1)
  return {
    players,
    score,
    rank: above + 1,
    below,
    above,
    tied,
    beatPct: players > 1 ? pct(below, players - 1) : null,
    average,
    median,
  }
}

// ------------------------------------------------------------------ board insights

async function boardInsights(
  postDay: number,
  board: StoredBoard,
): Promise<InsightsBoard> {
  const tiles = visibleTiles(board)
  const topShare = tiles[0]?.share ?? 0
  const secondShare = tiles[1]?.share ?? 0
  const top3Share = tiles.slice(0, 3).reduce((s, t) => s + t.share, 0)
  const agg = await redis.hGetAll(IK.agg(postDay))
  const finishers = toInt(agg.n)

  let hardest: InsightsTileRate | null = null
  let easiest: InsightsTileRate | null = null
  if (finishers >= INSIGHTS_MIN_FINISHERS && tiles.length > 1) {
    const rates: InsightsTileRate[] = tiles.map((t, i) => {
      const found = Math.min(finishers, toInt(agg[`f:${t.key}`]))
      return {
        rank: i + 1,
        label: t.label,
        share: t.share,
        found,
        foundPct: pct(found, finishers),
      }
    })
    // Hardest: lowest found count; ties go to the lower-ranked (rarer) tile.
    // Easiest: highest found count; ties go to the higher-ranked tile.
    let lo = rates[0]
    let hi = rates[0]
    for (const r of rates) {
      if (
        lo &&
        (r.found < lo.found || (r.found === lo.found && r.rank > lo.rank))
      )
        lo = r
      if (hi && r.found > hi.found) hi = r
    }
    if (lo && hi && lo.found !== hi.found) {
      hardest = lo
      easiest = hi
    }
  }

  return {
    seeded: board.seeded,
    totalAnswers: board.total,
    tiles: tiles.length,
    topLabel: tiles[0]?.label ?? null,
    topShare,
    secondShare,
    top3Share,
    consensus: insightsConsensusOf(topShare, secondShare, top3Share),
    finishers,
    hardest,
    easiest,
  }
}

async function payloadFor(args: {
  postDay: number
  userId: string | null
  board: StoredBoard | null
  view: GuessView | null
}): Promise<InsightsPayload | null> {
  const {postDay, userId, board, view} = args
  // Only after the game ends: board insights reveal labels (hardest tile).
  if (!board || !userId || !isOver(view)) return null
  const [comparison, boardInfo] = await Promise.all([
    comparisonFor(postDay, userId),
    boardInsights(postDay, board),
  ])
  return {postDay, comparison, board: boardInfo, at: Date.now()}
}

const asJson = (p: InsightsPayload | null): Json | undefined =>
  p === null ? undefined : (p as unknown as Json)

// ------------------------------------------------------------------ registration

onFinish(ID, async c => {
  try {
    await recordFinish(c)
  } catch (err) {
    console.error('insights: recording finish failed', err)
  }
  return asJson(
    await payloadFor({
      postDay: c.postDay,
      userId: c.userId,
      board: c.board,
      view: c.view,
    }),
  )
})

onStateExtras(ID, async c =>
  asJson(
    await payloadFor({
      postDay: c.postDay,
      userId: c.userId,
      board: c.board,
      view: c.guess,
    }),
  ),
)

async function rateLimited(userId: string): Promise<boolean> {
  const key = IK.rl(userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > SUMMARY_PER_MINUTE
}

/** Fresh numbers for the results card (other players keep finishing). */
registerRoute(InsightsEndpoint.Summary, 'GET', async req => {
  const empty: InsightsPayload = {
    postDay: req.postDay,
    comparison: null,
    board: null,
    at: Date.now(),
  }
  if (!req.userId) return empty
  if (await rateLimited(req.userId)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many refreshes. Try again in a minute.',
    )
  }
  const board = await getBoard(req.postDay - 1)
  if (!board) return empty
  const view = toGuessView(board, await getGuess(req.postDay, req.userId))
  return (
    (await payloadFor({
      postDay: req.postDay,
      userId: req.userId,
      board,
      view,
    })) ?? empty
  )
})

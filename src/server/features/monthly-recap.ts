// Feature "monthly-recap": every finished game is folded into a per-player hash for the UTC month
// of the finish (once per post, HSETNX guard): totals plus per-date score / tiles / streak and
// per-theme game counts, all by atomic HINCRBY. GET recap builds "Your month in the Agora" for the
// previous month (and this month so far). A month's hash expires userDataTtlSeconds after the
// player's last finish in it (the 30-day user-data rule), so last month's recap is readable
// for 30 days after the player's last game of that month.
import {redis} from '@devvit/web/server'
import {masteryCategoryRef} from '../../shared/features/category-mastery.ts'
import {
  dateKey,
  type MonthlyRecap,
  MonthlyRecapEndpoint,
  type MonthlyRecapExtras,
  type MonthlyRecapRsp,
  monthKey,
  monthLabel,
  previousMonthKey,
} from '../../shared/features/monthly-recap.ts'
import {isPerfectGame} from '../../shared/features/perfect-gallery.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {categoryForBoard} from './category-mastery.ts'

const ID = 'monthly-recap'
export const READS_PER_MINUTE = 30

export const MRK = {
  /**
   * hash per user and month: g:<postDay> guard; games, tiles, score, perfect totals;
   * ds:/dt:/sk:<date> score, tiles, streak per UTC date; t:<theme> games. TTL userDataTtlSeconds.
   */
  month: (userId: string, month: string) =>
    `agora:f:monthly-recap:u:${userId}:m:${month}`,
  rate: (userId: string, minute: number) =>
    `agora:f:monthly-recap:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** The recap of one month's hash; null when no game was recorded. */
export function buildRecap(
  month: string,
  raw: Record<string, string>,
): MonthlyRecap | null {
  const games = toPosInt(raw.games)
  if (games === 0) return null
  const days = new Map<string, {score: number; tiles: number}>()
  const themes = new Map<string, number>()
  let bestStreak = 0
  for (const [f, v] of Object.entries(raw)) {
    const m = /^(ds|dt|sk):(\d{4}-\d{2}-\d{2})$/.exec(f)
    if (m) {
      const date = m[2] as string
      if (m[1] === 'sk') {
        bestStreak = Math.max(bestStreak, toPosInt(v))
        continue
      }
      const d = days.get(date) ?? {score: 0, tiles: 0}
      if (m[1] === 'ds') d.score = toPosInt(v)
      else d.tiles = toPosInt(v)
      days.set(date, d)
      continue
    }
    if (f.startsWith('t:')) {
      const n = toPosInt(v)
      if (n > 0) themes.set(f.slice(2), n)
    }
  }
  let bestDay: MonthlyRecap['bestDay'] = null
  for (const [date, d] of [...days].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (
      !bestDay ||
      d.score > bestDay.score ||
      (d.score === bestDay.score && d.tiles > bestDay.tiles)
    ) {
      bestDay = {date, score: d.score, tiles: d.tiles}
    }
  }
  let favouriteTheme: MonthlyRecap['favouriteTheme'] = null
  for (const [id, n] of [...themes].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (!favouriteTheme || n > favouriteTheme.games) {
      favouriteTheme = {...masteryCategoryRef(id), games: n}
    }
  }
  return {
    month,
    label: monthLabel(month),
    daysPlayed: days.size,
    games,
    tilesFound: toPosInt(raw.tiles),
    totalScore: toPosInt(raw.score),
    perfect: toPosInt(raw.perfect),
    bestDay,
    favouriteTheme,
    bestStreak,
  }
}

// ------------------------------------------------------------------ redis

export type FinishFacts = {
  postDay: number
  tiles: number
  score: number
  perfect: boolean
  streak: number
  theme: string | null
  at: number
}

/** Folds one finish into its month; false when the post was already counted. */
export async function recordGame(
  userId: string,
  f: FinishFacts,
): Promise<boolean> {
  const key = MRK.month(userId, monthKey(f.at))
  if ((await redis.hSetNX(key, `g:${f.postDay}`, '1')) !== 1) return false
  const date = dateKey(f.at)
  const score = Number.isFinite(f.score) ? Math.max(0, Math.round(f.score)) : 0
  const tiles = Math.max(0, Math.floor(f.tiles))
  await Promise.all([
    redis.hIncrBy(key, 'games', 1),
    redis.hIncrBy(key, 'tiles', tiles),
    redis.hIncrBy(key, 'score', score),
    redis.hIncrBy(key, `ds:${date}`, score),
    redis.hIncrBy(key, `dt:${date}`, tiles),
    f.perfect ? redis.hIncrBy(key, 'perfect', 1) : null,
    f.theme ? redis.hIncrBy(key, `t:${f.theme}`, 1) : null,
  ])
  // The streak only grows within a date, so the latest finish holds the day's best.
  if (f.streak > 0) await redis.hSet(key, {[`sk:${date}`]: String(f.streak)})
  await redis.expire(key, userDataTtlSeconds)
  return true
}

async function readRecap(
  userId: string,
  month: string,
): Promise<MonthlyRecap | null> {
  return buildRecap(
    month,
    (await redis.hGetAll(MRK.month(userId, month))) ?? {},
  )
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = MRK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

// ------------------------------------------------------------------ routes

registerRoute(MonthlyRecapEndpoint.Recap, 'GET', async req => {
  if (!req.userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to see your month in the Agora.',
    )
  }
  const now = Date.now()
  if (await rateLimited(req.userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const [previous, current] = await Promise.all([
    readRecap(req.userId, previousMonthKey(now)),
    readRecap(req.userId, monthKey(now)),
  ])
  const rsp: MonthlyRecapRsp = {previous, current}
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  let theme: string | null = null
  try {
    theme = await categoryForBoard(c.board)
  } catch (err) {
    console.error('monthly-recap: theme lookup failed', err)
  }
  await recordGame(c.userId, {
    postDay: c.postDay,
    tiles: c.view.tiles.filter(t => t.found).length,
    score: c.score,
    perfect: isPerfectGame(c.view),
    streak: c.streak.current,
    theme,
    at: Date.now(),
  })
  return undefined
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const month = previousMonthKey(Date.now())
  const games = await redis.hGet(MRK.month(c.userId, month), 'games')
  const out: MonthlyRecapExtras = {month, available: toPosInt(games) > 0}
  return out
})

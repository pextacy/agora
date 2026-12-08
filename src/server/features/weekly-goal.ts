// Feature "weekly-goal": the player picks how many game days a week they want to play. On-time
// finishes (today's post) are recorded per game day; the goal, the week's progress and the run of
// met weeks come back in StateRsp extras, the finish payload and GET api/f/weekly-goal/me.
// Changing the goal is a rate-limited POST validated on the server.
import {redis} from '@devvit/web/server'
import {
  isGoal,
  reachable,
  WEEK_DAYS,
  WEEKLY_GOAL_ID,
  type WeeklyGoalFinish,
  type WeeklyGoalRsp,
  type WeeklyGoalView,
  weekOf,
  weekRange,
} from '../../shared/features/weekly-goal.ts'
import {toInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = WEEKLY_GOAL_ID
const READS_PER_MINUTE = 30
const WRITES_PER_MINUTE = 10
/** Played-day fields older than this many days are pruned (the run of weeks is kept separately). */
const KEEP_DAYS = WEEK_DAYS * 3
/** Met-week fields kept (about a year). */
const KEEP_WEEKS = 60

export const WGK = {
  /** hash: target, setAt. TTL userDataTtlSeconds. */
  user: (userId: string) => `agora:f:${ID}:u:${userId}`,
  /** hash: 'd:<day>' -> '1' for on-time finishes, 'w:<week>' -> target when that week's goal was met. TTL userDataTtlSeconds. */
  log: (userId: string) => `agora:f:${ID}:log:${userId}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'r' | 'w', userId: string, minute: number) =>
    `agora:f:${ID}:rl:${kind}:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** Pure: days played in `week` from the log fields. */
export function playedIn(log: Record<string, string>, week: number): number[] {
  const {first, last} = weekRange(week)
  const out: number[] = []
  for (let d = first; d <= last; d++) if (log[`d:${d}`] === '1') out.push(d)
  return out
}

/** Pure: met weeks from the log fields, ascending. */
export function metWeeks(log: Record<string, string>): number[] {
  return Object.keys(log)
    .filter(k => k.startsWith('w:'))
    .map(k => toInt(k.slice(2)))
    .filter(w => w >= 0)
    .sort((a, b) => a - b)
}

/**
 * Pure: consecutive met weeks ending at the current week if met, else at the previous one
 * (a week in progress does not break the run).
 */
export function weekRunOf(met: readonly number[], currentWeek: number): number {
  const set = new Set(met)
  let w = set.has(currentWeek) ? currentWeek : currentWeek - 1
  let run = 0
  while (w >= 0 && set.has(w)) {
    run++
    w--
  }
  return run
}

/** Pure: the full view for `currentDay` from the stored hashes. */
export function buildView(
  user: Record<string, string>,
  log: Record<string, string>,
  currentDay: number,
): WeeklyGoalView {
  const day = Math.max(1, currentDay)
  const week = weekOf(day)
  const {first, last} = weekRange(week)
  const played = playedIn(log, week)
  const playedToday = log[`d:${day}`] === '1'
  const daysLeft = last - day + (playedToday ? 0 : 1)
  const t = toInt(user.target)
  const target = isGoal(t) ? t : null
  const met = target !== null && played.length >= target
  const all = metWeeks(log)
  return {
    loggedIn: true,
    target,
    currentDay: day,
    playedToday,
    week: {week, firstDay: first, lastDay: last, played, daysLeft},
    met,
    outOfReach:
      target !== null && !met && !reachable(target, played.length, daysLeft),
    weekRun: weekRunOf(all, week),
    weeksMet: all.length,
  }
}

/** Pure: log fields to delete (old played days, very old met weeks). */
export function staleFields(
  log: Record<string, string>,
  currentDay: number,
): string[] {
  const dayCut = currentDay - KEEP_DAYS
  const weekCut = weekOf(currentDay) - KEEP_WEEKS
  return Object.keys(log).filter(k =>
    k.startsWith('d:')
      ? toInt(k.slice(2)) < dayCut
      : k.startsWith('w:')
        ? toInt(k.slice(2)) < weekCut
        : false,
  )
}

export function loggedOutView(currentDay: number): WeeklyGoalView {
  const day = Math.max(1, currentDay)
  const week = weekOf(day)
  const {first, last} = weekRange(week)
  return {
    loggedIn: false,
    target: null,
    currentDay: day,
    playedToday: false,
    week: {week, firstDay: first, lastDay: last, played: [], daysLeft: 0},
    met: false,
    outOfReach: false,
    weekRun: 0,
    weeksMet: 0,
  }
}

// ------------------------------------------------------------------ redis helpers

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

async function readAll(
  userId: string,
): Promise<[Record<string, string>, Record<string, string>]> {
  const [user, log] = await Promise.all([
    redis.hGetAll(WGK.user(userId)),
    redis.hGetAll(WGK.log(userId)),
  ])
  return [user ?? {}, log ?? {}]
}

async function limit(
  kind: 'r' | 'w',
  userId: string,
  now: number,
): Promise<void> {
  const key = WGK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > (kind === 'w' ? WRITES_PER_MINUTE : READS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

// ------------------------------------------------------------------ routes

registerRoute(
  'api/f/weekly-goal/me',
  'GET',
  async (req): Promise<WeeklyGoalRsp> => {
    if (!req.userId) return loggedOutView(req.currentDay)
    await limit('r', req.userId, Date.now())
    const [user, log] = await readAll(req.userId)
    return buildView(user, log, req.currentDay)
  },
)

registerRoute(
  'api/f/weekly-goal/set',
  'POST',
  async (req): Promise<WeeklyGoalRsp> => {
    const userId = requireUser(req, 'set a weekly goal')
    const now = Date.now()
    await limit('w', userId, now)
    const raw = req.body.target
    const key = WGK.user(userId)
    if (raw === null || raw === 0) {
      await redis.hDel(key, ['target'])
    } else if (isGoal(raw)) {
      await redis.hSet(key, {target: String(raw), setAt: String(now)})
      await touch(key)
    } else {
      throw new FeatureError(
        400,
        'blocked',
        'Pick a goal from 1 to 7 days a week.',
      )
    }
    const [user, log] = await readAll(userId)
    const view = buildView(user, log, req.currentDay)
    // Lowering the goal can meet it at once: record the week so the run counts it.
    if (view.met) {
      await redis.hSetNX(
        WGK.log(userId),
        `w:${view.week.week}`,
        String(view.target),
      )
      const [, log2] = await readAll(userId)
      return buildView(user, log2, req.currentDay)
    }
    return view
  },
)

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return loggedOutView(c.currentDay)
  const [user, log] = await readAll(c.userId)
  return buildView(user, log, c.currentDay)
})

onFinish(ID, async c => {
  const logKey = WGK.log(c.userId)
  // Late finishes of an old post do not count, like the streak.
  const counted = c.postDay === c.currentDay
  if (counted) {
    await redis.hSet(logKey, {[`d:${c.postDay}`]: '1'})
    await touch(logKey)
  }
  let [user, log] = await readAll(c.userId)
  const before = buildView(user, log, c.currentDay)
  let reachedNow = false
  if (counted && before.met && before.target !== null) {
    // hSetNX makes "reached" fire for exactly one finish per week.
    reachedNow =
      (await redis.hSetNX(
        logKey,
        `w:${before.week.week}`,
        String(before.target),
      )) === 1
    if (reachedNow) [user, log] = await readAll(c.userId)
  }
  const stale = staleFields(log, c.currentDay)
  if (stale.length > 0) {
    await redis.hDel(logKey, stale)
    for (const k of stale) delete log[k]
  }
  const out: WeeklyGoalFinish = {
    view: buildView(user, log, c.currentDay),
    reachedNow,
    counted,
  }
  return out
})

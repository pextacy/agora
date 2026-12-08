// Feature "community-goal": a daily goal of N finishers on today's board. When enough players
// finish, everyone who played (made at least one guess) earns a 🌿 laurel. N is set once per day
// from the recent average of daily players (GOAL_SHARE of it, at least GOAL_MIN).
//
// Data (all keys under agora:f:community-goal:):
// - day:<d>            hash target / finishers / players / achievedAt (aggregate, GOAL_TTL)
// - day:<d>:players    hash userId -> '1' for players of day d (user data, userDataTtlSeconds)
// - laurels:<userId>   hash day -> achievedAt, one field per laurel; the count is its length, so
//                      crediting is a single atomic, idempotent HSETNX (user data, TTL)
//
// Laurels are credited lazily (state / guess / finish / history of a player who played an
// achieved day) and in bulk at rollover for the day that closed, so nobody who played is missed.
import {redis} from '@devvit/web/server'
import {
  type CommunityGoalDay,
  CommunityGoalEndpoint,
  type CommunityGoalExtras,
  type CommunityGoalHistoryRsp,
  GOAL_HISTORY_DAYS,
  GOAL_MAX,
  GOAL_MIN,
  GOAL_SHARE,
  GOAL_WINDOW_DAYS,
} from '../../shared/features/community-goal.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onGuessExtras,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = 'community-goal'
/** History reads allowed per user per minute. */
export const HISTORY_READS_PER_MINUTE = 20
/** Aggregate goal records outlive the history window and the averaging window comfortably. */
export const GOAL_TTL_SECONDS = 45 * 24 * 60 * 60
/** Players credited per hScan page at rollover. */
const CREDIT_PAGE = 100
/** Rollover crediting stops after this long; the rest are credited lazily. */
const CREDIT_BUDGET_MS = 10_000

export const GK = {
  /** hash: target, finishers, players, achievedAt for the board of day `day`. */
  goal: (day: number) => `agora:f:community-goal:day:${day}`,
  /** hash: userId -> '1' for each player who guessed on day `day`'s board. */
  players: (day: number) => `agora:f:community-goal:day:${day}:players`,
  /** hash: day -> achievedAt for every laurel the user earned. */
  laurels: (userId: string) => `agora:f:community-goal:laurels:${userId}`,
  /** string counter with TTL: per-minute history read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:community-goal:rl:${userId}:${minute}`,
} as const

export type StoredGoal = {
  target: number
  finishers: number
  players: number
  achievedAt: number | null
}

// ------------------------------------------------------------------ pure helpers

function count(raw: string | undefined): number {
  if (raw === undefined) return 0
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** Parses a goal hash; null when it has no valid target (missing or corrupt record). */
export function parseGoal(
  raw: Record<string, string> | null | undefined,
): StoredGoal | null {
  if (!raw) return null
  const target = count(raw.target)
  if (target <= 0) return null
  const at = Number(raw.achievedAt)
  return {
    target,
    finishers: count(raw.finishers),
    players: count(raw.players),
    achievedAt: raw.achievedAt && Number.isFinite(at) && at > 0 ? at : null,
  }
}

/** Rounds a goal to a friendly number: exact up to 50, then fives up to 200, then tens. */
export function niceTarget(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0
  const up = Math.ceil(n)
  if (up <= 50) return up
  if (up <= 200) return Math.round(up / 5) * 5
  return Math.round(up / 10) * 10
}

/**
 * Next goal from recent daily player counts (days with a record only): GOAL_SHARE of the
 * average, rounded to a friendly number, clamped to GOAL_MIN..GOAL_MAX.
 */
export function computeTarget(recentPlayers: readonly number[]): number {
  const valid = recentPlayers.filter(n => Number.isFinite(n) && n >= 0)
  if (valid.length === 0) return GOAL_MIN
  const avg = valid.reduce((a, b) => a + b, 0) / valid.length
  const t = niceTarget(avg * GOAL_SHARE)
  return Math.max(GOAL_MIN, Math.min(GOAL_MAX, t))
}

/** True once the finisher count meets the target. */
export function isAchieved(goal: StoredGoal): boolean {
  return goal.achievedAt !== null || goal.finishers >= goal.target
}

/** Builds the extras payload from stored data. */
export function buildExtras(
  day: number,
  goal: StoredGoal,
  you: {played: boolean; laurels: number | null},
  achievedNow = false,
): CommunityGoalExtras {
  const achieved = isAchieved(goal)
  return {
    day,
    target: goal.target,
    finishers: goal.finishers,
    players: goal.players,
    achieved,
    achievedAt: goal.achievedAt,
    played: you.played,
    earned: achieved && you.played,
    laurels: you.laurels,
    achievedNow,
  }
}

// ------------------------------------------------------------------ storage

async function readGoal(day: number): Promise<StoredGoal | null> {
  return parseGoal(await redis.hGetAll(GK.goal(day)))
}

/** Today's goal, setting the target once (NX) from the previous days if it is missing. */
export async function ensureGoal(day: number): Promise<StoredGoal> {
  const raw = await redis.hGetAll(GK.goal(day))
  const parsed = parseGoal(raw)
  if (parsed) return parsed
  const recent = await recentPlayerCounts(day)
  const target = computeTarget(recent)
  await redis.hSetNX(GK.goal(day), 'target', String(target))
  await redis.expire(GK.goal(day), GOAL_TTL_SECONDS)
  // Another request may have won the NX race; re-read so everyone agrees on one target.
  return (
    parseGoal(await redis.hGetAll(GK.goal(day))) ?? {
      target,
      finishers: count(raw?.finishers),
      players: count(raw?.players),
      achievedAt: null,
    }
  )
}

/** Player counts of the GOAL_WINDOW_DAYS days before `day` that have a goal record. */
async function recentPlayerCounts(day: number): Promise<number[]> {
  const days: number[] = []
  for (let d = day - 1; d >= Math.max(1, day - GOAL_WINDOW_DAYS); d--) {
    days.push(d)
  }
  const goals = await Promise.all(days.map(d => readGoal(d)))
  return goals.filter((g): g is StoredGoal => g !== null).map(g => g.players)
}

/** Records a player of `day`; returns true the first time. */
async function markPlayed(day: number, userId: string): Promise<boolean> {
  const added = await redis.hSetNX(GK.players(day), userId, '1')
  if (added === 0) return false
  await redis.expire(GK.players(day), userDataTtlSeconds)
  await redis.hIncrBy(GK.goal(day), 'players', 1)
  await redis.expire(GK.goal(day), GOAL_TTL_SECONDS)
  return true
}

async function hasPlayed(day: number, userId: string): Promise<boolean> {
  const v = await redis.hGet(GK.players(day), userId)
  return v !== undefined && v !== null
}

/** Credits the laurel of `day` once (atomic HSETNX); returns true when newly credited. */
export async function creditLaurel(
  userId: string,
  day: number,
  achievedAt: number | null,
): Promise<boolean> {
  const k = GK.laurels(userId)
  const added = await redis.hSetNX(k, String(day), String(achievedAt ?? 1))
  await redis.expire(k, userDataTtlSeconds)
  return added === 1
}

async function laurelCount(userId: string): Promise<number> {
  return redis.hLen(GK.laurels(userId))
}

/** Extras for a player (or logged-out viewer) on `day`; credits a pending laurel. */
async function extrasFor(
  day: number,
  userId: string | null,
  goal?: StoredGoal,
  achievedNow = false,
): Promise<CommunityGoalExtras> {
  const g = goal ?? (await ensureGoal(day))
  if (!userId) return buildExtras(day, g, {played: false, laurels: null})
  const played = await hasPlayed(day, userId)
  if (played && isAchieved(g)) await creditLaurel(userId, day, g.achievedAt)
  const laurels = await laurelCount(userId)
  return buildExtras(day, g, {played, laurels}, achievedNow)
}

/**
 * Counts one finisher of `day` and returns the goal after it plus whether this finish
 * completed it (exactly one caller sees true, via HSETNX on achievedAt).
 */
export async function recordFinisher(
  day: number,
  now: number,
): Promise<{goal: StoredGoal; achievedNow: boolean}> {
  const g = await ensureGoal(day)
  const finishers = await redis.hIncrBy(GK.goal(day), 'finishers', 1)
  await redis.expire(GK.goal(day), GOAL_TTL_SECONDS)
  let achievedNow = false
  let achievedAt = g.achievedAt
  if (achievedAt === null && finishers >= g.target) {
    achievedNow =
      (await redis.hSetNX(GK.goal(day), 'achievedAt', String(now))) === 1
    achievedAt = achievedNow
      ? now
      : (parseGoal(await redis.hGetAll(GK.goal(day)))?.achievedAt ?? now)
  }
  return {goal: {...g, finishers, achievedAt}, achievedNow}
}

async function rateLimit(userId: string): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const key = GK.rate(userId, minute)
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > HISTORY_READS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

/** Credits every player of an achieved `day`, page by page, within a time budget. */
export async function creditAllPlayers(
  day: number,
  budgetMs = CREDIT_BUDGET_MS,
): Promise<{credited: number; complete: boolean}> {
  const g = await readGoal(day)
  if (!g || !isAchieved(g)) return {credited: 0, complete: true}
  const deadline = Date.now() + budgetMs
  let cursor = 0
  let credited = 0
  do {
    if (Date.now() > deadline) return {credited, complete: false}
    const page = await redis.hScan(
      GK.players(day),
      cursor,
      undefined,
      CREDIT_PAGE,
    )
    cursor = Number(page.cursor) || 0
    const added = await Promise.all(
      page.fieldValues.map(({field}) => creditLaurel(field, day, g.achievedAt)),
    )
    credited += added.filter(Boolean).length
  } while (cursor !== 0)
  return {credited, complete: true}
}

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (c.currentDay < 1) return undefined
  return extrasFor(c.currentDay, c.userId)
})

onGuessExtras(ID, async c => {
  // Only today's board counts toward today's goal.
  if (c.postDay !== c.currentDay || c.currentDay < 1) return undefined
  if (c.result === 'invalid') return extrasFor(c.currentDay, c.userId)
  await ensureGoal(c.currentDay)
  await markPlayed(c.currentDay, c.userId)
  return extrasFor(c.currentDay, c.userId)
})

onFinish(ID, async c => {
  if (c.postDay !== c.currentDay || c.currentDay < 1) return undefined
  await ensureGoal(c.currentDay)
  // A give-up without guesses still played the board.
  await markPlayed(c.currentDay, c.userId)
  const {goal, achievedNow} = await recordFinisher(c.currentDay, Date.now())
  return extrasFor(c.currentDay, c.userId, goal, achievedNow)
})

onRollover(ID, async c => {
  // Credit everyone who played the day that just closed, then fix the new day's goal.
  try {
    const out = await creditAllPlayers(c.fromDay)
    if (!out.complete) {
      console.warn(
        `community-goal: credited ${out.credited} for day ${c.fromDay}; the rest credit lazily`,
      )
    }
  } catch (err) {
    console.error('community-goal: rollover crediting failed', err)
  }
  if (c.toDay >= 1) await ensureGoal(c.toDay)
})

// ------------------------------------------------------------------ routes

registerRoute(
  CommunityGoalEndpoint.History,
  'GET',
  async (req: FeatureReq): Promise<CommunityGoalHistoryRsp> => {
    const userId = req.userId
    if (!userId) {
      throw new FeatureError(
        401,
        'login_required',
        'Log in to see the community goals.',
      )
    }
    await rateLimit(userId)
    const today = req.currentDay
    const days: number[] = []
    for (let d = today; d >= Math.max(1, today - GOAL_HISTORY_DAYS + 1); d--) {
      days.push(d)
    }
    const rows = await Promise.all(
      days.map(async (day): Promise<CommunityGoalDay | null> => {
        const g = day === today ? await ensureGoal(day) : await readGoal(day)
        if (!g) return null
        const youPlayed = await hasPlayed(day, userId)
        const achieved = isAchieved(g)
        // Catch up any laurel the rollover did not get to.
        if (youPlayed && achieved) await creditLaurel(userId, day, g.achievedAt)
        return {
          day,
          target: g.target,
          finishers: g.finishers,
          players: g.players,
          achieved,
          youPlayed,
          youEarned: youPlayed && achieved,
        }
      }),
    )
    const list = rows.filter((r): r is CommunityGoalDay => r !== null)
    const todayExtras =
      today >= 1 ? await extrasFor(today, userId).catch(() => null) : null
    return {
      days: list,
      achievedCount: list.filter(d => d.achieved).length,
      laurels: await laurelCount(userId),
      today: todayExtras,
    }
  },
)

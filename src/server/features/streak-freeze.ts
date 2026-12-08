// Streak freezes (#11) + streak calendar (#12).
// - A freeze is earned each time the streak reaches a multiple of 7 (max 2 banked).
// - onStreakBridge consumes one to bridge exactly one missed day (commit=false never consumes).
// - Every finish is recorded in a compact per-user hash (day -> score) for the 5-week calendar.
import {redis} from '@devvit/web/server'
import {
  STREAK_CALENDAR_DAYS,
  STREAK_FREEZE_EVERY,
  STREAK_FREEZE_ID,
  STREAK_FREEZE_MAX,
  type StreakCalendarDay,
  type StreakCalendarRsp,
  type StreakFreezeFinish,
  type StreakFreezeState,
} from '../../shared/features/streak-freeze.ts'
import {toInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onFinish,
  onStateExtras,
  onStreakBridge,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {getStreak} from '../scores.ts'

const ID = STREAK_FREEZE_ID

export const FK = {
  /** hash: freezes, earned (total), used (total), lastEarnedDay, awardDay, lastBridgedDay, bridgeForDay. */
  user: (userId: string) => `agora:f:${ID}:u:${userId}`,
  /** hash: '<day>' -> '<score>:<1 on time | 0 late>', 'frz:<day>' -> '1' for bridged days. */
  days: (userId: string) => `agora:f:${ID}:days:${userId}`,
  /** string counter with TTL: calendar read rate limit. */
  rl: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

/** Calendar entries older than this many days are pruned on write. */
const KEEP_DAYS = STREAK_CALENDAR_DAYS + 5
/** Pruning only runs when the hash grows past this many fields (keeps writes cheap). */
const PRUNE_AT = KEEP_DAYS * 2 + 10
const CALENDAR_PER_MINUTE = 20

function optDay(v: string | undefined): number | null {
  const n = toInt(v)
  return n > 0 ? n : null
}

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

function clampFreezes(n: number): number {
  return Math.max(0, Math.min(STREAK_FREEZE_MAX, n))
}

/** Days of play until the streak next reaches a multiple of STREAK_FREEZE_EVERY. */
function nextEarnIn(current: number): number {
  return STREAK_FREEZE_EVERY - (Math.max(0, current) % STREAK_FREEZE_EVERY)
}

async function readUser(userId: string): Promise<Record<string, string>> {
  return (await redis.hGetAll(FK.user(userId))) ?? {}
}

/** True if the stored streak last counted two days ago (yesterday missed) — a freeze would bridge it today. */
async function missedYesterday(
  userId: string,
  currentDay: number,
): Promise<boolean> {
  const last = await redis.hGet(K.streak(userId), 'lastDay')
  return last !== undefined && toInt(last) === currentDay - 2
}

async function pruneDays(userId: string, currentDay: number): Promise<void> {
  const key = FK.days(userId)
  if ((await redis.hLen(key)) <= PRUNE_AT) return
  const cutoff = currentDay - KEEP_DAYS
  const old = (await redis.hKeys(key)).filter(f => {
    const day = toInt(f.startsWith('frz:') ? f.slice(4) : f)
    return day < cutoff
  })
  if (old.length > 0) await redis.hDel(key, old)
}

// ------------------------------------------------------------------ bridge (#11)

onStreakBridge(ID, async ({userId, prev, day, commit}) => {
  // Only ever a single missed day (core calls us for lastDay === day - 2; re-check anyway).
  if (prev.lastDay !== day - 2 || prev.current < 1) return false
  const key = FK.user(userId)
  const user = await readUser(userId)
  // Idempotent: a retried finish for the same day never consumes a second freeze.
  if (toInt(user.bridgeForDay) === day) return true
  if (toInt(user.freezes) < 1) return false
  if (!commit) return true

  const left = await redis.hIncrBy(key, 'freezes', -1)
  if (left < 0) {
    // Raced with another consumer: restore and refuse.
    await redis.hIncrBy(key, 'freezes', 1)
    return false
  }
  await redis.hIncrBy(key, 'used', 1)
  await redis.hSet(key, {
    bridgeForDay: String(day),
    lastBridgedDay: String(day - 1),
  })
  await touch(key)
  const daysKey = FK.days(userId)
  await redis.hSet(daysKey, {[`frz:${day - 1}`]: '1'})
  await touch(daysKey)
  return true
})

// ------------------------------------------------------------------ finish: earn + calendar

onFinish(ID, async c => {
  const daysKey = FK.days(c.userId)
  const onTime = c.postDay === c.currentDay
  const field = String(c.postDay)
  // Keep the first record of a day (the one that counted).
  const existing = await redis.hGet(daysKey, field)
  if (existing === undefined) {
    await redis.hSet(daysKey, {
      [field]: `${Math.max(0, Math.round(c.score))}:${onTime ? 1 : 0}`,
    })
  }
  await touch(daysKey)
  await pruneDays(c.userId, c.currentDay)

  const key = FK.user(c.userId)
  const user = await readUser(c.userId)
  let freezes = clampFreezes(toInt(user.freezes))
  let earned = false
  let capped = false
  const streak = c.streak.current
  if (
    onTime &&
    streak > 0 &&
    streak % STREAK_FREEZE_EVERY === 0 &&
    toInt(user.awardDay) !== c.postDay
  ) {
    await redis.hSet(key, {awardDay: String(c.postDay)})
    if (freezes < STREAK_FREEZE_MAX) {
      const after = await redis.hIncrBy(key, 'freezes', 1)
      if (after > STREAK_FREEZE_MAX) {
        // A gifted freeze landed between the read and the increment: undo, the bank is full.
        await redis.hIncrBy(key, 'freezes', -1)
        freezes = STREAK_FREEZE_MAX
        capped = true
      } else {
        freezes = clampFreezes(after)
        await redis.hIncrBy(key, 'earned', 1)
        await redis.hSet(key, {lastEarnedDay: String(c.postDay)})
        earned = true
      }
    } else {
      capped = true
    }
  }
  await touch(key)

  const bridgedDay =
    onTime && toInt(user.bridgeForDay) === c.postDay
      ? optDay(user.lastBridgedDay)
      : null
  const out: StreakFreezeFinish = {
    earned,
    capped,
    bridgedDay,
    freezes,
    max: STREAK_FREEZE_MAX,
    streak,
  }
  return out
})

// ------------------------------------------------------------------ state extras

onStateExtras(ID, async c => {
  if (!c.userId) {
    const out: StreakFreezeState = {
      loggedIn: false,
      freezes: 0,
      max: STREAK_FREEZE_MAX,
      every: STREAK_FREEZE_EVERY,
      nextEarnIn: 0,
      pendingBridge: false,
      lastBridgedDay: null,
      lastEarnedDay: null,
    }
    return out
  }
  const [user, missed] = await Promise.all([
    readUser(c.userId),
    missedYesterday(c.userId, c.currentDay),
  ])
  const freezes = clampFreezes(toInt(user.freezes))
  const out: StreakFreezeState = {
    loggedIn: true,
    freezes,
    max: STREAK_FREEZE_MAX,
    every: STREAK_FREEZE_EVERY,
    nextEarnIn: nextEarnIn(c.streak.current),
    pendingBridge: missed && freezes > 0 && !c.streak.playedToday,
    lastBridgedDay: optDay(user.lastBridgedDay),
    lastEarnedDay: optDay(user.lastEarnedDay),
  }
  return out
})

// ------------------------------------------------------------------ calendar (#12)

registerRoute(`api/f/${ID}/calendar`, 'GET', async req => {
  const userId = req.userId
  if (!userId)
    throw new FeatureError(
      401,
      'login_required',
      'Log in to see your streak calendar.',
    )

  const rlKey = FK.rl(userId, Math.floor(Date.now() / 60_000))
  const hits = await redis.incrBy(rlKey, 1)
  if (hits === 1) await redis.expire(rlKey, 120)
  if (hits > CALENDAR_PER_MINUTE) {
    throw new FeatureError(429, 'rate_limited', 'Slow down a little.')
  }

  const currentDay = Math.max(0, req.currentDay)
  const [raw, user, streak, missed] = await Promise.all([
    redis.hGetAll(FK.days(userId)),
    readUser(userId),
    getStreak(userId, currentDay),
    missedYesterday(userId, currentDay),
  ])
  const rec = raw ?? {}
  const days: StreakCalendarDay[] = []
  const first = Math.max(1, currentDay - STREAK_CALENDAR_DAYS + 1)
  for (let d = first; d <= currentDay; d++) {
    const v = rec[String(d)]
    let score: number | null = null
    let late = false
    if (v !== undefined) {
      const [s, t] = v.split(':')
      score = Math.max(0, toInt(s))
      late = t === '0'
    }
    days.push({day: d, score, late, frozen: rec[`frz:${d}`] === '1'})
  }
  const freezes = clampFreezes(toInt(user.freezes))
  const out: StreakCalendarRsp = {
    currentDay,
    days,
    current: streak.current,
    best: streak.best,
    playedToday: streak.playedToday,
    freezes,
    max: STREAK_FREEZE_MAX,
    every: STREAK_FREEZE_EVERY,
    nextEarnIn: nextEarnIn(streak.current),
    pendingBridge: missed && freezes > 0 && !streak.playedToday,
    totalEarned: toInt(user.earned),
    totalUsed: toInt(user.used),
  }
  return out
})

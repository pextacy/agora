import {redis} from '@devvit/web/server'
import type {
  LeaderboardEntry,
  LeaderboardRsp,
  StreakView,
} from '../shared/api.ts'
import {toInt} from '../shared/util.ts'
import {userDataTtlSeconds} from './config.ts'
import {runLeaderboardHide, runRestDay, runStreakBridge} from './hooks.ts'
import {K} from './keys.ts'

export type StoredStreak = {current: number; best: number; lastDay: number}

/** Pure streak transition for a finish on `day`. Finishing the same day twice is a no-op. */
export function nextStreak(
  prev: StoredStreak | null,
  day: number,
): StoredStreak {
  if (!prev) return {current: 1, best: 1, lastDay: day}
  if (prev.lastDay === day) return {...prev}
  if (prev.lastDay > day) return {...prev}
  const current = prev.lastDay === day - 1 ? prev.current + 1 : 1
  return {current, best: Math.max(prev.best, current), lastDay: day}
}

async function readStreak(userId: string): Promise<StoredStreak | null> {
  const h = await redis.hGetAll(K.streak(userId))
  if (!h || h.lastDay === undefined) return null
  return {
    current: toInt(h.current),
    best: toInt(h.best),
    lastDay: toInt(h.lastDay),
  }
}

function toView(s: StoredStreak | null, currentDay: number): StreakView {
  if (!s) return {current: 0, best: 0, playedToday: false}
  const alive = s.lastDay >= currentDay - 1
  return {
    current: alive ? s.current : 0,
    best: s.best,
    playedToday: s.lastDay === currentDay,
  }
}

/** Longest run of rest days we walk over; a pause is capped well below this. */
const MAX_REST_DAYS = 31

/**
 * Moves lastDay forward over rest days (game paused) right after it, so a streak that ended
 * just before a pause continues on the first day after it. Never past `day - 1`.
 */
async function skipRestDays(
  s: StoredStreak,
  day: number,
): Promise<StoredStreak> {
  let last = s.lastDay
  for (
    let i = 0;
    i < MAX_REST_DAYS && last < day - 1 && (await runRestDay(last + 1));
    i++
  ) {
    last++
  }
  return last === s.lastDay ? s : {...s, lastDay: last}
}

export async function getStreak(
  userId: string,
  currentDay: number,
): Promise<StreakView> {
  const stored = await readStreak(userId)
  const s = stored && (await skipRestDays(stored, currentDay))
  // A streak freeze (feature hook) may keep a one-day gap alive; preview only, nothing consumed.
  if (
    s &&
    s.lastDay === currentDay - 2 &&
    (await runStreakBridge({userId, prev: s, day: currentDay, commit: false}))
  ) {
    return toView({...s, lastDay: currentDay - 1}, currentDay)
  }
  return toView(s, currentDay)
}

/**
 * Streak reported by a duplicate finish. When it races the winning finish of today's post, the
 * winner may not have written the streak yet: report the streak it is about to write
 * (bridge previewed, nothing consumed) instead of the stale pre-finish value.
 */
async function duplicateStreak(
  postDay: number,
  userId: string,
  currentDay: number,
): Promise<StreakView> {
  if (postDay !== currentDay) return getStreak(userId, currentDay)
  const s = await readStreak(userId)
  if (s && s.lastDay >= postDay) return toView(s, currentDay)
  let prev = s && (await skipRestDays(s, postDay))
  if (
    prev &&
    prev.lastDay === postDay - 2 &&
    (await runStreakBridge({userId, prev, day: postDay, commit: false}))
  ) {
    prev = {...prev, lastDay: postDay - 1}
  }
  return toView(nextStreak(prev, postDay), currentDay)
}

/** (Re)starts the retention clock on user-keyed data (Devvit data-deletion rules). Never throws. */
async function expireUserData(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`scores: expire ${key} failed`, err)
  }
}

/**
 * Records a finished game: first finish per post counts; streak only for today's post.
 * `fresh` is false when this player already had a leaderboard entry for the post (a duplicate
 * finish): nothing is written and `score` is the stored one.
 */
export async function recordFinish(
  postDay: number,
  userId: string,
  username: string | null,
  score: number,
  currentDay: number,
): Promise<{streak: StreakView; fresh: boolean; score: number}> {
  const lbKey = K.leaderboard(postDay)
  const existing = await redis.zScore(lbKey, userId)
  if (existing !== undefined) {
    return {
      streak: await duplicateStreak(postDay, userId, currentDay),
      fresh: false,
      score: existing,
    }
  }

  // zAdd reports how many members were new: of two racing finishes only one adds.
  const added = await redis.zAdd(lbKey, {member: userId, score})
  if (added === 0) {
    const stored = (await redis.zScore(lbKey, userId)) ?? score
    return {
      streak: await duplicateStreak(postDay, userId, currentDay),
      fresh: false,
      score: stored,
    }
  }
  await expireUserData(lbKey)
  if (username) {
    const namesKey = K.lbNames(postDay)
    await redis.hSet(namesKey, {[userId]: username})
    await expireUserData(namesKey)
  }

  const fresh = {fresh: true, score}
  if (postDay !== currentDay) {
    return {streak: await getStreak(userId, currentDay), ...fresh}
  }

  const stored = await readStreak(userId)
  const prev = stored && (await skipRestDays(stored, postDay))
  if (
    prev &&
    prev.lastDay === postDay - 2 &&
    (await runStreakBridge({userId, prev, day: postDay, commit: true}))
  ) {
    prev.lastDay = postDay - 1
  }
  const next = nextStreak(prev, postDay)
  await redis.hSet(K.streak(userId), {
    current: String(next.current),
    best: String(next.best),
    lastDay: String(next.lastDay),
  })
  await expireUserData(K.streak(userId))
  return {streak: toView(next, currentDay), ...fresh}
}

/** Extra rows read past `size` so hidden (banned) players can be skipped without a short list. */
const HIDE_SLACK = 25

/**
 * Top `size` players by score (desc) plus the caller's 1-based rank. Players a leaderboard-hide
 * hook returns (anti-cheat bans) are skipped and ranks close up; the caller always sees their
 * own score.
 */
export async function getLeaderboard(
  postDay: number,
  userId: string | null,
  size: number,
): Promise<LeaderboardRsp> {
  const lbKey = K.leaderboard(postDay)
  const total = await redis.zCard(lbKey)
  const window =
    total > 0 && size > 0
      ? await redis.zRange(lbKey, 0, size + HIDE_SLACK - 1, {
          by: 'rank',
          reverse: true,
        })
      : []
  const hidden = await runLeaderboardHide(window.map(t => t.member))
  const top = window.filter(t => !hidden.has(t.member)).slice(0, size)
  const players = Math.max(0, total - hidden.size)

  // hGet per player (top `size` is small): hMGet is an allowlisted command that
  // may be disabled for this app.
  const namesKey = K.lbNames(postDay)
  const names = await Promise.all(
    top.map(
      async t =>
        (await redis.hGet(namesKey, t.member)) ??
        (await redis.hGet(K.usernames, t.member)),
    ),
  )

  const entries: LeaderboardEntry[] = top.map((t, i) => ({
    rank: i + 1,
    username: names[i] ?? '[deleted]',
    score: t.score,
  }))

  let me: LeaderboardRsp['me'] = null
  if (userId && total > 0) {
    const [score, ascRank] = await Promise.all([
      redis.zScore(lbKey, userId),
      redis.zRank(lbKey, userId),
    ])
    if (score !== undefined && ascRank !== undefined) {
      // Reverse order index = total - 1 - ascending index; display 1-based, minus hidden
      // players ranked above (only those in the read window are known).
      const index = total - 1 - ascRank
      const above = window.filter(
        (t, i) => i < index && hidden.has(t.member),
      ).length
      me = {rank: Math.max(1, index + 1 - above), score}
    }
  }

  return {day: postDay, players, entries, me}
}

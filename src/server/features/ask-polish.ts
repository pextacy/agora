// Feature "ask-polish" (#46): answer streaks + answer position.
// - onAnswerAccepted: numbers each accepted answer per day ("You were the 58th citizen to answer")
//   and tracks consecutive days answered per player.
// - StateRsp.extras['ask-polish'] and GET api/f/ask-polish/me expose the player's record for the
//   viewed post's day (the client re-fetches after answering because AnswerRsp has no extras).
// (#45, the live grouping preview, is client-only: src/client/ask.ts.)
import {redis} from '@devvit/web/server'
import {
  ASK_POLISH_ID,
  ASK_POLISH_ME_PATH,
  type AskPolishExtras,
} from '../../shared/features/ask-polish.ts'
import {toPosInt} from '../../shared/util.ts'
import {getMyAnswer} from '../answers.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onAnswerAccepted,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = ASK_POLISH_ID

const AK = {
  /** hash: last (day last answered), cur (streak ending at last), base (streak before last), best. TTL user data. */
  user: (userId: string) => `agora:f:${ID}:u:${userId}`,
  /** string counter: answers accepted so far for `day` (withdrawn ones included). TTL user data. */
  seq: (day: number) => `agora:f:${ID}:seq:${day}`,
  /** hash: userId -> 1-based position of that player's current answer for `day`. TTL user data. */
  pos: (day: number) => `agora:f:${ID}:pos:${day}`,
  /** string counter with TTL: read rate limit for the /me endpoint. */
  rl: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

const ME_PER_MINUTE = 20

type StreakRecord = {last: number; cur: number; base: number; best: number}

async function readRecord(userId: string): Promise<StreakRecord> {
  const raw = await redis.hGetAll(AK.user(userId))
  return {
    last: toPosInt(raw.last),
    cur: toPosInt(raw.cur),
    base: toPosInt(raw.base),
    best: toPosInt(raw.best),
  }
}

/**
 * Length of the answer streak that ends the day before `day`, i.e. what an answer on `day`
 * extends. A streak whose last answer was later withdrawn (or mod-removed) is broken.
 */
async function baseFor(
  rec: StreakRecord,
  day: number,
  userId: string,
): Promise<number> {
  if (rec.last === day) return rec.base
  if (rec.last === day - 1 && rec.cur > 0) {
    const prev = await getMyAnswer(day - 1, userId)
    return prev !== null ? rec.cur : 0
  }
  return 0
}

async function expireQuietly(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

onAnswerAccepted(ID, async c => {
  const day = c.postDay
  // Position: a monotonic per-day counter, so two players never share a number even when
  // someone withdraws (a re-answer gets a fresh, later number).
  const position = await redis.incrBy(AK.seq(day), 1)
  await redis.hSet(AK.pos(day), {[c.userId]: String(position)})
  await Promise.all([expireQuietly(AK.seq(day)), expireQuietly(AK.pos(day))])

  // Streak of consecutive days answered.
  const rec = await readRecord(c.userId)
  if (rec.last > day) return // stale/out-of-order write; never move a record backwards
  const base = await baseFor(rec, day, c.userId)
  const cur = base + 1
  await redis.hSet(AK.user(c.userId), {
    last: String(day),
    cur: String(cur),
    base: String(base),
    best: String(Math.max(rec.best, cur)),
  })
  await expireQuietly(AK.user(c.userId))
})

async function extrasFor(
  userId: string,
  day: number,
  currentDay: number,
): Promise<AskPolishExtras> {
  const [rec, rawPos, myAnswer] = await Promise.all([
    readRecord(userId),
    redis.hGet(AK.pos(day), userId),
    getMyAnswer(day, userId),
  ])
  const answered = myAnswer !== null
  const live = day === currentDay
  const base = live ? await baseFor(rec, day, userId) : 0
  const position = answered ? toPosInt(rawPos) || null : null
  const streak = answered && rec.last === day ? rec.cur : 0
  return {
    day,
    answered,
    position,
    streak,
    base,
    best: Math.max(rec.best, streak),
    live,
  }
}

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  return await extrasFor(c.userId, c.postDay, c.currentDay)
})

registerRoute(ASK_POLISH_ME_PATH, 'GET', async req => {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', 'Log in to see your answers.')
  }
  const minute = Math.floor(Date.now() / 60_000)
  const rlKey = AK.rl(req.userId, minute)
  const hits = await redis.incrBy(rlKey, 1)
  if (hits === 1) await redis.expire(rlKey, 120)
  if (hits > ME_PER_MINUTE) {
    throw new FeatureError(429, 'rate_limited', 'Slow down a little.')
  }
  return await extrasFor(req.userId, req.postDay, req.currentDay)
})

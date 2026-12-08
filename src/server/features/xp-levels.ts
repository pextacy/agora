// Feature "xp-levels": every finished game earns XP on the server (base + half the final score
// + a capped streak bonus + a perfect-board bonus), once per post, and XP climbs a ladder of
// six levels (Citizen -> Archon). The client only reads: StateRsp extras, the finish payload and
// GET api/f/xp-levels/profile. Scores come from the core finish path (after score adjustments),
// never from the client.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  levelFor,
  type XpAward,
  type XpBreakdown,
  type XpFinishExtras,
  type XpProfile,
  type XpProfileRsp,
  type XpStateExtras,
  xpForGame,
} from '../../shared/features/xp-levels.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'xp-levels'
/** Profile reads allowed per user per minute. */
const READS_PER_MINUTE = 30

export const XK = {
  /** hash: fields xp, games, perfect, best, updatedAt. TTL userDataTtlSeconds, refreshed per award. */
  profile: (userId: string) => `agora:f:xp-levels:user:${userId}`,
  /** string: JSON XpAward for a player on the post of `postDay` (claimed NX). TTL userDataTtlSeconds. */
  award: (postDay: number, userId: string) =>
    `agora:f:xp-levels:award:${postDay}:${userId}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:xp-levels:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ helpers

/** Pure: profile from the stored hash fields. */
export function toProfile(
  raw: Record<string, string> | null | undefined,
): XpProfile {
  const r = raw ?? {}
  return {
    progress: levelFor(toPosInt(r.xp)),
    games: toPosInt(r.games),
    perfect: toPosInt(r.perfect),
    best: toPosInt(r.best),
  }
}

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

/** Pure: a stored award, or null when missing / malformed / only a pending claim. */
export function parseAward(raw: string | undefined | null): XpAward | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<XpAward> & {pending?: boolean}
    if (!v || typeof v !== 'object' || v.pending === true) return null
    const p = v.parts as Partial<XpBreakdown> | undefined
    if (
      !isNum(v.postDay) ||
      !isNum(v.gained) ||
      !isNum(v.before) ||
      !isNum(v.after) ||
      !isNum(v.levelBefore) ||
      !isNum(v.levelAfter) ||
      !isNum(v.at) ||
      !p ||
      !isNum(p.base) ||
      !isNum(p.score) ||
      !isNum(p.streak) ||
      !isNum(p.perfect)
    ) {
      return null
    }
    return {
      postDay: v.postDay,
      gained: v.gained,
      parts: {
        base: p.base,
        score: p.score,
        streak: p.streak,
        perfect: p.perfect,
      },
      before: v.before,
      after: v.after,
      levelBefore: v.levelBefore,
      levelAfter: v.levelAfter,
      leveledUp: v.levelAfter > v.levelBefore,
      at: v.at,
    }
  } catch (err) {
    console.error('xp-levels: bad award JSON in redis', err)
    return null
  }
}

/** Pure: true when every tile of the board was found and the game was won. */
export function isPerfect(view: GuessView): boolean {
  return (
    view.status === 'won' &&
    view.tiles.length > 0 &&
    view.tiles.every(t => t.found)
  )
}

async function readProfile(userId: string): Promise<XpProfile> {
  return toProfile(await redis.hGetAll(XK.profile(userId)))
}

async function readAward(
  postDay: number,
  userId: string,
): Promise<XpAward | null> {
  return parseAward(await redis.get(XK.award(postDay, userId)))
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`xp-levels: expire ${key} failed`, err)
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = XK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

/**
 * Grants XP for one finished post exactly once. The award key is claimed with SET NX before
 * the counters move, so a duplicate finish (two tabs, give-up racing the final guess) cannot
 * pay twice; the XP total itself is an atomic HINCRBY.
 */
export async function grantXp(input: {
  postDay: number
  userId: string
  score: number
  streak: number
  perfect: boolean
  now: number
}): Promise<{award: XpAward; fresh: boolean}> {
  const {postDay, userId, now} = input
  const awardKey = XK.award(postDay, userId)
  const profileKey = XK.profile(userId)
  const {total, parts} = xpForGame(input)
  const expiration = new Date(now + userDataTtlSeconds * 1000)
  const claimed = await redis.set(
    awardKey,
    JSON.stringify({pending: true, postDay, at: now}),
    {nx: true, expiration},
  )
  if (!claimed) {
    const existing = await readAward(postDay, userId)
    if (existing) return {award: existing, fresh: false}
    throw Error(`xp award for post ${postDay} is already being granted`)
  }
  let after: number
  try {
    after = await redis.hIncrBy(profileKey, 'xp', total)
  } catch (err) {
    // Release the claim so the award is not silently lost behind a pending marker.
    try {
      await redis.del(awardKey)
    } catch (delErr) {
      console.error('xp-levels: releasing award claim failed', delErr)
    }
    throw err
  }
  const before = Math.max(0, after - total)
  const levelBefore = levelFor(before).level
  const levelAfter = levelFor(after).level
  const award: XpAward = {
    postDay,
    gained: total,
    parts,
    before,
    after,
    levelBefore,
    levelAfter,
    leveledUp: levelAfter > levelBefore,
    at: now,
  }
  await redis.set(awardKey, JSON.stringify(award), {expiration})
  // Secondary counters: a failure here never takes the XP back.
  try {
    await redis.hIncrBy(profileKey, 'games', 1)
    if (input.perfect) await redis.hIncrBy(profileKey, 'perfect', 1)
    const best = toPosInt(await redis.hGet(profileKey, 'best'))
    const fields: Record<string, string> = {updatedAt: String(now)}
    if (total > best) fields.best = String(total)
    await redis.hSet(profileKey, fields)
  } catch (err) {
    console.error('xp-levels: updating profile counters failed', err)
  }
  await expireSafe(profileKey)
  return {award, fresh: true}
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/xp-levels/profile', 'GET', async req => {
  const userId = requireUser(req, 'earn XP')
  if (await rateLimited(userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const [profile, today] = await Promise.all([
    readProfile(userId),
    readAward(req.postDay, userId),
  ])
  const rsp: XpProfileRsp = {profile, today}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const [profile, today] = await Promise.all([
    readProfile(c.userId),
    readAward(c.postDay, c.userId),
  ])
  const out: XpStateExtras = {profile, today}
  return out
})

onFinish(ID, async c => {
  try {
    const {award} = await grantXp({
      postDay: c.postDay,
      userId: c.userId,
      score: c.score,
      streak: c.streak.current,
      perfect: isPerfect(c.view),
      now: Date.now(),
    })
    const out: XpFinishExtras = {award, profile: await readProfile(c.userId)}
    return out
  } catch (err) {
    console.error('xp-levels: granting XP failed', err)
    return undefined
  }
})

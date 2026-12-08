// Feature "gift-freeze": a player gives one banked streak freeze to another player, once per
// rolling week. The freeze moves between the two banks of the streak-freeze feature (same hash
// and field it uses, see FREEZE_KEY). The weekly slot is claimed first with SET NX so two
// concurrent gifts cannot both pass; every later failure gives back what was taken.
// The recipient must be a player here: named on a recent leaderboard, or a Reddit account with
// a streak record in this subreddit.
import {reddit, redis} from '@devvit/web/server'
import {parseUsername} from '../../shared/features/friends.ts'
import {
  GIFT_COOLDOWN_MS,
  GIFT_FREEZE_ID,
  GiftFreezeEndpoint,
  type GiftFreezeMeRsp,
  type GiftFreezeSendRsp,
} from '../../shared/features/gift-freeze.ts'
import {STREAK_FREEZE_MAX} from '../../shared/features/streak-freeze.ts'
import {toInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'
import {pushInbox} from './inbox.ts'
import {FK} from './streak-freeze.ts'

/** Sends + reads per user per minute. */
const REQS_PER_MINUTE = 10
/** Recent leaderboards searched for the recipient before asking Reddit. */
const RECENT_BOARDS = 7
const LOOKUP_TIMEOUT_MS = 2500

/** The streak-freeze feature's per-user bank (hash, field 'freezes'). Kept in sync by tests. */
export const FREEZE_KEY = FK.user

export const GK = {
  /** string: JSON StoredGift, expires when the next gift is allowed. */
  last: (userId: string) => `agora:f:${GIFT_FREEZE_ID}:last:${userId}`,
  rate: (userId: string, minute: number) =>
    `agora:f:${GIFT_FREEZE_ID}:rl:${userId}:${minute}`,
} as const

export type StoredGift = {to: string; at: number}

export function parseGift(raw: string | null | undefined): StoredGift | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredGift> | null
    if (!v || typeof v.to !== 'string' || typeof v.at !== 'number') return null
    if (!Number.isFinite(v.at)) return null
    return {to: v.to, at: v.at}
  } catch {
    return null
  }
}

async function freezesOf(userId: string): Promise<number> {
  return Math.max(0, toInt(await redis.hGet(FREEZE_KEY(userId), 'freezes')))
}

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`gift-freeze: expire ${key} failed`, err)
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(`timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The player called `name` in this subreddit, or null if they never played here.
 * Throws a retryable error when Reddit cannot be asked.
 */
export async function findPlayer(
  name: string,
  currentDay: number,
): Promise<{userId: string; username: string} | null> {
  const want = name.toLowerCase()
  for (let d = currentDay; d > Math.max(0, currentDay - RECENT_BOARDS); d--) {
    const names = (await redis.hGetAll(K.lbNames(d))) ?? {}
    for (const [userId, n] of Object.entries(names)) {
      if (typeof n === 'string' && n.toLowerCase() === want) {
        return {userId, username: n}
      }
    }
  }
  let user: Awaited<ReturnType<typeof reddit.getUserByUsername>>
  try {
    user = await withTimeout(reddit.getUserByUsername(name), LOOKUP_TIMEOUT_MS)
  } catch (err) {
    console.error(`gift-freeze: lookup of u/${name} failed`, err)
    throw new FeatureError(
      503,
      'server',
      'We could not check that player right now. Try again soon.',
    )
  }
  if (!user || typeof user.id !== 'string') return null
  const played =
    (await redis.exists(K.streak(user.id), FREEZE_KEY(user.id))) > 0
  if (!played) return null
  return {
    userId: user.id,
    username: typeof user.username === 'string' ? user.username : name,
  }
}

async function guard(req: FeatureReq): Promise<string> {
  if (!req.userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to gift a streak freeze.',
    )
  }
  const key = GK.rate(req.userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > REQS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  return req.userId
}

const conflict = (msg: string) => new FeatureError(409, 'closed', msg)

// ------------------------------------------------------------------ routes

registerRoute(GiftFreezeEndpoint.Me, 'GET', async req => {
  const userId = await guard(req)
  const [freezes, last] = await Promise.all([
    freezesOf(userId),
    redis.get(GK.last(userId)),
  ])
  const gift = parseGift(last)
  const next = gift ? gift.at + GIFT_COOLDOWN_MS : null
  const rsp: GiftFreezeMeRsp = {
    freezes: Math.min(freezes, STREAK_FREEZE_MAX),
    max: STREAK_FREEZE_MAX,
    nextGiftAt: next !== null && next > Date.now() ? next : null,
    lastGift: gift,
  }
  return rsp
})

registerRoute(GiftFreezeEndpoint.Send, 'POST', async req => {
  const userId = await guard(req)
  const name = parseUsername(req.body.username)
  if (!name) {
    throw new FeatureError(400, 'empty', 'Type the username of a player.')
  }
  if (req.username && name.toLowerCase() === req.username.toLowerCase()) {
    throw new FeatureError(
      400,
      'blocked',
      'You cannot gift a freeze to yourself.',
    )
  }
  const lastKey = GK.last(userId)
  if (parseGift(await redis.get(lastKey))) {
    throw new FeatureError(
      429,
      'rate_limited',
      'You already gave a freeze this week.',
    )
  }
  if ((await freezesOf(userId)) < 1) {
    throw conflict('You have no freezes to give. Earn one with a 7 day streak.')
  }
  const target = await findPlayer(name, req.currentDay)
  if (!target) {
    throw new FeatureError(
      404,
      'not_found',
      `u/${name} has not played here yet.`,
    )
  }
  if (target.userId === userId) {
    throw new FeatureError(
      400,
      'blocked',
      'You cannot gift a freeze to yourself.',
    )
  }
  if ((await freezesOf(target.userId)) >= STREAK_FREEZE_MAX) {
    throw conflict(`u/${target.username} already has a full freeze bank.`)
  }

  const now = Date.now()
  const gift: StoredGift = {to: target.username, at: now}
  const claimed = await redis.set(lastKey, JSON.stringify(gift), {
    nx: true,
    expiration: new Date(now + GIFT_COOLDOWN_MS),
  })
  if (!claimed) {
    throw new FeatureError(
      429,
      'rate_limited',
      'You already gave a freeze this week.',
    )
  }
  const fromKey = FREEZE_KEY(userId)
  const toKey = FREEZE_KEY(target.userId)
  const left = await redis.hIncrBy(fromKey, 'freezes', -1)
  if (left < 0) {
    await redis.hIncrBy(fromKey, 'freezes', 1)
    await redis.del(lastKey)
    throw conflict('You have no freezes to give.')
  }
  const theirs = await redis.hIncrBy(toKey, 'freezes', 1)
  if (theirs > STREAK_FREEZE_MAX) {
    await redis.hIncrBy(toKey, 'freezes', -1)
    await redis.hIncrBy(fromKey, 'freezes', 1)
    await redis.del(lastKey)
    throw conflict(`u/${target.username} already has a full freeze bank.`)
  }
  await Promise.all([touch(fromKey), touch(toKey)])
  await pushInbox(target.userId, {
    kind: 'freeze-gift',
    from: req.username,
    text: '',
    n: null,
  })
  const rsp: GiftFreezeSendRsp = {
    to: target.username,
    freezes: left,
    nextGiftAt: now + GIFT_COOLDOWN_MS,
  }
  return rsp
})

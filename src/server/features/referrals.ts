// Feature "referrals": every player gets a short invite code (GET api/f/referrals/me); a newcomer
// may enter one code before their 3rd game (POST api/f/referrals/redeem) and the code's owner is
// credited ("Citizens you brought") when the newcomer finishes their first game (finish hook), or
// right away when the newcomer had already finished one. Self-referral, circular referrals,
// double redemption and double credit are refused; codes are random, vowel-free and run through
// the core moderation filter. Every key is user data with a userDataTtlSeconds TTL.
import {redis} from '@devvit/web/server'
import {
  isReferralCode,
  normaliseReferralCode,
  REFERRAL_CODE_ALPHABET,
  REFERRAL_CODE_LENGTH,
  REFERRAL_RECENT_MAX,
  REFERRAL_REDEEM_BEFORE_GAMES,
  REFERRALS_ID,
  type ReferralsExtras,
  type ReferralsFinishExtras,
  type ReferralsMeRsp,
  type ReferralsRedeemRsp,
  referralShareText,
} from '../../shared/features/referrals.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {requireUser} from './util.ts'

const ID = REFERRALS_ID
/** Redeem attempts allowed per user per minute. */
const REDEEMS_PER_MINUTE = 6
/** Wrong codes allowed per user per UTC day (stops code guessing). */
const FAILS_PER_DAY = 10
/** Days of leaderboards scanned to count a player's finished games. */
const LB_SCAN_DAYS = 30
const MAX_TX_ATTEMPTS = 3
const MAX_CODE_ATTEMPTS = 8

export const RK = {
  /** string: JSON CodeOwner for an invite code. TTL userDataTtlSeconds (refreshed by the owner). */
  code: (code: string) => `agora:f:referrals:code:${code}`,
  /** string: this player's invite code. TTL userDataTtlSeconds. */
  mine: (userId: string) => `agora:f:referrals:mine:${userId}`,
  /** string: JSON StoredRef — who brought this player (written once, NX). TTL userDataTtlSeconds. */
  ref: (userId: string) => `agora:f:referrals:ref:${userId}`,
  /** hash: newcomer userId -> username for every credited newcomer. TTL userDataTtlSeconds. */
  brought: (userId: string) => `agora:f:referrals:brought:${userId}`,
  /** hash: newcomer userId -> redeem time, for codes entered but not credited yet. TTL userDataTtlSeconds. */
  pending: (userId: string) => `agora:f:referrals:pending:${userId}`,
  /** string: JSON string[] of the latest credited usernames, newest first. TTL userDataTtlSeconds. */
  recent: (userId: string) => `agora:f:referrals:recent:${userId}`,
  /** string counter: games this player finished (seen by the finish hook). TTL userDataTtlSeconds. */
  games: (userId: string) => `agora:f:referrals:games:${userId}`,
  /** string counter with TTL: per-minute redeem bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:referrals:rl:${userId}:${minute}`,
  /** string counter with TTL: wrong codes per UTC day. */
  fails: (userId: string, day: number) =>
    `agora:f:referrals:fails:${userId}:${day}`,
}

/** Owner of an invite code. */
export type CodeOwner = {u: string; n: string}
/** Who brought a player. */
export type StoredRef = {
  by: string
  byName: string
  code: string
  at: number
  credited: boolean
}

// ------------------------------------------------------------------ pure helpers

export function parseOwner(raw: string | null | undefined): CodeOwner | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<CodeOwner>
    if (!v || typeof v.u !== 'string' || !v.u) return null
    return {u: v.u, n: typeof v.n === 'string' ? v.n : ''}
  } catch (err) {
    console.error('referrals: bad owner JSON in redis', err)
    return null
  }
}

export function parseRef(raw: string | null | undefined): StoredRef | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredRef>
    if (!v || typeof v.by !== 'string' || !v.by) return null
    return {
      by: v.by,
      byName: typeof v.byName === 'string' ? v.byName : '',
      code: typeof v.code === 'string' ? v.code : '',
      at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
      credited: v.credited === true,
    }
  } catch (err) {
    console.error('referrals: bad ref JSON in redis', err)
    return null
  }
}

export function parseRecent(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const v: unknown = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    return v
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
      .slice(0, REFERRAL_RECENT_MAX)
  } catch (err) {
    console.error('referrals: bad recent JSON in redis', err)
    return []
  }
}

/** Puts `name` first, dropping an older copy, capped at REFERRAL_RECENT_MAX. */
export function pushRecent(list: readonly string[], name: string): string[] {
  const lower = name.toLowerCase()
  return [name, ...list.filter(x => x.toLowerCase() !== lower)].slice(
    0,
    REFERRAL_RECENT_MAX,
  )
}

/** A random invite code from `rand` (uniform ints, defaults to crypto). */
export function randomCode(
  rand: (n: number) => Uint32Array = n =>
    crypto.getRandomValues(new Uint32Array(n)),
): string {
  const a = REFERRAL_CODE_ALPHABET
  // 2^32 is not a multiple of the alphabet size; the bias (< 1e-8) is irrelevant here.
  return Array.from(rand(REFERRAL_CODE_LENGTH), x => a[x % a.length]).join('')
}

/** True when the core moderation filter would refuse the code as public text. */
export function codeBlocked(code: string): boolean {
  return !filterAnswer(code, 30).ok
}

/** Whether a player who finished `games` games may still enter a code. */
export const canRedeemAfter = (games: number): boolean =>
  games < REFERRAL_REDEEM_BEFORE_GAMES

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string, seconds = userDataTtlSeconds) {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`referrals: expire ${key} failed`, err)
  }
}

const expiryDate = (now: number) => new Date(now + userDataTtlSeconds * 1000)

/**
 * Compare-and-set of `key` (WATCH/MULTI/EXEC, like hints/guess), written with the user-data
 * TTL. Falls back to compare-then-set when no transaction slot is available.
 */
async function commit(
  key: string,
  before: string | null | undefined,
  next: string,
  now: number,
): Promise<boolean> {
  const prev = before ?? undefined
  const opts = {expiration: expiryDate(now)}
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('referrals: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    await redis.set(key, next, opts)
    return true
  }
  try {
    if (((await redis.get(key)) ?? undefined) !== prev) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next, opts)
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('referrals: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('referrals: discard failed', discardErr)
    }
    return false
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = RK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > REDEEMS_PER_MINUTE
}

const utcDay = (now: number) => Math.floor(now / 86_400_000)

async function failCount(userId: string, now: number): Promise<number> {
  return toPosInt(await redis.get(RK.fails(userId, utcDay(now))))
}

async function recordFail(userId: string, now: number): Promise<void> {
  const key = RK.fails(userId, utcDay(now))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 2 * 86_400)
}

/**
 * Games this player finished: the largest of the finish-hook counter, the best streak and the
 * number of recent leaderboards they are on (covers games played before this feature existed).
 * A larger count found by the scan is written back so the cheap state check agrees later.
 */
export async function gamesPlayed(
  userId: string,
  currentDay: number,
  now: number,
): Promise<number> {
  const [counterRaw, bestRaw] = await Promise.all([
    redis.get(RK.games(userId)),
    redis.hGet(K.streak(userId), 'best'),
  ])
  const counter = toPosInt(counterRaw)
  let games = Math.max(counter, toPosInt(bestRaw))
  if (canRedeemAfter(games)) {
    const first = Math.max(1, currentDay - LB_SCAN_DAYS)
    const days: number[] = []
    for (let d = currentDay; d >= first; d--) days.push(d)
    const hits = await Promise.all(
      days.map(d =>
        redis
          .zScore(K.leaderboard(d), userId)
          .then(s => (s === undefined || s === null ? 0 : 1))
          .catch(() => 0),
      ),
    )
    games = Math.max(
      games,
      hits.reduce<number>((a, b) => a + b, 0),
    )
  }
  if (games > counter) {
    try {
      await redis.set(RK.games(userId), String(games), {
        expiration: expiryDate(now),
      })
    } catch (err) {
      console.error('referrals: games write-back failed', err)
    }
  }
  return games
}

/**
 * The player's invite code, created on first use. A code whose key expired is reclaimed when
 * still free; otherwise a fresh one is drawn. Both keys get their TTL refreshed.
 */
export async function ensureCode(
  userId: string,
  username: string | null,
  now: number,
  rand?: (n: number) => Uint32Array,
): Promise<string> {
  const owner: CodeOwner = {u: userId, n: username ?? ''}
  const ownerJson = JSON.stringify(owner)
  const opts = {expiration: expiryDate(now)}
  const mineKey = RK.mine(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const mine = await redis.get(mineKey)
    if (isReferralCode(mine)) {
      const codeKey = RK.code(mine)
      const stored = parseOwner(await redis.get(codeKey))
      if (stored?.u === userId) {
        if (owner.n && stored.n !== owner.n) {
          await redis.set(codeKey, ownerJson, opts)
        } else {
          await expireSafe(codeKey)
        }
        await expireSafe(mineKey)
        return mine
      }
      if (
        !stored &&
        (await redis.set(codeKey, ownerJson, {...opts, nx: true}))
      ) {
        await expireSafe(mineKey)
        return mine
      }
      // The old code now belongs to someone else: draw a new one below.
    }
    let fresh: string | null = null
    for (let i = 0; i < MAX_CODE_ATTEMPTS && !fresh; i++) {
      const c = randomCode(rand)
      if (codeBlocked(c)) continue
      if (await redis.set(RK.code(c), ownerJson, {...opts, nx: true})) fresh = c
    }
    if (!fresh) {
      throw new FeatureError(
        503,
        'server',
        'Could not create your invite code. Please try again.',
      )
    }
    if (await commit(mineKey, mine, fresh, now)) return fresh
    // Another request claimed a code for this player meanwhile: free ours and use theirs.
    try {
      await redis.del(RK.code(fresh))
    } catch (err) {
      console.error('referrals: freeing a lost code failed', err)
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another request. Please try again.',
  )
}

/**
 * Credits `ref.by` for bringing `userId`. hSetNX makes the credit count at most once per
 * newcomer even if two finishes race. Returns true when this call added the credit.
 */
async function credit(
  userId: string,
  username: string | null,
  ref: StoredRef,
  now: number,
): Promise<boolean> {
  const name = username ?? ''
  const broughtKey = RK.brought(ref.by)
  const added = (await redis.hSetNX(broughtKey, userId, name)) === 1
  await expireSafe(broughtKey)
  try {
    await redis.hDel(RK.pending(ref.by), [userId])
  } catch (err) {
    console.error('referrals: clearing pending failed', err)
  }
  if (added && name) {
    const key = RK.recent(ref.by)
    for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
      const before = await redis.get(key)
      const next = JSON.stringify(pushRecent(parseRecent(before), name))
      if (await commit(key, before, next, now)) break
    }
  }
  const refKey = RK.ref(userId)
  await redis.set(refKey, JSON.stringify({...ref, credited: true}), {
    expiration: expiryDate(now),
  })
  return added
}

async function buildMe(
  userId: string,
  username: string | null,
  subreddit: string,
  currentDay: number,
  now: number,
): Promise<ReferralsMeRsp> {
  const code = await ensureCode(userId, username, now)
  const [broughtN, pendingN, recentRaw, refRaw, games] = await Promise.all([
    redis.hLen(RK.brought(userId)),
    redis.hLen(RK.pending(userId)),
    redis.get(RK.recent(userId)),
    redis.get(RK.ref(userId)),
    gamesPlayed(userId, currentDay, now),
  ])
  const ref = parseRef(refRaw)
  if (broughtN > 0) await expireSafe(RK.brought(userId))
  return {
    code,
    shareText: referralShareText(code, subreddit),
    brought: broughtN,
    recent: parseRecent(recentRaw),
    pending: pendingN,
    referredBy: ref ? ref.byName || 'a fellow citizen' : null,
    credited: ref?.credited ?? false,
    canRedeem: !ref && canRedeemAfter(games),
    gamesPlayed: games,
    redeemBeforeGames: REFERRAL_REDEEM_BEFORE_GAMES,
  }
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/referrals/me', 'GET', async req => {
  const userId = requireUser(req, 'invite players')
  return buildMe(
    userId,
    req.username,
    req.subreddit,
    req.currentDay,
    Date.now(),
  )
})

registerRoute('api/f/referrals/redeem', 'POST', async req => {
  const userId = requireUser(req, 'invite players')
  const now = Date.now()
  const raw = req.body.code
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new FeatureError(400, 'empty', 'Type an invite code first.')
  }
  if (raw.length > 40) {
    throw new FeatureError(400, 'too_long', 'Invite codes are 6 characters.')
  }
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many tries. Wait a minute, then try again.',
    )
  }
  if ((await failCount(userId, now)) >= FAILS_PER_DAY) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many wrong codes today. Try again tomorrow.',
    )
  }
  const code = normaliseReferralCode(raw)
  if (!code) {
    await recordFail(userId, now)
    throw new FeatureError(
      400,
      'empty',
      `Invite codes are ${REFERRAL_CODE_LENGTH} letters and digits, like BK7Q2M.`,
    )
  }
  const refKey = RK.ref(userId)
  if (await redis.get(refKey)) {
    throw new FeatureError(
      409,
      'already_answered',
      'You already used an invite code.',
    )
  }
  const games = await gamesPlayed(userId, req.currentDay, now)
  if (!canRedeemAfter(games)) {
    throw new FeatureError(
      409,
      'closed',
      `Invite codes can only be entered before your ${REFERRAL_REDEEM_BEFORE_GAMES}rd game.`,
    )
  }
  const owner = parseOwner(await redis.get(RK.code(code)))
  if (!owner) {
    await recordFail(userId, now)
    throw new FeatureError(
      404,
      'not_found',
      'No player has that invite code. Check it and try again.',
    )
  }
  if (owner.u === userId) {
    throw new FeatureError(
      400,
      'blocked',
      'That is your own code. Share it with someone new.',
    )
  }
  const ownerRef = parseRef(await redis.get(RK.ref(owner.u)))
  if (ownerRef?.by === userId) {
    throw new FeatureError(
      400,
      'blocked',
      'You brought this player yourself, so you cannot use their code.',
    )
  }
  const ref: StoredRef = {
    by: owner.u,
    byName: owner.n,
    code,
    at: now,
    credited: false,
  }
  const claimed = await redis.set(refKey, JSON.stringify(ref), {
    nx: true,
    expiration: expiryDate(now),
  })
  if (!claimed) {
    throw new FeatureError(
      409,
      'already_answered',
      'You already used an invite code.',
    )
  }
  let creditedNow = false
  try {
    if (games >= 1) {
      creditedNow = await credit(userId, req.username, ref, now)
    } else {
      const pendingKey = RK.pending(owner.u)
      await redis.hSet(pendingKey, {[userId]: String(now)})
      await expireSafe(pendingKey)
    }
  } catch (err) {
    // The code is recorded; the finish hook retries an uncredited referral.
    console.error('referrals: crediting at redeem failed', err)
  }
  const rsp: ReferralsRedeemRsp = {
    me: await buildMe(userId, req.username, req.subreddit, req.currentDay, now),
    referrer: owner.n || 'a fellow citizen',
    creditedNow,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const [brought, refRaw, gamesRaw] = await Promise.all([
    redis.hLen(RK.brought(c.userId)),
    redis.get(RK.ref(c.userId)),
    redis.get(RK.games(c.userId)),
  ])
  const games = Math.max(toPosInt(gamesRaw), c.streak.best)
  const out: ReferralsExtras = {
    brought,
    canRedeem: !refRaw && canRedeemAfter(games),
  }
  return out
})

/**
 * Finish-hook body: counts the game, keeps the player's own code alive and credits their
 * referrer once. Returns the referrer's display name when this call added the credit.
 */
export async function creditOnFinish(
  userId: string,
  username: string | null,
  now: number,
): Promise<string | null> {
  const gamesKey = RK.games(userId)
  try {
    await redis.incrBy(gamesKey, 1)
    await expireSafe(gamesKey)
  } catch (err) {
    console.error('referrals: counting the game failed', err)
  }
  const mine = await redis.get(RK.mine(userId))
  if (isReferralCode(mine)) {
    await expireSafe(RK.mine(userId))
    await expireSafe(RK.code(mine))
  }
  const ref = parseRef(await redis.get(RK.ref(userId)))
  if (!ref || ref.credited || ref.by === userId) return null
  const added = await credit(userId, username, ref, now)
  return added ? ref.byName || 'a fellow citizen' : null
}

onFinish(ID, async c => {
  const name = await creditOnFinish(c.userId, c.username, Date.now())
  if (name === null) return undefined
  const out: ReferralsFinishExtras = {credited: name}
  return out
})

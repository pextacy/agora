// Feature "profile-card": a per-player profile (games, wins, best/average score, streaks, perfect
// boards, member since) built from this feature's own onFinish records, served by
// GET api/f/profile-card/me and, for other players, GET api/f/profile-card/lookup?username=.
// Players can opt out (POST api/f/profile-card/visibility) so others cannot look them up.
// All user data is keyed per user with a rolling userDataTtlSeconds TTL refreshed on every finish.
import {redis} from '@devvit/web/server'
import type {StreakView} from '../../shared/api.ts'
import {
  PROFILE_LOOKUP_MAX_INPUT,
  type ProfileCardView,
  type ProfileFinishExtras,
  type ProfileLookupRsp,
  type ProfileMeRsp,
  type ProfileVisibilityRsp,
  parseProfileUsername,
} from '../../shared/features/profile-card.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FinishCtx,
  onFinish,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {getStreak} from '../scores.ts'
import {requireUser} from './util.ts'

const ID = 'profile-card'
/** Lookups allowed per user per minute (stops username enumeration / scraping). */
export const LOOKUPS_PER_MINUTE = 20
/** Visibility toggles allowed per user per minute. */
export const TOGGLES_PER_MINUTE = 10
const MAX_TX_ATTEMPTS = 4
/** Finished post days remembered for the once-per-post guard (older ones still count in totals). */
export const MAX_DAYS = 400

export const PK = {
  /** string: JSON StoredProfile. TTL userDataTtlSeconds, refreshed on finish / toggle. */
  record: (userId: string) => `agora:f:profile-card:u:${userId}`,
  /** hash: postDay -> final score; once-per-post guard. TTL userDataTtlSeconds. */
  days: (userId: string) => `agora:f:profile-card:days:${userId}`,
  /** string: lower-cased username -> userId of a player who finished a game. TTL userDataTtlSeconds. */
  name: (lowerName: string) => `agora:f:profile-card:name:${lowerName}`,
  /** string counter with TTL: per-minute rate-limit bucket. */
  rate: (kind: 'lookup' | 'toggle', userId: string, minute: number) =>
    `agora:f:profile-card:rl:${kind}:${userId}:${minute}`,
}

export type StoredProfile = {
  /** Last known username (display casing). */
  name: string
  played: number
  wins: number
  perfect: number
  scoreSum: number
  best: number | null
  bestDay: number | null
  since: number | null
  last: number | null
  hidden: boolean
}

/** One finished game as the profile records it. */
export type ProfileGame = {
  day: number
  score: number
  won: boolean
  perfect: boolean
}

// ------------------------------------------------------------------ pure helpers

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
const dayOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null

export function emptyProfile(name = ''): StoredProfile {
  return {
    name,
    played: 0,
    wins: 0,
    perfect: 0,
    scoreSum: 0,
    best: null,
    bestDay: null,
    since: null,
    last: null,
    hidden: false,
  }
}

/** Parses a stored record; tolerates junk (missing / bad fields become zero or null). */
export function parseProfile(
  raw: string | null | undefined,
): StoredProfile | null {
  if (!raw) return null
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch (err) {
    console.error('profile-card: bad JSON in redis', err)
    return null
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  const played = count(o.played)
  const wins = Math.min(count(o.wins), played)
  const best =
    typeof o.best === 'number' && Number.isFinite(o.best) && o.best >= 0
      ? Math.round(o.best)
      : null
  return {
    name: typeof o.name === 'string' ? o.name.slice(0, 40) : '',
    played,
    wins,
    perfect: Math.min(count(o.perfect), wins),
    scoreSum: count(o.scoreSum),
    best: played > 0 ? best : null,
    bestDay: played > 0 ? dayOrNull(o.bestDay) : null,
    since: played > 0 ? dayOrNull(o.since) : null,
    last: played > 0 ? dayOrNull(o.last) : null,
    hidden: o.hidden === true,
  }
}

/** The game a finish context records (score is the final, server-computed one). */
export function gameOf(
  c: Pick<FinishCtx, 'postDay' | 'score' | 'view'>,
): ProfileGame {
  const won = c.view.status === 'won'
  return {
    day: c.postDay,
    score: Math.max(0, Math.round(Number.isFinite(c.score) ? c.score : 0)),
    won,
    perfect: won && c.view.strikes === 0,
  }
}

/** Adds one game to a profile. `newBest` is true only when an earlier best was beaten. */
export function applyGame(
  p: StoredProfile,
  g: ProfileGame,
  name: string | null,
): {next: StoredProfile; newBest: boolean} {
  const isBest = p.best === null || g.score > p.best
  const next: StoredProfile = {
    ...p,
    name: name || p.name,
    played: p.played + 1,
    wins: p.wins + (g.won ? 1 : 0),
    perfect: p.perfect + (g.perfect ? 1 : 0),
    scoreSum: p.scoreSum + g.score,
    best: isBest ? g.score : p.best,
    bestDay: isBest ? g.day : p.bestDay,
    since: p.since === null ? g.day : Math.min(p.since, g.day),
    last: p.last === null ? g.day : Math.max(p.last, g.day),
  }
  return {next, newBest: isBest && p.best !== null && p.played > 0}
}

/** Public card view of a profile. */
export function toCardView(
  p: StoredProfile,
  username: string,
  streak: Pick<StreakView, 'current' | 'best'>,
): ProfileCardView {
  const played = p.played
  return {
    username,
    played,
    wins: p.wins,
    winRate: played > 0 ? Math.round((p.wins / played) * 100) : 0,
    bestScore: played > 0 ? p.best : null,
    bestScoreDay: played > 0 ? p.bestDay : null,
    averageScore: played > 0 ? Math.round((p.scoreSum / played) * 10) / 10 : 0,
    perfect: p.perfect,
    currentStreak: Math.max(0, streak.current),
    bestStreak: Math.max(0, streak.best, streak.current),
    memberSinceDay: played > 0 ? p.since : null,
    lastPlayedDay: played > 0 ? p.last : null,
  }
}

/** True when other players may see this profile. */
export const isListed = (p: StoredProfile | null): boolean =>
  !!p && p.played > 0 && !p.hidden

/**
 * True when a username contains a blocked term (core moderation filter). Separators become
 * spaces and digits are dropped first so ordinary names never trip the PII checks.
 */
export function profileUsernameBlocked(name: string): boolean {
  const words = name
    .replace(/[_-]+/g, ' ')
    .replace(/[0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!words) return false
  for (const v of new Set([words, words.replace(/ /g, '')])) {
    const r = filterAnswer(v, 40)
    if (!r.ok && r.code === 'blocked') return true
  }
  return false
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`profile-card: expire ${key} failed`, err)
  }
}

async function readProfile(userId: string): Promise<StoredProfile | null> {
  return parseProfile(await redis.get(PK.record(userId)))
}

async function rateLimited(
  kind: 'lookup' | 'toggle',
  userId: string,
  max: number,
): Promise<boolean> {
  const key = PK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

/**
 * Records a game once per post: WATCHes the record and the day guard, writes both in one
 * MULTI. Returns null when this post was already recorded.
 */
export async function recordGame(
  userId: string,
  username: string | null,
  g: ProfileGame,
): Promise<ProfileFinishExtras | null> {
  const key = PK.record(userId)
  const daysKey = PK.days(userId)
  const field = String(g.day)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>>
    try {
      tx = await redis.watch(key, daysKey)
    } catch (err) {
      // No transaction slot: the hSetNX guard alone keeps it once-per-post.
      console.error('profile-card: watch failed; using guard-then-set', err)
      if (!(await redis.hSetNX(daysKey, field, String(g.score)))) return null
      const prev = (await readProfile(userId)) ?? emptyProfile()
      const {next, newBest} = applyGame(prev, g, username)
      await redis.set(key, JSON.stringify(next))
      return {played: next.played, newBest}
    }
    try {
      if ((await redis.hGet(daysKey, field)) !== undefined) {
        await tx.unwatch()
        return null
      }
      const prev = (await readProfile(userId)) ?? emptyProfile()
      const {next, newBest} = applyGame(prev, g, username)
      await tx.multi()
      await tx.hSetNX(daysKey, field, String(g.score))
      await tx.set(key, JSON.stringify(next))
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) {
        return {played: next.played, newBest}
      }
    } catch (err) {
      console.error('profile-card: record transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('profile-card: discard failed', discardErr)
      }
    }
  }
  throw Error('profile-card: could not record game (contention)')
}

/** Keeps the once-per-post guard bounded: drops the oldest days past MAX_DAYS. */
async function trimDays(userId: string): Promise<void> {
  const key = PK.days(userId)
  const n = await redis.hLen(key)
  if (n <= MAX_DAYS) return
  const days = Object.keys(await redis.hGetAll(key))
    .map(d => Number.parseInt(d, 10))
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
  const drop = days.slice(0, days.length - MAX_DAYS).map(String)
  if (drop.length > 0) await redis.hDel(key, drop)
}

/** Compare-and-set update of the record (visibility toggle). */
async function updateProfile(
  userId: string,
  fn: (p: StoredProfile) => StoredProfile,
): Promise<StoredProfile> {
  const key = PK.record(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>>
    try {
      tx = await redis.watch(key)
    } catch (err) {
      console.error('profile-card: watch failed; using plain set', err)
      const next = fn((await readProfile(userId)) ?? emptyProfile())
      await redis.set(key, JSON.stringify(next))
      return next
    }
    try {
      const next = fn((await readProfile(userId)) ?? emptyProfile())
      await tx.multi()
      await tx.set(key, JSON.stringify(next))
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) return next
    } catch (err) {
      console.error('profile-card: update transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('profile-card: discard failed', discardErr)
      }
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another change. Please try again.',
  )
}

/** Points the username index at this player (only for real, valid usernames). */
async function indexName(
  userId: string,
  username: string | null,
): Promise<void> {
  if (!username || parseProfileUsername(username) !== username) return
  const key = PK.name(username.toLowerCase())
  await redis.set(key, userId)
  await expireSafe(key)
}

async function touchAll(
  userId: string,
  username: string | null,
): Promise<void> {
  await Promise.all([
    expireSafe(PK.record(userId)),
    expireSafe(PK.days(userId)),
    indexName(userId, username).catch(err =>
      console.error('profile-card: name index failed', err),
    ),
  ])
}

// ------------------------------------------------------------------ routes

async function cardFor(
  userId: string,
  p: StoredProfile,
  username: string,
  currentDay: number,
): Promise<ProfileCardView> {
  let streak: Pick<StreakView, 'current' | 'best'> = {current: 0, best: 0}
  try {
    streak = await getStreak(userId, currentDay)
  } catch (err) {
    console.error('profile-card: streak read failed', err)
  }
  return toCardView(p, username, streak)
}

registerRoute('api/f/profile-card/me', 'GET', async req => {
  const userId = requireUser(req, 'see profiles')
  const p = (await readProfile(userId)) ?? emptyProfile(req.username ?? '')
  const name = req.username || p.name || 'You'
  const rsp: ProfileMeRsp = {
    card: await cardFor(userId, p, name, req.currentDay),
    hidden: p.hidden,
    listed: isListed(p),
    currentDay: req.currentDay,
  }
  return rsp
})

const notListed = () =>
  new FeatureError(
    404,
    'not_found',
    'No public profile for that player. They may not have played yet, or keep their card private.',
  )

registerRoute('api/f/profile-card/lookup', 'GET', async req => {
  const userId = requireUser(req, 'see profiles')
  const raw = req.query.get('username') ?? ''
  if (!raw.trim()) {
    throw new FeatureError(400, 'empty', 'Type a username first.')
  }
  if (raw.length > PROFILE_LOOKUP_MAX_INPUT) {
    throw new FeatureError(400, 'too_long', 'That username is too long.')
  }
  const name = parseProfileUsername(raw)
  if (!name) {
    throw new FeatureError(
      400,
      'empty',
      'That is not a Reddit username (3 to 20 letters, digits, _ or -).',
    )
  }
  if (profileUsernameBlocked(name)) {
    throw new FeatureError(400, 'blocked', "That username can't be looked up.")
  }
  if (await rateLimited('lookup', userId, LOOKUPS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many lookups. Try again in a minute.',
    )
  }
  const isYou =
    !!req.username && req.username.toLowerCase() === name.toLowerCase()
  const targetId = isYou ? userId : await redis.get(PK.name(name.toLowerCase()))
  if (!targetId) throw notListed()
  const p = await readProfile(targetId)
  if (!p || p.played < 1) throw notListed()
  if (!isYou && p.hidden) throw notListed()
  const display = isYou ? (req.username ?? name) : p.name || name
  const rsp: ProfileLookupRsp = {
    card: await cardFor(targetId, p, display, req.currentDay),
    isYou,
    currentDay: req.currentDay,
  }
  return rsp
})

registerRoute('api/f/profile-card/visibility', 'POST', async req => {
  const userId = requireUser(req, 'see profiles')
  const hidden = req.body.hidden
  if (typeof hidden !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Choose whether to hide your card.')
  }
  if (await rateLimited('toggle', userId, TOGGLES_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many changes. Try again in a minute.',
    )
  }
  const next = await updateProfile(userId, p => ({
    ...p,
    name: req.username || p.name,
    hidden,
  }))
  await touchAll(userId, next.played > 0 ? req.username : null)
  const rsp: ProfileVisibilityRsp = {
    hidden: next.hidden,
    listed: isListed(next),
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  try {
    const out = await recordGame(c.userId, c.username, gameOf(c))
    if (!out) return undefined
    await touchAll(c.userId, c.username)
    await trimDays(c.userId).catch(err =>
      console.error('profile-card: trim failed', err),
    )
    return out
  } catch (err) {
    console.error(
      `profile-card: finish failed; ${err instanceof Error ? err.stack : err}`,
    )
    return undefined
  }
})

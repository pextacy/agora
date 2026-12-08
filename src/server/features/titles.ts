// Feature "titles": earned honorifics (Philosopher, Oracle, Marathoner, Early Bird...) evaluated
// from the feature's own counters in onFinish / onAnswerAccepted (and streak titles on state
// load, so a streak earned before the feature existed still counts). A citizen equips one
// earned title; the client shows it on the results card and in a hub panel.
//
// Per-user data lives in one small hash on the user-data TTL:
//   t:<title> = "<day>|<epochMs>"   earned title
//   n:<title> = "1"                 earned but not yet announced by a client (toast)
//   eq        = <title>             equipped title
//   games / perfect / flawless / answers / early / bestScore / streak   counters
// Counting is deduplicated per post (finish) and per day (answer) with NX marker keys.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  type EquipRsp,
  isTitleId,
  TITLE_RULES,
  TITLES,
  type TitleCounter,
  type TitleCounts,
  type TitleEntry,
  type TitleId,
  type TitlesExtras,
  type TitlesRsp,
  type TitlesSeenRsp,
  type TitleUnlock,
} from '../../shared/features/titles.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  type Json,
  onAnswerAccepted,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {getStreak} from '../scores.ts'
import {requireUser} from './util.ts'

const ID = 'titles'
const P = `agora:f:${ID}`

export const TK = {
  /** hash: per-user titles, unseen markers, equipped title and counters (see header). */
  user: (userId: string) => `${P}:u:${userId}`,
  /** string NX: this user's finish of `postDay` was counted. TTL userDataTtlSeconds. */
  finished: (postDay: number, userId: string) =>
    `${P}:fin:${postDay}:${userId}`,
  /** string NX: this user's answer on `day` was counted. TTL userDataTtlSeconds. */
  answered: (day: number, userId: string) => `${P}:ans:${day}:${userId}`,
  /** counter with TTL: write rate limit. */
  rate: (userId: string, minute: number) => `${P}:rl:${userId}:${minute}`,
} as const

const COUNTERS: readonly TitleCounter[] = [
  'games',
  'perfect',
  'flawless',
  'streak',
  'answers',
  'early',
  'bestScore',
]
const MAX_TX_ATTEMPTS = 3

type UserHash = Record<string, string>

// ------------------------------------------------------------------ pure helpers

/** Counters stored in the user hash; `streak` is raised to `liveStreak` (core streak) when higher. */
export function countsOf(h: UserHash | null, liveStreak = 0): TitleCounts {
  const out = {} as TitleCounts
  for (const c of COUNTERS) out[c] = toPosInt(h?.[c])
  const live = Number.isFinite(liveStreak)
    ? Math.max(0, Math.floor(liveStreak))
    : 0
  out.streak = Math.max(out.streak, live)
  return out
}

export function parseUnlock(
  id: TitleId,
  raw: string | undefined,
): TitleUnlock | null {
  if (!raw) return null
  const [d, t] = raw.split('|')
  return {id, day: toPosInt(d), at: toPosInt(t)}
}

export function earnedOf(h: UserHash | null): Map<TitleId, TitleUnlock> {
  const out = new Map<TitleId, TitleUnlock>()
  if (!h) return out
  for (const t of TITLES) {
    const u = parseUnlock(t.id, h[`t:${t.id}`])
    if (u) out.set(t.id, u)
  }
  return out
}

export function unseenOf(h: UserHash | null): TitleUnlock[] {
  if (!h) return []
  const earned = earnedOf(h)
  const out: TitleUnlock[] = []
  for (const t of TITLES) {
    if (h[`n:${t.id}`] === undefined) continue
    const u = earned.get(t.id)
    if (u) out.push(u)
  }
  return out.sort((a, b) => a.at - b.at)
}

/** Equipped title, only if it is a known title the user has earned. */
export function equippedOf(h: UserHash | null): TitleId | null {
  const eq = h?.eq
  if (!isTitleId(eq)) return null
  return h?.[`t:${eq}`] !== undefined ? eq : null
}

/** Pure: titles whose goal the counters meet and that are not earned yet. */
export function qualifyingTitles(
  counts: TitleCounts,
  earned: ReadonlySet<TitleId> | ReadonlyMap<TitleId, unknown>,
): TitleId[] {
  return TITLES.filter(
    t => counts[t.counter] >= t.goal && !earned.has(t.id),
  ).map(t => t.id)
}

/** Closest locked title by progress fraction (ties: list order), or null when all are earned. */
export function nextTitle(
  counts: TitleCounts,
  earned: ReadonlyMap<TitleId, unknown>,
): TitlesExtras['next'] {
  let best: TitlesExtras['next'] = null
  let bestFrac = -1
  for (const t of TITLES) {
    if (earned.has(t.id)) continue
    const progress = Math.min(t.goal, counts[t.counter])
    const frac = progress / t.goal
    if (frac > bestFrac) {
      bestFrac = frac
      best = {id: t.id, progress, goal: t.goal}
    }
  }
  return best
}

/** Every visible tile found (a cleared board). */
export function isPerfect(v: Pick<GuessView, 'status' | 'tiles'>): boolean {
  return v.status === 'won' && v.tiles.length > 0 && v.tiles.every(t => t.found)
}

/** A perfect board without a single strike. */
export function isFlawless(
  v: Pick<GuessView, 'status' | 'tiles' | 'strikes'>,
): boolean {
  return isPerfect(v) && v.strikes === 0
}

/** True when an answer at `now` falls in the first-hour window of a day that started at `startedAt`. */
export function isEarlyAnswer(startedAt: number, now: number): boolean {
  return (
    startedAt > 0 &&
    now >= startedAt &&
    now - startedAt <= TITLE_RULES.earlyBirdWindowMs
  )
}

/** Extras for a user hash; `liveStreak` is the current (not best) streak. */
export function extrasOf(h: UserHash | null, liveStreak = 0): TitlesExtras {
  if (!h) {
    return {
      loggedIn: false,
      equipped: null,
      earned: 0,
      total: TITLES.length,
      newly: [],
      next: null,
    }
  }
  const earned = earnedOf(h)
  return {
    loggedIn: true,
    equipped: equippedOf(h),
    earned: earned.size,
    total: TITLES.length,
    newly: unseenOf(h),
    // Locked streak titles show the live streak (a broken streak starts over).
    next: nextTitle(
      {...countsOf(h), streak: Math.max(0, Math.floor(liveStreak) || 0)},
      earned,
    ),
  }
}

const asJson = (x: TitlesExtras): Json => x as unknown as Json

// ------------------------------------------------------------------ storage helpers

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`titles: expire ${key} failed`, err)
  }
}

/** NX marker so one post / day is counted once. True when this call claimed it. */
async function claim(key: string, now: number): Promise<boolean> {
  const ok = await redis.set(key, '1', {
    nx: true,
    expiration: new Date(now + userDataTtlSeconds * 1000),
  })
  return !!ok
}

/**
 * Raises a numeric hash field to `value` if it is higher (WATCH/MULTI/EXEC so concurrent
 * finishes never lower it). Best effort: gives up after a few collisions.
 */
export async function raiseMax(
  key: string,
  field: string,
  value: number,
): Promise<number> {
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>>
    try {
      tx = await redis.watch(key)
    } catch (err) {
      console.error('titles: watch failed; using compare-then-set', err)
      const cur = toPosInt(await redis.hGet(key, field))
      if (value > cur) await redis.hSet(key, {[field]: String(value)})
      return Math.max(cur, value)
    }
    try {
      const cur = toPosInt(await redis.hGet(key, field))
      if (value <= cur) {
        await tx.unwatch()
        return cur
      }
      await tx.multi()
      await tx.hSet(key, {[field]: String(value)})
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) return value
    } catch (err) {
      console.error('titles: raiseMax transaction failed', err)
      try {
        await tx.discard()
      } catch {
        // already closed
      }
    }
  }
  return toPosInt(await redis.hGet(key, field))
}

/** Awards titles not yet earned (hSetNX makes concurrent awards safe). Returns the new ones. */
export async function award(
  userId: string,
  ids: readonly TitleId[],
  day: number,
  now: number,
): Promise<TitleId[]> {
  if (ids.length === 0) return []
  const key = TK.user(userId)
  const won: TitleId[] = []
  for (const id of new Set(ids)) {
    const added = await redis.hSetNX(key, `t:${id}`, `${day}|${now}`)
    if (added !== 1) continue
    won.push(id)
    await redis.hSet(key, {[`n:${id}`]: '1'})
  }
  await touch(key)
  if (won.length > 0) console.log(`titles: ${userId} earned ${won.join(',')}`)
  return won
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > TITLE_RULES.writesPerMinute
}

async function guardWrite(userId: string): Promise<void> {
  if (await rateLimited(userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return asJson(extrasOf(null))
  const key = TK.user(c.userId)
  let h = await redis.hGetAll(key)
  // Streak titles: the core streak (best ever) counts, including streaks from before titles.
  const streak = Math.max(c.streak.best, c.streak.current)
  const counts = countsOf(h, streak)
  const pending = qualifyingTitles(counts, earnedOf(h)).filter(
    id => TITLES.find(t => t.id === id)?.counter === 'streak',
  )
  if (pending.length > 0) {
    const won = await award(c.userId, pending, c.currentDay, Date.now())
    if (won.length > 0) h = await redis.hGetAll(key)
  }
  return asJson(extrasOf(h, c.streak.current))
})

onFinish(ID, async c => {
  const now = Date.now()
  const key = TK.user(c.userId)
  if (await claim(TK.finished(c.postDay, c.userId), now)) {
    await redis.hIncrBy(key, 'games', 1)
    if (isPerfect(c.view)) await redis.hIncrBy(key, 'perfect', 1)
    if (isFlawless(c.view)) await redis.hIncrBy(key, 'flawless', 1)
    const score = Number.isFinite(c.score)
      ? Math.max(0, Math.round(c.score))
      : 0
    if (score > 0) await raiseMax(key, 'bestScore', score)
  }
  const streak = Math.max(0, c.streak.current, c.streak.best)
  if (streak > 0) await raiseMax(key, 'streak', streak)
  const h = await redis.hGetAll(key)
  const ids = qualifyingTitles(countsOf(h, streak), earnedOf(h))
  const won = await award(c.userId, ids, c.currentDay, now)
  await touch(key)
  return asJson(
    extrasOf(won.length > 0 ? await redis.hGetAll(key) : h, c.streak.current),
  )
})

onAnswerAccepted(ID, async c => {
  const now = Date.now()
  if (!(await claim(TK.answered(c.postDay, c.userId), now))) return
  const key = TK.user(c.userId)
  await redis.hIncrBy(key, 'answers', 1)
  const meta = await getDayMeta(c.postDay)
  if (meta && isEarlyAnswer(meta.startedAt, now)) {
    await redis.hIncrBy(key, 'early', 1)
  }
  const h = await redis.hGetAll(key)
  await award(
    c.userId,
    qualifyingTitles(countsOf(h), earnedOf(h)),
    c.postDay,
    now,
  )
  await touch(key)
})

// ------------------------------------------------------------------ routes

registerRoute(`api/f/${ID}/me`, 'GET', async req => {
  if (!req.userId) {
    const zero = countsOf(null)
    const rsp: TitlesRsp = {
      loggedIn: false,
      equipped: null,
      titles: TITLES.map(t => ({
        id: t.id,
        earned: null,
        progress: 0,
        goal: t.goal,
      })),
      counts: zero,
      newly: [],
    }
    return rsp
  }
  const [h, streak] = await Promise.all([
    redis.hGetAll(TK.user(req.userId)),
    getStreak(req.userId, req.currentDay),
  ])
  const earned = earnedOf(h)
  const counts = countsOf(h)
  // Streak progress shows the live streak (a broken streak starts over).
  counts.streak = Math.max(0, streak.current)
  const titles: TitleEntry[] = TITLES.map(t => ({
    id: t.id,
    earned: earned.get(t.id) ?? null,
    progress: earned.has(t.id) ? t.goal : Math.min(t.goal, counts[t.counter]),
    goal: t.goal,
  }))
  const rsp: TitlesRsp = {
    loggedIn: true,
    equipped: equippedOf(h),
    titles,
    counts,
    newly: unseenOf(h),
  }
  return rsp
})

registerRoute(`api/f/${ID}/equip`, 'POST', async req => {
  const userId = requireUser(req, 'equip a title')
  const id = req.body.id
  if (id !== null && !isTitleId(id)) {
    throw new FeatureError(400, 'empty', 'Unknown title.')
  }
  await guardWrite(userId)
  const key = TK.user(userId)
  if (id === null) {
    await redis.hDel(key, ['eq'])
    const rsp: EquipRsp = {equipped: null}
    return rsp
  }
  if (!(await redis.hGet(key, `t:${id}`))) {
    throw new FeatureError(
      403,
      'blocked',
      'You have not earned that title yet.',
    )
  }
  await redis.hSet(key, {eq: id})
  await touch(key)
  const rsp: EquipRsp = {equipped: id}
  return rsp
})

registerRoute(`api/f/${ID}/seen`, 'POST', async req => {
  const userId = requireUser(req, 'keep titles')
  const ids = req.body.ids
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > TITLES.length) {
    throw new FeatureError(400, 'empty', 'Expected a list of title ids.')
  }
  const fields = new Set<string>()
  for (const id of ids) {
    if (!isTitleId(id)) throw new FeatureError(400, 'empty', 'Unknown title.')
    fields.add(`n:${id}`)
  }
  await guardWrite(userId)
  const cleared = await redis.hDel(TK.user(userId), [...fields])
  const rsp: TitlesSeenRsp = {ok: true, cleared}
  return rsp
})

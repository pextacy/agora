// Feature "higher-lower": practice mini-game on past boards. Two answers from archived boards are
// shown without their shares; the player picks the one with the bigger share. The run goes on
// until the first wrong pick and the longest run is kept as a personal best.
// Shares live only in the server-side session until the pick is made. Boards follow the
// time-attack rule (board day <= currentDay - 3), so nothing shown still earns leaderboard
// credit. Runs never touch K.guess, streaks or leaderboards.
//
// This module also exports the small practice helpers (past-board picking, seeded shuffles,
// compare-and-set JSON updates, rate limits) that the other past-board mini-games reuse.
import {redis} from '@devvit/web/server'
import type {StoredTile} from '../../cluster/types.ts'
import {
  type HigherLowerCard,
  HigherLowerEndpoint,
  type HigherLowerMeRsp,
  type HigherLowerPickRsp,
  type HigherLowerRound,
  type HigherLowerStartRsp,
  higherSide,
} from '../../shared/features/higher-lower.ts'
import {newestTimeAttackDay} from '../../shared/features/time-attack.ts'
import {fnv1a} from '../../shared/util.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {visibleTiles} from '../guess.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {isSessionId, newSessionId} from './time-attack.ts'

const ID = 'higher-lower'
/** A run outlives idle play for this long, then expires. */
export const SESSION_TTL_SECONDS = 30 * 60
export const STARTS_PER_MINUTE = 12
export const PICKS_PER_MINUTE = 90
export const READS_PER_MINUTE = 60
/** Recent answers remembered per run so a pair does not come back soon. */
export const RECENT_MAX = 24
/** Boards loaded to build one pair. */
const BOARDS_PER_PAIR = 4
const MAX_TX_ATTEMPTS = 4

export const HLK = {
  /** string: JSON HlSession, the player's current run. TTL SESSION_TTL_SECONDS. */
  session: (userId: string) => `agora:f:higher-lower:session:${userId}`,
  /** string: JSON HlStats. TTL userDataTtlSeconds. */
  stats: (userId: string) => `agora:f:higher-lower:stats:${userId}`,
  /** string counter with TTL: per-minute bucket. */
  rate: (kind: string, userId: string, minute: number) =>
    `agora:f:higher-lower:rl:${kind}:${userId}:${minute}`,
}

/** A card with its hidden share, as stored server-side. */
export type HlCard = HigherLowerCard & {key: string; share: number}

export type HlSession = {
  id: string
  streak: number
  a: HlCard
  b: HlCard
  /** "day:key" of recent answers. */
  recent: string[]
  over: boolean
}

export type HlStats = {best: number; played: number}

// ------------------------------------------------------------------ shared practice helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)

/** Pure: a small deterministic PRNG (mulberry32) returning [0, 1). */
export function seededRandom(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Pure: 32-bit FNV-1a hash of a string, for seeds. */
export {fnv1a as hashSeed}

/** Pure: a shuffled copy (Fisher-Yates). */
export function shuffled<T>(
  items: readonly T[],
  rand: () => number = Math.random,
): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.floor(rand() * (i + 1)))
    const tmp = out[i] as T
    out[i] = out[j] as T
    out[j] = tmp
  }
  return out
}

/** Newest board day the past-board mini-games may use (same rule as time attack). */
export function newestPracticeDay(currentDay: number): number {
  return newestTimeAttackDay(currentDay)
}

/** Board days scanned newest-first when random picks were not enough. */
const SCAN_BUDGET = 40

/**
 * Up to `count` distinct past boards with at least `minTiles` visible tiles, in random order.
 * Days in `exclude` are skipped. Random picks first, then a bounded newest-first scan.
 */
export async function loadPastBoards(
  currentDay: number,
  count: number,
  minTiles: number,
  exclude: readonly number[] = [],
  rand: () => number = Math.random,
): Promise<StoredBoard[]> {
  const newest = newestPracticeDay(currentDay)
  if (newest < 0 || count <= 0) return []
  const skip = new Set(exclude)
  const tried = new Set<number>()
  const out: StoredBoard[] = []
  const ok = (b: StoredBoard | null): b is StoredBoard =>
    b !== null && visibleTiles(b).length >= minTiles
  const tryDays = async (days: number[]) => {
    const fresh = days.filter(d => !tried.has(d) && !skip.has(d))
    for (const d of fresh) tried.add(d)
    const boards = await Promise.all(fresh.map(d => getBoard(d)))
    for (const b of boards) if (ok(b) && out.length < count) out.push(b)
  }
  const randomPicks: number[] = []
  for (let i = 0; i < count * 3 && randomPicks.length < count * 2; i++) {
    const d = Math.min(newest, Math.floor(rand() * (newest + 1)))
    if (!randomPicks.includes(d)) randomPicks.push(d)
  }
  await tryDays(randomPicks)
  const floor = Math.max(0, newest - SCAN_BUDGET + 1)
  for (let d = newest; d >= floor && out.length < count; d -= 8) {
    const batch: number[] = []
    for (let x = d; x > d - 8 && x >= floor; x--) batch.push(x)
    await tryDays(batch)
  }
  return shuffled(out, rand)
}

/** Per-minute rate limit for one feature action. */
export async function practiceRateLimit(
  feature: string,
  kind: string,
  userId: string,
  max: number,
): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const key = `agora:f:${feature}:rl:${kind}:${userId}:${minute}`
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > max) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Slow down a little. Try again in a minute.',
    )
  }
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`practice: expire ${key} failed`, err)
  }
}

/** Compare-and-set of a string key (WATCH/MULTI/EXEC); false when it changed meanwhile. */
export async function casSet(
  key: string,
  before: string | null | undefined,
  next: string,
  ttlSeconds: number,
): Promise<boolean> {
  const prev = before ?? undefined
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('practice: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    await redis.set(key, next)
    await expireSafe(key, ttlSeconds)
    return true
  }
  try {
    if (((await redis.get(key)) ?? undefined) !== prev) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next)
    const out: unknown[] | null = await tx.exec()
    const ok = Array.isArray(out) && out.length > 0
    if (ok) await expireSafe(key, ttlSeconds)
    return ok
  } catch (err) {
    console.error('practice: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('practice: discard failed', discardErr)
    }
    return false
  }
}

export const busyError = () =>
  new FeatureError(
    429,
    'rate_limited',
    'That collided with another action. Please try again.',
  )

/** Read-modify-write of a JSON value with retries; returns the value before and after. */
export async function updateJson<T>(
  key: string,
  parse: (raw: string | undefined | null) => T,
  fn: (prev: T) => T,
  ttlSeconds: number,
): Promise<{prev: T; next: T}> {
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const prev = parse(before)
    const next = fn(prev)
    if (await casSet(key, before, JSON.stringify(next), ttlSeconds)) {
      return {prev, next}
    }
  }
  throw busyError()
}

/** Pure: a JSON object from Redis, or null. */
export function parseObject(
  raw: string | null | undefined,
): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function requireLogin(req: FeatureReq, what: string): string {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', `Log in to play ${what}.`)
  }
  return req.userId
}

export function requireSession(v: unknown): string {
  if (!isSessionId(v)) {
    throw new FeatureError(400, 'not_found', 'That run was not found.')
  }
  return v
}

export const runOver = () =>
  new FeatureError(
    404,
    'not_found',
    'That run has ended. Start a new one from the menu.',
  )

export const noBoards = () =>
  new FeatureError(
    404,
    'no_board',
    'There are not enough past boards yet. Check back in a few days.',
  )

// ------------------------------------------------------------------ higher-lower pure helpers

function parseCard(v: unknown): HlCard | null {
  if (!v || typeof v !== 'object') return null
  const c = v as Record<string, unknown>
  if (
    typeof c.label !== 'string' ||
    typeof c.prompt !== 'string' ||
    typeof c.key !== 'string' ||
    !isInt(c.day) ||
    typeof c.share !== 'number' ||
    !Number.isFinite(c.share)
  ) {
    return null
  }
  return {
    label: c.label,
    prompt: c.prompt,
    key: c.key,
    day: c.day,
    share: c.share,
  }
}

/** Pure: HlSession from Redis JSON, or null when missing/corrupt. */
export function parseHlSession(
  raw: string | null | undefined,
): HlSession | null {
  const v = parseObject(raw)
  if (!v || !isSessionId(v.id) || !isInt(v.streak) || v.streak < 0) return null
  const a = parseCard(v.a)
  const b = parseCard(v.b)
  if (!a || !b) return null
  return {
    id: v.id,
    streak: v.streak,
    a,
    b,
    recent: Array.isArray(v.recent)
      ? v.recent
          .filter((x): x is string => typeof x === 'string')
          .slice(-RECENT_MAX)
      : [],
    over: v.over === true,
  }
}

/** Pure: HlStats from Redis JSON (zeros when missing/corrupt). */
export function parseHlStats(raw: string | null | undefined): HlStats {
  const v = parseObject(raw)
  return {
    best: v && isInt(v.best) && v.best > 0 ? v.best : 0,
    played: v && isInt(v.played) && v.played > 0 ? v.played : 0,
  }
}

const cardId = (c: {day: number; key: string}) => `${c.day}:${c.key}`

function toCard(board: StoredBoard, t: StoredTile): HlCard {
  return {
    label: t.label,
    prompt: board.prompt,
    key: t.key,
    day: board.day,
    share: t.share,
  }
}

/**
 * Pure: two answers with different shares from `boards`, avoiding `recent` when possible.
 * Prefers answers from two different boards. Null when no such pair exists.
 */
export function pickPair(
  boards: readonly StoredBoard[],
  recent: readonly string[],
  rand: () => number = Math.random,
): {a: HlCard; b: HlCard} | null {
  const all = boards.flatMap(b => visibleTiles(b).map(t => toCard(b, t)))
  const seen = new Set(recent)
  const fresh = shuffled(
    all.filter(c => !seen.has(cardId(c))),
    rand,
  )
  const any = shuffled(all, rand)
  // The first card is fresh when possible; the second prefers fresh, then another board.
  for (const a of [...fresh, ...any]) {
    const fits = (c: HlCard) => c.share !== a.share && cardId(c) !== cardId(a)
    const b =
      fresh.find(c => fits(c) && c.day !== a.day) ??
      fresh.find(fits) ??
      any.find(c => fits(c) && c.day !== a.day) ??
      any.find(fits)
    if (b) return rand() < 0.5 ? {a, b} : {a: b, b: a}
  }
  return null
}

export function publicCard(c: HlCard): HigherLowerCard {
  return {label: c.label, prompt: c.prompt, day: c.day}
}

export function publicRound(s: Pick<HlSession, 'a' | 'b'>): HigherLowerRound {
  return {a: publicCard(s.a), b: publicCard(s.b)}
}

// ------------------------------------------------------------------ routes

async function newPair(
  currentDay: number,
  recent: readonly string[],
): Promise<{a: HlCard; b: HlCard} | null> {
  const boards = await loadPastBoards(currentDay, BOARDS_PER_PAIR, 2)
  return pickPair(boards, recent)
}

async function meRoute(req: FeatureReq): Promise<HigherLowerMeRsp> {
  const available = newestPracticeDay(req.currentDay) >= 0
  if (!req.userId) return {signedIn: false, available, best: 0, played: 0}
  await practiceRateLimit(ID, 'read', req.userId, READS_PER_MINUTE)
  const stats = parseHlStats(await redis.get(HLK.stats(req.userId)))
  return {signedIn: true, available, ...stats}
}

async function startRoute(req: FeatureReq): Promise<HigherLowerStartRsp> {
  const userId = requireLogin(req, 'higher or lower')
  await practiceRateLimit(ID, 'start', userId, STARTS_PER_MINUTE)
  const pair = await newPair(req.currentDay, [])
  if (!pair) throw noBoards()
  const s: HlSession = {
    id: newSessionId(),
    streak: 0,
    a: pair.a,
    b: pair.b,
    recent: [cardId(pair.a), cardId(pair.b)],
    over: false,
  }
  const key = HLK.session(userId)
  // A run left unfinished (app closed, Start pressed again) still counts for best and played.
  const old = parseHlSession(await redis.get(key))
  let stats = parseHlStats(await redis.get(HLK.stats(userId)))
  if (old && !old.over && old.streak > 0) {
    stats = (
      await updateJson(
        HLK.stats(userId),
        parseHlStats,
        p => ({best: Math.max(p.best, old.streak), played: p.played + 1}),
        userDataTtlSeconds,
      )
    ).next
  }
  await redis.set(key, JSON.stringify(s))
  await expireSafe(key, SESSION_TTL_SECONDS)
  return {sessionId: s.id, round: publicRound(s), streak: 0, best: stats.best}
}

async function pickRoute(req: FeatureReq): Promise<HigherLowerPickRsp> {
  const userId = requireLogin(req, 'higher or lower')
  const sessionId = requireSession(req.body.sessionId)
  const pick = req.body.pick
  if (pick !== 'a' && pick !== 'b') {
    throw new FeatureError(400, 'empty', 'Pick one of the two answers.')
  }
  await practiceRateLimit(ID, 'pick', userId, PICKS_PER_MINUTE)
  const key = HLK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const s = parseHlSession(before)
    if (!s || !before || s.id !== sessionId || s.over) throw runOver()
    // A retried or doubled pick names the round it was made on; never apply it to the next pair.
    const round = req.body.round
    if (typeof round === 'number' && round !== s.streak) {
      throw new FeatureError(409, 'game_over', 'That pick was already counted.')
    }
    const correct = higherSide(s.a.share, s.b.share) === pick
    const shares = {a: s.a.share, b: s.b.share}
    const streak = correct ? s.streak + 1 : s.streak
    const pair = correct ? await newPair(req.currentDay, s.recent) : null
    // No pair left to show ends the run as if it were lost, keeping the streak.
    const over = !pair
    const next: HlSession = pair
      ? {
          ...s,
          streak,
          a: pair.a,
          b: pair.b,
          recent: [...s.recent, cardId(pair.a), cardId(pair.b)].slice(
            -RECENT_MAX,
          ),
        }
      : {...s, streak, over: true}
    if (!(await casSet(key, before, JSON.stringify(next), SESSION_TTL_SECONDS)))
      continue
    if (!over) {
      const stats = parseHlStats(await redis.get(HLK.stats(userId)))
      return {
        correct,
        shares,
        streak,
        done: false,
        best: Math.max(stats.best, streak),
        newBest: false,
        next: publicRound(next),
      }
    }
    const {prev, next: stats} = await updateJson(
      HLK.stats(userId),
      parseHlStats,
      p => ({best: Math.max(p.best, streak), played: p.played + 1}),
      userDataTtlSeconds,
    )
    return {
      correct,
      shares,
      streak,
      done: true,
      best: stats.best,
      newBest: streak > prev.best,
      next: null,
    }
  }
  throw busyError()
}

registerRoute(HigherLowerEndpoint.Me, 'GET', meRoute)
registerRoute(HigherLowerEndpoint.Start, 'POST', startRoute)
registerRoute(HigherLowerEndpoint.Pick, 'POST', pickRoute)

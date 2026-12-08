// Feature "rank-order": practice mini-game on past boards. Five answers of one past board are
// sent shuffled and without shares; the player submits an order and scores one point per answer
// in the right place (equal shares may swap). The shares sit in a server-side session until the
// order is submitted. Boards follow the time-attack age rule. Nothing here touches K.guess,
// streaks or leaderboards.
import {redis} from '@devvit/web/server'
import {
  isPermutation,
  RANK_ORDER_SIZE,
  RankOrderEndpoint,
  type RankOrderMeRsp,
  type RankOrderStartRsp,
  type RankOrderStats,
  type RankOrderSubmitRsp,
  rightPlaces,
} from '../../shared/features/rank-order.ts'
import {userDataTtlSeconds} from '../config.ts'
import {visibleTiles} from '../guess.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {
  busyError,
  casSet,
  loadPastBoards,
  newestPracticeDay,
  noBoards,
  parseObject,
  practiceRateLimit,
  requireLogin,
  requireSession,
  runOver,
  shuffled,
  updateJson,
} from './higher-lower.ts'
import {isSessionId, newSessionId} from './time-attack.ts'

const ID = 'rank-order'
export const SESSION_TTL_SECONDS = 30 * 60
export const STARTS_PER_MINUTE = 20
export const SUBMITS_PER_MINUTE = 30
export const READS_PER_MINUTE = 60
const MAX_TX_ATTEMPTS = 4

export const ROK = {
  /** string: JSON RoSession, the player's current round. TTL SESSION_TTL_SECONDS. */
  session: (userId: string) => `agora:f:rank-order:session:${userId}`,
  /** string: JSON RankOrderStats. TTL userDataTtlSeconds. */
  stats: (userId: string) => `agora:f:rank-order:stats:${userId}`,
}

export type RoSession = {
  id: string
  day: number
  prompt: string
  seeded: boolean
  /** Answers in the order they were shown. */
  tiles: {label: string; share: number}[]
  done: boolean
}

// ------------------------------------------------------------------ pure helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)

export function parseRoSession(
  raw: string | null | undefined,
): RoSession | null {
  const v = parseObject(raw)
  if (
    !v ||
    !isSessionId(v.id) ||
    !isInt(v.day) ||
    typeof v.prompt !== 'string' ||
    !Array.isArray(v.tiles)
  ) {
    return null
  }
  const tiles = (v.tiles as unknown[]).filter(
    (t): t is {label: string; share: number} =>
      !!t &&
      typeof t === 'object' &&
      typeof (t as {label?: unknown}).label === 'string' &&
      typeof (t as {share?: unknown}).share === 'number',
  )
  if (tiles.length !== RANK_ORDER_SIZE) return null
  return {
    id: v.id,
    day: v.day,
    prompt: v.prompt,
    seeded: v.seeded === true,
    tiles: tiles.map(t => ({label: t.label, share: t.share})),
    done: v.done === true,
  }
}

export function parseRoStats(raw: string | null | undefined): RankOrderStats {
  const v = parseObject(raw)
  const n = (x: unknown) => (isInt(x) && x > 0 ? x : 0)
  return {played: n(v?.played), perfect: n(v?.perfect), placed: n(v?.placed)}
}

/** Pure: RANK_ORDER_SIZE random answers of a board, shuffled. */
export function pickTiles(
  tiles: readonly {label: string; share: number}[],
  rand: () => number = Math.random,
): {label: string; share: number}[] {
  return shuffled(
    shuffled(tiles, rand)
      .slice(0, RANK_ORDER_SIZE)
      .map(t => ({label: t.label, share: t.share})),
    rand,
  )
}

/** Pure: the result of submitting `order` for a round. */
export function scoreRound(
  s: Pick<RoSession, 'tiles'>,
  order: readonly number[],
): Omit<RankOrderSubmitRsp, 'stats'> {
  const placed = order.map(i => s.tiles[i] as {label: string; share: number})
  const right = rightPlaces(placed.map(t => t.share))
  return {
    correct: right.filter(Boolean).length,
    total: placed.length,
    places: placed.map((t, i) => ({...t, right: right[i] === true})),
    answer: [...s.tiles].sort((a, b) => b.share - a.share),
  }
}

// ------------------------------------------------------------------ routes

async function meRoute(req: FeatureReq): Promise<RankOrderMeRsp> {
  const available = newestPracticeDay(req.currentDay) >= 0
  if (!req.userId) {
    return {signedIn: false, available, stats: parseRoStats(null)}
  }
  await practiceRateLimit(ID, 'read', req.userId, READS_PER_MINUTE)
  return {
    signedIn: true,
    available,
    stats: parseRoStats(await redis.get(ROK.stats(req.userId))),
  }
}

async function startRoute(req: FeatureReq): Promise<RankOrderStartRsp> {
  const userId = requireLogin(req, 'rank order')
  await practiceRateLimit(ID, 'start', userId, STARTS_PER_MINUTE)
  const prev = parseRoSession(await redis.get(ROK.session(userId)))
  const exclude = prev ? [prev.day] : []
  // Avoid the board just played when another one exists.
  const pick =
    (await loadPastBoards(req.currentDay, 1, RANK_ORDER_SIZE, exclude))[0] ??
    (await loadPastBoards(req.currentDay, 1, RANK_ORDER_SIZE))[0]
  if (!pick) throw noBoards()
  const s: RoSession = {
    id: newSessionId(),
    day: pick.day,
    prompt: pick.prompt,
    seeded: pick.seeded,
    tiles: pickTiles(visibleTiles(pick)),
    done: false,
  }
  const key = ROK.session(userId)
  await redis.set(key, JSON.stringify(s))
  await redis.expire(key, SESSION_TTL_SECONDS)
  return {
    sessionId: s.id,
    prompt: s.prompt,
    seeded: s.seeded,
    items: s.tiles.map(t => t.label),
  }
}

async function submitRoute(req: FeatureReq): Promise<RankOrderSubmitRsp> {
  const userId = requireLogin(req, 'rank order')
  const sessionId = requireSession(req.body.sessionId)
  const order = req.body.order
  if (!isPermutation(order, RANK_ORDER_SIZE)) {
    throw new FeatureError(400, 'empty', 'Put every answer in a place.')
  }
  await practiceRateLimit(ID, 'submit', userId, SUBMITS_PER_MINUTE)
  const key = ROK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const s = parseRoSession(before)
    if (!s || !before || s.id !== sessionId || s.done) throw runOver()
    if (
      !(await casSet(
        key,
        before,
        JSON.stringify({...s, done: true}),
        SESSION_TTL_SECONDS,
      ))
    ) {
      continue
    }
    const result = scoreRound(s, order)
    const {next: stats} = await updateJson(
      ROK.stats(userId),
      parseRoStats,
      p => ({
        played: p.played + 1,
        perfect: p.perfect + (result.correct === result.total ? 1 : 0),
        placed: p.placed + result.correct,
      }),
      userDataTtlSeconds,
    )
    return {...result, stats}
  }
  throw busyError()
}

registerRoute(RankOrderEndpoint.Me, 'GET', meRoute)
registerRoute(RankOrderEndpoint.Start, 'POST', startRoute)
registerRoute(RankOrderEndpoint.Submit, 'POST', submitRoute)

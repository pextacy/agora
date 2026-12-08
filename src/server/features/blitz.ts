// Feature "blitz": a 60-second practice round on one past board. The server builds a deck of
// real answers and plausible misses (that board's popular wrong guesses, then answers from other
// past boards that the core matcher says are not on this one), all shown in the same lower-case
// form so spelling gives nothing away. Items go to the client one at a time; whether an item
// is on the board is only sent after the player calls it. Boards follow the time-attack age
// rule. Nothing here touches K.guess, streaks or leaderboards.
import {redis} from '@devvit/web/server'
import {answerKey, matchGuess} from '../../cluster/index.ts'
import {
  BLITZ_DURATION_MS,
  BLITZ_GRACE_MS,
  BLITZ_REAL_MAX,
  type BlitzAnswerRsp,
  BlitzEndpoint,
  type BlitzEndReason,
  type BlitzItem,
  type BlitzMeRsp,
  type BlitzResult,
  type BlitzStartRsp,
  type BlitzStats,
} from '../../shared/features/blitz.ts'
import {normaliseMissText} from '../../shared/features/popular-misses.ts'
import {getBoard, type StoredBoard} from '../board.ts'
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
import {readTop, showable} from './popular-misses.ts'
import {isSessionId, newSessionId} from './time-attack.ts'

const ID = 'blitz'
export const SESSION_TTL_SECONDS = 15 * 60
export const STARTS_PER_MINUTE = 12
export const ANSWERS_PER_MINUTE = 150
export const READS_PER_MINUTE = 60
/** A board needs this many answers, and the deck this many misses, to be played. */
export const MIN_REAL = 3
export const MIN_DECOYS = 2
/** Other boards sampled for decoy answers. */
const DECOY_BOARDS = 4
/** Boards tried before giving up on finding enough decoys. */
const BOARD_TRIES = 3
const MAX_TX_ATTEMPTS = 4

export const BZK = {
  /** string: JSON BzSession, the player's current (or last) round. TTL SESSION_TTL_SECONDS. */
  session: (userId: string) => `agora:f:blitz:session:${userId}`,
  /** string: JSON BlitzStats. TTL userDataTtlSeconds. */
  stats: (userId: string) => `agora:f:blitz:stats:${userId}`,
}

export type DeckItem = {text: string; real: boolean}

export type BzSession = {
  id: string
  day: number
  startedAt: number
  endsAt: number
  deck: DeckItem[]
  /** Next item to answer. */
  index: number
  score: number
  wrong: number
  result: BlitzResult | null
}

// ------------------------------------------------------------------ pure helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)
const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

/**
 * Pure: a shuffled deck of the board's answers (at most BLITZ_REAL_MAX) and as many misses
 * from `candidates`. A candidate is dropped when the core matcher maps it to a tile, or when it
 * repeats another item. Everything is shown lower-case.
 */
export function buildDeck(
  board: StoredBoard,
  candidates: readonly string[],
  rand: () => number = Math.random,
): DeckItem[] {
  const tiles = visibleTiles(board)
  const real = shuffled(tiles, rand)
    .slice(0, BLITZ_REAL_MAX)
    .map(t => ({text: normaliseMissText(t.label), real: true}))
    .filter(i => i.text)
  const seen = new Set(tiles.map(t => t.key))
  const decoys: DeckItem[] = []
  for (const c of candidates) {
    if (decoys.length >= real.length) break
    const text = normaliseMissText(c)
    const key = answerKey(text)
    if (!text || !key || seen.has(key)) continue
    if (matchGuess(text, tiles) >= 0) continue
    seen.add(key)
    decoys.push({text, real: false})
  }
  return shuffled([...real, ...decoys], rand)
}

export function parseBzSession(
  raw: string | null | undefined,
): BzSession | null {
  const v = parseObject(raw)
  if (
    !v ||
    !isSessionId(v.id) ||
    !isInt(v.day) ||
    !isNum(v.startedAt) ||
    !isNum(v.endsAt) ||
    !Array.isArray(v.deck)
  ) {
    return null
  }
  const deck = (v.deck as unknown[]).filter(
    (d): d is DeckItem =>
      !!d &&
      typeof d === 'object' &&
      typeof (d as DeckItem).text === 'string' &&
      typeof (d as DeckItem).real === 'boolean',
  )
  const n = (x: unknown) => (isInt(x) && x > 0 ? x : 0)
  return {
    id: v.id,
    day: v.day,
    startedAt: v.startedAt,
    endsAt: v.endsAt,
    deck,
    index: Math.min(deck.length, n(v.index)),
    score: n(v.score),
    wrong: n(v.wrong),
    result:
      v.result && typeof v.result === 'object'
        ? (v.result as BlitzResult)
        : null,
  }
}

export function parseBzStats(raw: string | null | undefined): BlitzStats {
  const v = parseObject(raw)
  const n = (x: unknown) => (isInt(x) && x > 0 ? x : 0)
  return {best: n(v?.best), played: n(v?.played)}
}

export function itemAt(s: BzSession, i: number): BlitzItem | null {
  const d = s.deck[i]
  return d ? {index: i, text: d.text} : null
}

export function remainingMs(s: BzSession, now: number): number {
  return Math.max(0, Math.min(BLITZ_DURATION_MS, s.endsAt - now))
}

/** Pure: applies one call. Returns null when the item is not the one being asked. */
export function applyCall(
  s: BzSession,
  index: number,
  onBoard: boolean,
): {s: BzSession; right: boolean; truth: boolean} | null {
  const item = s.deck[s.index]
  if (!item || index !== s.index) return null
  const right = item.real === onBoard
  return {
    s: {
      ...s,
      index: s.index + 1,
      score: s.score + (right ? 1 : 0),
      wrong: s.wrong + (right ? 0 : 1),
    },
    right,
    truth: item.real,
  }
}

// ------------------------------------------------------------------ redis

async function decoyCandidates(
  board: StoredBoard,
  currentDay: number,
): Promise<string[]> {
  const out: string[] = []
  try {
    const top = await readTop(board.day, [], false)
    for (const e of top.entries) out.push(e.text)
  } catch (err) {
    console.error('blitz: reading popular misses failed', err)
  }
  const others = await loadPastBoards(currentDay, DECOY_BOARDS, 1, [board.day])
  const fromOthers = others.flatMap(b => visibleTiles(b).map(t => t.label))
  // Popular misses first (the most plausible), then other boards' answers in random order.
  return [...shuffled(out), ...shuffled(fromOthers)].filter(t =>
    showable(normaliseMissText(t)),
  )
}

async function saveStats(
  userId: string,
  score: number,
): Promise<{stats: BlitzStats; newBest: boolean}> {
  const {prev, next} = await updateJson(
    BZK.stats(userId),
    parseBzStats,
    p => ({best: Math.max(p.best, score), played: p.played + 1}),
    userDataTtlSeconds,
  )
  return {stats: next, newBest: score > prev.best}
}

/** Ends `s` once (compare-and-set) and records the stats; null if it changed meanwhile. */
async function finish(
  userId: string,
  before: string,
  s: BzSession,
  reason: BlitzEndReason,
): Promise<BlitzResult | null> {
  if (s.result) return s.result
  const board = await getBoard(s.day)
  const stats = parseBzStats(await redis.get(BZK.stats(userId)))
  const result: BlitzResult = {
    reason,
    score: s.score,
    wrong: s.wrong,
    answered: s.index,
    total: s.deck.length,
    prompt: board?.prompt ?? '',
    tiles: board
      ? visibleTiles(board).map(t => ({label: t.label, share: t.share}))
      : [],
    stats,
    newBest: false,
  }
  const key = BZK.session(userId)
  const claimed = JSON.stringify({...s, result})
  if (!(await casSet(key, before, claimed, SESSION_TTL_SECONDS))) return null
  if (s.index === 0) return result
  try {
    const saved = await saveStats(userId, s.score)
    const final = {...result, stats: saved.stats, newBest: saved.newBest}
    await casSet(
      key,
      claimed,
      JSON.stringify({...s, result: final}),
      SESSION_TTL_SECONDS,
    )
    return final
  } catch (err) {
    console.error('blitz: saving stats failed', err)
    return result
  }
}

// ------------------------------------------------------------------ routes

async function meRoute(req: FeatureReq): Promise<BlitzMeRsp> {
  const available = newestPracticeDay(req.currentDay) >= 0
  if (!req.userId)
    return {signedIn: false, available, stats: parseBzStats(null)}
  await practiceRateLimit(ID, 'read', req.userId, READS_PER_MINUTE)
  return {
    signedIn: true,
    available,
    stats: parseBzStats(await redis.get(BZK.stats(req.userId))),
  }
}

async function endStored(
  userId: string,
  sessionId: string | null,
  now: number,
): Promise<BlitzResult | null> {
  const key = BZK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const s = parseBzSession(before)
    if (!s || !before || (sessionId !== null && s.id !== sessionId)) return null
    if (s.result) return s.result
    const reason: BlitzEndReason =
      s.index >= s.deck.length ? 'deck' : now >= s.endsAt ? 'time' : 'quit'
    const r = await finish(userId, before, s, reason)
    if (r) return r
  }
  throw busyError()
}

async function startRoute(req: FeatureReq): Promise<BlitzStartRsp> {
  const userId = requireLogin(req, 'blitz')
  await practiceRateLimit(ID, 'start', userId, STARTS_PER_MINUTE)
  const boards = await loadPastBoards(req.currentDay, BOARD_TRIES, MIN_REAL)
  let picked: {board: StoredBoard; deck: DeckItem[]} | null = null
  for (const board of boards) {
    const deck = buildDeck(board, await decoyCandidates(board, req.currentDay))
    if (deck.filter(d => !d.real).length >= MIN_DECOYS) {
      picked = {board, deck}
      break
    }
  }
  if (!picked) throw noBoards()
  const now = Date.now()
  try {
    await endStored(userId, null, now)
  } catch (err) {
    console.error('blitz: closing the previous round failed', err)
  }
  const s: BzSession = {
    id: newSessionId(),
    day: picked.board.day,
    startedAt: now,
    endsAt: now + BLITZ_DURATION_MS,
    deck: picked.deck,
    index: 0,
    score: 0,
    wrong: 0,
    result: null,
  }
  const key = BZK.session(userId)
  await redis.set(key, JSON.stringify(s))
  await redis.expire(key, SESSION_TTL_SECONDS)
  return {
    sessionId: s.id,
    prompt: picked.board.prompt,
    seeded: picked.board.seeded,
    total: s.deck.length,
    item: itemAt(s, 0) as BlitzItem,
    durationMs: BLITZ_DURATION_MS,
    remainingMs: BLITZ_DURATION_MS,
    stats: parseBzStats(await redis.get(BZK.stats(userId))),
  }
}

async function answerRoute(req: FeatureReq): Promise<BlitzAnswerRsp> {
  const userId = requireLogin(req, 'blitz')
  const sessionId = requireSession(req.body.sessionId)
  const index = req.body.index
  const onBoard = req.body.onBoard
  if (!isInt(index) || index < 0 || typeof onBoard !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Pick on the board or not on it.')
  }
  await practiceRateLimit(ID, 'answer', userId, ANSWERS_PER_MINUTE)
  const key = BZK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const now = Date.now()
    const before = await redis.get(key)
    const s = parseBzSession(before)
    if (!s || !before || s.id !== sessionId) throw runOver()
    const expired = (r: BlitzResult): BlitzAnswerRsp => ({
      result: 'expired',
      wasOnBoard: null,
      score: r.score,
      wrong: r.wrong,
      remainingMs: 0,
      next: null,
      done: r,
    })
    if (s.result) return expired(s.result)
    if (now > s.endsAt + BLITZ_GRACE_MS) {
      const r = await finish(userId, before, s, 'time')
      if (r) return expired(r)
      continue
    }
    const applied = applyCall(s, index, onBoard)
    if (!applied) {
      throw new FeatureError(
        409,
        'game_over',
        'That card was already answered.',
      )
    }
    const next = applied.s
    const last = next.index >= next.deck.length || now >= s.endsAt
    if (!(await casSet(key, before, JSON.stringify(next), SESSION_TTL_SECONDS)))
      continue
    const base = {
      result: applied.right ? ('right' as const) : ('wrong' as const),
      wasOnBoard: applied.truth,
      score: next.score,
      wrong: next.wrong,
    }
    if (!last) {
      return {
        ...base,
        remainingMs: remainingMs(next, now),
        next: itemAt(next, next.index),
        done: null,
      }
    }
    const nextJson = JSON.stringify(next)
    const r =
      (await finish(
        userId,
        nextJson,
        next,
        next.index >= next.deck.length ? 'deck' : 'time',
      )) ?? (await endStored(userId, sessionId, now))
    return {...base, remainingMs: 0, next: null, done: r}
  }
  throw busyError()
}

async function endRoute(req: FeatureReq): Promise<BlitzResult> {
  const userId = requireLogin(req, 'blitz')
  const sessionId = requireSession(req.body.sessionId)
  await practiceRateLimit(ID, 'read', userId, READS_PER_MINUTE)
  const r = await endStored(userId, sessionId, Date.now())
  if (!r) throw runOver()
  return r
}

registerRoute(BlitzEndpoint.Me, 'GET', meRoute)
registerRoute(BlitzEndpoint.Start, 'POST', startRoute)
registerRoute(BlitzEndpoint.Answer, 'POST', answerRoute)
registerRoute(BlitzEndpoint.End, 'POST', endRoute)

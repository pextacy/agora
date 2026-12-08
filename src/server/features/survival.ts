// Feature "survival": practice run across random past boards with one shared pool of
// SURVIVAL_STRIKES strikes. Clearing a board (every visible answer found) moves on to another
// random past board; boards cleared is the score and the best run is kept. Every guess is matched
// on the server with the core matcher (cluster/match.ts); the client only gets a tile's label
// once it is found, when its board is cleared, or when the run ends. Boards follow the
// time-attack age rule. Nothing here touches K.guess, streaks or leaderboards.
import {redis} from '@devvit/web/server'
import {answerKey, isRepeatMiss, matchGuess} from '../../cluster/index.ts'
import {
  isBetterSurvival,
  SURVIVAL_GUESS_MAX,
  SURVIVAL_STRIKES,
  type SurvivalBoardView,
  SurvivalEndpoint,
  type SurvivalEndReason,
  type SurvivalGuessResult,
  type SurvivalGuessRsp,
  type SurvivalMeRsp,
  type SurvivalResult,
  type SurvivalStartRsp,
  type SurvivalStats,
} from '../../shared/features/survival.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {visibleTiles} from '../guess.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {filterGuess} from '../moderation.ts'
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
  updateJson,
} from './higher-lower.ts'
import {isSessionId, newSessionId} from './time-attack.ts'

const ID = 'survival'
export const SESSION_TTL_SECONDS = 60 * 60
export const STARTS_PER_MINUTE = 12
export const GUESSES_PER_MINUTE = 120
export const READS_PER_MINUTE = 60
/** A board needs this many visible answers to join a run. */
export const MIN_TILES = 3
/** Board days remembered per run so a cleared board does not come back. */
export const USED_MAX = 200
export const MISS_KEYS_MAX = 60
const RAW_GUESS_MAX = 200
const MAX_TX_ATTEMPTS = 4

export const SVK = {
  /** string: JSON SvSession, the player's current (or last) run. TTL SESSION_TTL_SECONDS. */
  session: (userId: string) => `agora:f:survival:session:${userId}`,
  /** string: JSON SurvivalStats. TTL userDataTtlSeconds. */
  stats: (userId: string) => `agora:f:survival:stats:${userId}`,
}

export type SvSession = {
  id: string
  /** Board day being played. */
  day: number
  found: string[]
  /** Missed answer keys on the current board (repeats are free). */
  missKeys: string[]
  strikesLeft: number
  cleared: number
  tilesFound: number
  guesses: number
  used: number[]
  result: SurvivalResult | null
}

// ------------------------------------------------------------------ pure helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)
const strs = (v: unknown, max: number) =>
  Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string').slice(-max)
    : []

export function parseSvSession(
  raw: string | null | undefined,
): SvSession | null {
  const v = parseObject(raw)
  if (!v || !isSessionId(v.id) || !isInt(v.day) || v.day < 0) return null
  const n = (x: unknown) => (isInt(x) && x > 0 ? x : 0)
  return {
    id: v.id,
    day: v.day,
    found: strs(v.found, 64),
    missKeys: strs(v.missKeys, MISS_KEYS_MAX),
    strikesLeft: Math.min(SURVIVAL_STRIKES, n(v.strikesLeft)),
    cleared: n(v.cleared),
    tilesFound: n(v.tilesFound),
    guesses: n(v.guesses),
    used: Array.isArray(v.used)
      ? v.used.filter((d): d is number => isInt(d)).slice(-USED_MAX)
      : [],
    result:
      v.result && typeof v.result === 'object'
        ? (v.result as SurvivalResult)
        : null,
  }
}

export function parseSvStats(raw: string | null | undefined): SurvivalStats {
  const v = parseObject(raw)
  const n = (x: unknown) => (isInt(x) && x > 0 ? x : 0)
  return {best: n(v?.best), bestTiles: n(v?.bestTiles), played: n(v?.played)}
}

/** Pure: the board as the player sees it; `reveal` shows every answer. */
export function boardView(
  board: StoredBoard,
  found: readonly string[],
  reveal: boolean,
): SurvivalBoardView {
  const set = new Set(found)
  return {
    day: board.day,
    prompt: board.prompt,
    seeded: board.seeded,
    tiles: visibleTiles(board).map((t, i) => {
      const isFound = set.has(t.key)
      const show = isFound || reveal
      return {
        rank: i + 1,
        label: show ? t.label : null,
        share: show ? t.share : null,
        found: isFound,
      }
    }),
  }
}

export function isBoardCleared(
  board: StoredBoard,
  found: readonly string[],
): boolean {
  const tiles = visibleTiles(board)
  const set = new Set(found)
  return tiles.length > 0 && tiles.every(t => set.has(t.key))
}

/**
 * Pure engine: one guess on the current board. Misses cost a strike from the shared pool;
 * an already found answer or a guess close to an earlier miss on this board is free.
 */
export function applySurvivalGuess(
  board: StoredBoard,
  s: SvSession,
  raw: string,
): {s: SvSession; result: SurvivalGuessResult} {
  const filtered = filterGuess(raw, SURVIVAL_GUESS_MAX)
  if (!filtered.ok) return {s, result: 'invalid'}
  const key = answerKey(filtered.clean)
  if (!key) return {s, result: 'invalid'}
  const tiles = visibleTiles(board)
  const tile = tiles[matchGuess(filtered.clean, tiles)]
  if (tile) {
    if (s.found.includes(tile.key)) return {s, result: 'repeat'}
    return {
      s: {
        ...s,
        found: [...s.found, tile.key],
        tilesFound: s.tilesFound + 1,
        guesses: s.guesses + 1,
      },
      result: 'hit',
    }
  }
  if (isRepeatMiss(filtered.clean, s.missKeys)) return {s, result: 'repeat'}
  return {
    s: {
      ...s,
      missKeys: [...s.missKeys, key].slice(-MISS_KEYS_MAX),
      strikesLeft: Math.max(0, s.strikesLeft - 1),
      guesses: s.guesses + 1,
    },
    result: 'miss',
  }
}

/** Pure: moves a run on to `next` after a clear. */
export function advance(s: SvSession, next: StoredBoard): SvSession {
  return {
    ...s,
    day: next.day,
    found: [],
    missKeys: [],
    cleared: s.cleared + 1,
    used: [...s.used, next.day].slice(-USED_MAX),
  }
}

// ------------------------------------------------------------------ redis

async function boardOf(day: number): Promise<StoredBoard> {
  const b = await getBoard(day)
  if (!b || visibleTiles(b).length === 0) throw runOver()
  return b
}

/** Records the run's stats; returns them and whether this run is the new best. */
async function saveStats(
  userId: string,
  s: SvSession,
): Promise<{stats: SurvivalStats; newBest: boolean}> {
  const run = {cleared: s.cleared, tiles: s.tilesFound}
  let newBest = false
  const {next} = await updateJson(
    SVK.stats(userId),
    parseSvStats,
    p => {
      newBest = isBetterSurvival(run, {cleared: p.best, tiles: p.bestTiles})
      return {
        best: newBest ? run.cleared : p.best,
        bestTiles: newBest ? run.tiles : p.bestTiles,
        played: p.played + 1,
      }
    },
    userDataTtlSeconds,
  )
  return {stats: next, newBest}
}

/**
 * Ends `s` (stored as `before`) with a compare-and-set, so the stats are counted once.
 * Null when the session changed meanwhile.
 */
async function finish(
  userId: string,
  before: string,
  s: SvSession,
  board: StoredBoard,
  reason: SurvivalEndReason,
): Promise<SurvivalResult | null> {
  if (s.result) return s.result
  const stats = parseSvStats(await redis.get(SVK.stats(userId)))
  const result: SurvivalResult = {
    reason,
    cleared: s.cleared,
    tilesFound: s.tilesFound,
    lastBoard: boardView(board, s.found, true),
    stats,
    newBest: false,
  }
  const key = SVK.session(userId)
  const claimed = JSON.stringify({...s, result})
  if (!(await casSet(key, before, claimed, SESSION_TTL_SECONDS))) return null
  // A run abandoned before any guess records nothing.
  if (s.guesses === 0) return result
  try {
    const saved = await saveStats(userId, s)
    const final = {...result, stats: saved.stats, newBest: saved.newBest}
    await casSet(
      key,
      claimed,
      JSON.stringify({...s, result: final}),
      SESSION_TTL_SECONDS,
    )
    return final
  } catch (err) {
    console.error('survival: saving stats failed', err)
    return result
  }
}

// ------------------------------------------------------------------ routes

async function meRoute(req: FeatureReq): Promise<SurvivalMeRsp> {
  const available = newestPracticeDay(req.currentDay) >= 0
  if (!req.userId) {
    return {signedIn: false, available, stats: parseSvStats(null)}
  }
  await practiceRateLimit(ID, 'read', req.userId, READS_PER_MINUTE)
  return {
    signedIn: true,
    available,
    stats: parseSvStats(await redis.get(SVK.stats(req.userId))),
  }
}

async function endStored(
  userId: string,
  sessionId: string | null,
): Promise<SurvivalResult | null> {
  const key = SVK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const s = parseSvSession(before)
    if (!s || !before || (sessionId !== null && s.id !== sessionId)) return null
    if (s.result) return s.result
    const board = await getBoard(s.day)
    if (!board) return null
    const r = await finish(userId, before, s, board, 'quit')
    if (r) return r
  }
  throw busyError()
}

async function startRoute(req: FeatureReq): Promise<SurvivalStartRsp> {
  const userId = requireLogin(req, 'survival')
  await practiceRateLimit(ID, 'start', userId, STARTS_PER_MINUTE)
  const [board] = await loadPastBoards(req.currentDay, 1, MIN_TILES)
  if (!board) throw noBoards()
  // An unfinished earlier run still counts before it is replaced.
  try {
    await endStored(userId, null)
  } catch (err) {
    console.error('survival: closing the previous run failed', err)
  }
  const s: SvSession = {
    id: newSessionId(),
    day: board.day,
    found: [],
    missKeys: [],
    strikesLeft: SURVIVAL_STRIKES,
    cleared: 0,
    tilesFound: 0,
    guesses: 0,
    used: [board.day],
    result: null,
  }
  const key = SVK.session(userId)
  await redis.set(key, JSON.stringify(s))
  await redis.expire(key, SESSION_TTL_SECONDS)
  return {
    sessionId: s.id,
    board: boardView(board, [], false),
    strikesLeft: s.strikesLeft,
    stats: parseSvStats(await redis.get(SVK.stats(userId))),
  }
}

async function guessRoute(req: FeatureReq): Promise<SurvivalGuessRsp> {
  const userId = requireLogin(req, 'survival')
  const sessionId = requireSession(req.body.sessionId)
  const raw = req.body.guess
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new FeatureError(400, 'empty', 'Type a guess first.')
  }
  if (raw.length > RAW_GUESS_MAX) {
    throw new FeatureError(
      400,
      'too_long',
      `Keep guesses to ${SURVIVAL_GUESS_MAX} characters or fewer.`,
    )
  }
  await practiceRateLimit(ID, 'guess', userId, GUESSES_PER_MINUTE)
  const key = SVK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const s = parseSvSession(before)
    if (!s || !before || s.id !== sessionId || s.result) throw runOver()
    const board = await boardOf(s.day)
    const applied = applySurvivalGuess(board, s, raw)
    const base = {
      result: applied.result,
      strikesLeft: applied.s.strikesLeft,
      cleared: applied.s.cleared,
      tilesFound: applied.s.tilesFound,
    }
    if (applied.s === s) {
      return {
        ...base,
        board: boardView(board, s.found, false),
        clearedBoard: null,
        done: null,
      }
    }
    if (applied.s.strikesLeft <= 0) {
      const r = await finish(userId, before, applied.s, board, 'strikes')
      if (!r) continue
      return {
        ...base,
        board: r.lastBoard,
        clearedBoard: null,
        done: r,
      }
    }
    if (isBoardCleared(board, applied.s.found)) {
      const clearedBoard = boardView(board, applied.s.found, true)
      const [next] = await loadPastBoards(
        req.currentDay,
        1,
        MIN_TILES,
        applied.s.used,
      )
      if (!next) {
        // Every past board is cleared: the run ends on a high.
        const done = {...applied.s, cleared: applied.s.cleared + 1}
        const r = await finish(userId, before, done, board, 'all')
        if (!r) continue
        return {
          ...base,
          cleared: done.cleared,
          board: clearedBoard,
          clearedBoard,
          done: r,
        }
      }
      const moved = advance(applied.s, next)
      if (
        !(await casSet(key, before, JSON.stringify(moved), SESSION_TTL_SECONDS))
      ) {
        continue
      }
      return {
        ...base,
        cleared: moved.cleared,
        board: boardView(next, [], false),
        clearedBoard,
        done: null,
      }
    }
    if (
      !(await casSet(
        key,
        before,
        JSON.stringify(applied.s),
        SESSION_TTL_SECONDS,
      ))
    ) {
      continue
    }
    return {
      ...base,
      board: boardView(board, applied.s.found, false),
      clearedBoard: null,
      done: null,
    }
  }
  throw busyError()
}

async function endRoute(req: FeatureReq): Promise<SurvivalResult> {
  const userId = requireLogin(req, 'survival')
  const sessionId = requireSession(req.body.sessionId)
  await practiceRateLimit(ID, 'read', userId, READS_PER_MINUTE)
  const r = await endStored(userId, sessionId)
  if (!r) throw runOver()
  return r
}

registerRoute(SurvivalEndpoint.Me, 'GET', meRoute)
registerRoute(SurvivalEndpoint.Start, 'POST', startRoute)
registerRoute(SurvivalEndpoint.Guess, 'POST', guessRoute)
registerRoute(SurvivalEndpoint.End, 'POST', endRoute)

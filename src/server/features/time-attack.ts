// Feature "time-attack": practice mode. A player starts a 60-second run on a random past board
// (or replays one), submits guesses one at a time (matched server-side with the core cluster
// matcher, unlimited misses) and gets a personal best per board. Runs never touch K.guess,
// streaks or leaderboards; the session and bests live under agora:f:time-attack:*.
import {redis} from '@devvit/web/server'
import {answerKey, isRepeatMiss, matchGuess} from '../../cluster/index.ts'
import {
  isBetterRun,
  newestTimeAttackDay,
  TIME_ATTACK_BESTS_MAX,
  TIME_ATTACK_BESTS_SHOWN,
  TIME_ATTACK_DURATION_MS,
  TIME_ATTACK_GRACE_MS,
  TIME_ATTACK_GUESS_MAX,
  type TimeAttackBest,
  type TimeAttackFinishReason,
  type TimeAttackGuessResult,
  type TimeAttackGuessRsp,
  type TimeAttackMeRsp,
  type TimeAttackResult,
  type TimeAttackStartRsp,
  type TimeAttackTile,
} from '../../shared/features/time-attack.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {visibleTiles} from '../guess.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {filterGuess} from '../moderation.ts'
import {parseDay, requireUser} from './util.ts'

/** Runs started per user per minute. */
export const STARTS_PER_MINUTE = 12
/** Guesses per user per minute (fast typists on a 60 s clock). */
export const GUESSES_PER_MINUTE = 150
/** Reads (Me) + finishes per user per minute. */
export const READS_PER_MINUTE = 60
/** A session outlives its run long enough for a late finish call, then expires. */
export const SESSION_TTL_SECONDS = 15 * 60
/** Missed keys remembered per run for free repeat detection. */
export const MISS_KEYS_MAX = 120
/** Random board days tried before falling back to a newest-first scan. */
const RANDOM_TRIES = 10
/** Days scanned newest-first when random picks found nothing. */
const SCAN_BUDGET = 40
/** Raw guess bytes accepted before validation. */
const RAW_GUESS_MAX = 200
const MAX_TX_ATTEMPTS = 4

export const TK = {
  /** string: JSON StoredSession, the player's current (or last) run. TTL SESSION_TTL_SECONDS. */
  session: (userId: string) => `agora:f:time-attack:session:${userId}`,
  /** string: JSON StoredBests, personal bests by board day. TTL userDataTtlSeconds. */
  bests: (userId: string) => `agora:f:time-attack:bests:${userId}`,
  /** string counter with TTL: per-minute bucket. */
  rate: (kind: 'start' | 'guess' | 'read', userId: string, minute: number) =>
    `agora:f:time-attack:rl:${kind}:${userId}:${minute}`,
}

export type StoredSession = {
  id: string
  day: number
  startedAt: number
  endsAt: number
  /** Tile keys found, in order. */
  found: string[]
  /** Time each tile was found (ms since start), parallel to `found`. */
  foundAt: number[]
  misses: number
  missKeys: string[]
  guesses: number
  /** Set once the run ended; later finish calls return it unchanged. */
  result: TimeAttackResult | null
}

export type StoredBests = {
  boards: Record<string, TimeAttackBest>
  played: number
}

// ------------------------------------------------------------------ pure helpers

const SESSION_ID = /^[a-f0-9]{32}$/

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)
const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

export function isSessionId(v: unknown): v is string {
  return typeof v === 'string' && SESSION_ID.test(v)
}

export function newSessionId(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID().replaceAll('-', '')
  }
  let out = ''
  while (out.length < 32) out += Math.random().toString(16).slice(2)
  return out.slice(0, 32)
}

function parseBest(v: unknown): TimeAttackBest | null {
  if (!v || typeof v !== 'object') return null
  const b = v as Record<string, unknown>
  if (
    !isInt(b.day) ||
    b.day < 0 ||
    typeof b.prompt !== 'string' ||
    !isNum(b.score) ||
    !isInt(b.found) ||
    !isInt(b.tiles) ||
    !isNum(b.maxScore) ||
    !isNum(b.at)
  ) {
    return null
  }
  return {
    day: b.day,
    prompt: b.prompt,
    score: b.score,
    found: b.found,
    tiles: b.tiles,
    maxScore: b.maxScore,
    clearMs: isNum(b.clearMs) && b.clearMs >= 0 ? b.clearMs : null,
    at: b.at,
  }
}

/** Pure: StoredBests from Redis JSON; garbage entries are dropped. */
export function parseBests(raw: string | null | undefined): StoredBests {
  const empty: StoredBests = {boards: {}, played: 0}
  if (!raw) return empty
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (!v || typeof v !== 'object') return empty
    const boards: Record<string, TimeAttackBest> = {}
    const src =
      v.boards && typeof v.boards === 'object'
        ? (v.boards as Record<string, unknown>)
        : {}
    for (const [k, b] of Object.entries(src)) {
      const best = parseBest(b)
      if (best && String(best.day) === k) boards[k] = best
    }
    return {
      boards,
      played: isInt(v.played) && v.played > 0 ? v.played : 0,
    }
  } catch (err) {
    console.error('time-attack: bad bests JSON in redis', err)
    return empty
  }
}

/** Pure: StoredSession from Redis JSON, or null when missing/corrupt. */
export function parseSession(
  raw: string | null | undefined,
): StoredSession | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (
      !v ||
      typeof v !== 'object' ||
      !isSessionId(v.id) ||
      !isInt(v.day) ||
      !isNum(v.startedAt) ||
      !isNum(v.endsAt) ||
      !Array.isArray(v.found)
    ) {
      return null
    }
    const found = v.found.filter((k): k is string => typeof k === 'string')
    const foundAt = Array.isArray(v.foundAt)
      ? v.foundAt.filter(isNum).slice(0, found.length)
      : []
    while (foundAt.length < found.length) foundAt.push(0)
    return {
      id: v.id,
      day: v.day,
      startedAt: v.startedAt,
      endsAt: v.endsAt,
      found,
      foundAt,
      misses: isInt(v.misses) && v.misses >= 0 ? v.misses : 0,
      missKeys: Array.isArray(v.missKeys)
        ? v.missKeys
            .filter((k): k is string => typeof k === 'string')
            .slice(-MISS_KEYS_MAX)
        : [],
      guesses: isInt(v.guesses) && v.guesses >= 0 ? v.guesses : 0,
      result:
        v.result && typeof v.result === 'object'
          ? (v.result as TimeAttackResult)
          : null,
    }
  } catch (err) {
    console.error('time-attack: bad session JSON in redis', err)
    return null
  }
}

/** Pure: score of the found keys (removed-after-found tiles keep their share, like the core). */
export function scoreOf(board: StoredBoard, found: readonly string[]): number {
  const set = new Set(found)
  let score = 0
  for (const t of visibleTiles(board)) if (set.has(t.key)) score += t.share
  for (const [k, share] of Object.entries(board.removedShares ?? {})) {
    if (set.has(k) && isNum(share)) score += share
  }
  return score
}

/** Pure: the tiles as the player sees them; `reveal` shows every label. */
export function tileViews(
  board: StoredBoard,
  found: readonly string[],
  reveal: boolean,
): TimeAttackTile[] {
  const set = new Set(found)
  return visibleTiles(board).map((t, i) => {
    const isFound = set.has(t.key)
    const show = isFound || reveal
    return {
      rank: i + 1,
      label: show ? t.label : null,
      share: show ? t.share : null,
      found: isFound,
    }
  })
}

export function foundCount(board: StoredBoard, s: StoredSession): number {
  const keys = new Set(visibleTiles(board).map(t => t.key))
  return s.found.filter(k => keys.has(k)).length
}

/** Pure: whether every visible tile is found. */
export function isCleared(board: StoredBoard, s: StoredSession): boolean {
  const tiles = visibleTiles(board)
  return tiles.length > 0 && foundCount(board, s) === tiles.length
}

export function remainingMs(s: StoredSession, now: number): number {
  return Math.max(0, Math.min(TIME_ATTACK_DURATION_MS, s.endsAt - now))
}

/** Whether a guess at `now` may still count (deadline + latency grace). */
export function acceptsGuesses(s: StoredSession, now: number): boolean {
  return s.result === null && now <= s.endsAt + TIME_ATTACK_GRACE_MS
}

/**
 * Pure engine: applies one guess to a run. Misses are unlimited; repeats (an already found
 * tile, or a guess similar to an earlier miss) are free and not counted.
 */
export function applyAttackGuess(
  board: StoredBoard,
  s: StoredSession,
  raw: string,
  now: number,
): {s: StoredSession; result: TimeAttackGuessResult; tileIndex: number | null} {
  const same = (result: TimeAttackGuessResult, tileIndex: number | null) => ({
    s,
    result,
    tileIndex,
  })
  const filtered = filterGuess(raw, TIME_ATTACK_GUESS_MAX)
  if (!filtered.ok) return same('invalid', null)
  const key = answerKey(filtered.clean)
  if (!key) return same('invalid', null)
  const tiles = visibleTiles(board)
  const index = matchGuess(filtered.clean, tiles)
  const tile = index >= 0 ? tiles[index] : undefined
  if (tile) {
    if (s.found.includes(tile.key)) return same('repeat', index)
    const at = Math.max(0, Math.min(TIME_ATTACK_DURATION_MS, now - s.startedAt))
    return {
      s: {
        ...s,
        found: [...s.found, tile.key],
        foundAt: [...s.foundAt, at],
        guesses: s.guesses + 1,
      },
      result: 'hit',
      tileIndex: index,
    }
  }
  if (isRepeatMiss(filtered.clean, s.missKeys)) return same('repeat', null)
  return {
    s: {
      ...s,
      misses: s.misses + 1,
      missKeys: [...s.missKeys, key].slice(-MISS_KEYS_MAX),
      guesses: s.guesses + 1,
    },
    result: 'miss',
    tileIndex: null,
  }
}

/** Pure: the run's result (bests are filled in by the caller). */
export function buildResult(
  board: StoredBoard,
  s: StoredSession,
  reason: TimeAttackFinishReason,
  now: number,
  previousBest: TimeAttackBest | null,
): TimeAttackResult {
  const tiles = visibleTiles(board)
  const keys = new Set(tiles.map(t => t.key))
  let elapsedMs = TIME_ATTACK_DURATION_MS
  if (reason === 'cleared') {
    // Time of the last tile found (not of the request), so latency never costs a clear.
    const last = s.found.reduce(
      (m, k, i) => (keys.has(k) ? Math.max(m, s.foundAt[i] ?? 0) : m),
      0,
    )
    elapsedMs = last
  } else if (reason === 'quit') {
    elapsedMs = Math.max(
      0,
      Math.min(TIME_ATTACK_DURATION_MS, now - s.startedAt),
    )
  }
  return {
    sessionId: s.id,
    day: board.day,
    prompt: board.prompt,
    seeded: board.seeded,
    reason,
    score: scoreOf(board, s.found),
    maxScore: tiles.reduce((a, t) => a + t.share, 0),
    found: foundCount(board, s),
    total: tiles.length,
    misses: s.misses,
    guesses: s.guesses,
    elapsedMs,
    tiles: tileViews(board, s.found, true),
    best: previousBest,
    previousBest,
    newBest: false,
  }
}

/** Pure: the personal-best candidate of a finished run. */
export function bestOf(r: TimeAttackResult, at: number): TimeAttackBest {
  return {
    day: r.day,
    prompt: r.prompt,
    score: r.score,
    found: r.found,
    tiles: r.total,
    maxScore: r.maxScore,
    clearMs: r.reason === 'cleared' ? r.elapsedMs : null,
    at,
  }
}

/**
 * Pure: bests after recording `run`. Keeps the better of old/new per board (the run's
 * time stamps the entry either way, so recently played boards are kept), trims to
 * TIME_ATTACK_BESTS_MAX most recent boards and counts the run.
 */
export function recordBest(
  bests: StoredBests,
  run: TimeAttackBest,
): {bests: StoredBests; best: TimeAttackBest; newBest: boolean} {
  const k = String(run.day)
  const prev = bests.boards[k] ?? null
  const newBest = run.found > 0 && isBetterRun(run, prev)
  const best = newBest || !prev ? run : {...prev, at: run.at}
  const entries = Object.entries({...bests.boards, [k]: best})
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, TIME_ATTACK_BESTS_MAX)
  return {
    bests: {boards: Object.fromEntries(entries), played: bests.played + 1},
    best,
    newBest,
  }
}

/**
 * Pure: up to `count` distinct random board days in [0, newest], skipping `exclude`
 * when anything else exists.
 */
export function randomDays(
  newest: number,
  exclude: number | null,
  count: number,
  rand: () => number = Math.random,
): number[] {
  if (newest < 0) return []
  const pool = newest + 1
  const out: number[] = []
  const want = Math.min(count, pool)
  for (let i = 0; i < want * 4 && out.length < want; i++) {
    const d = Math.min(newest, Math.floor(rand() * pool))
    if (out.includes(d)) continue
    if (d === exclude && pool > 1) continue
    out.push(d)
  }
  return out
}

// ------------------------------------------------------------------ redis helpers

async function rateLimit(
  kind: 'start' | 'guess' | 'read',
  userId: string,
  max: number,
): Promise<void> {
  const key = TK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > max) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Slow down a little and try again in a minute.',
    )
  }
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`time-attack: expire ${key} failed`, err)
  }
}

/** Compare-and-set of `key` (WATCH/MULTI/EXEC), with a compare-then-set fallback. */
async function commit(
  key: string,
  before: string | undefined | null,
  next: string,
  ttlSeconds: number,
): Promise<boolean> {
  const prev = before ?? undefined
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('time-attack: watch failed; using compare-then-set', err)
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
    console.error('time-attack: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('time-attack: discard failed', discardErr)
    }
    return false
  }
}

async function readBests(userId: string): Promise<StoredBests> {
  return parseBests(await redis.get(TK.bests(userId)))
}

/** Records a run's best atomically; returns the stored best for its board. */
async function saveBest(
  userId: string,
  run: TimeAttackBest,
): Promise<{best: TimeAttackBest; newBest: boolean} | null> {
  const key = TK.bests(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const next = recordBest(parseBests(before), run)
    if (
      await commit(key, before, JSON.stringify(next.bests), userDataTtlSeconds)
    ) {
      return {best: next.best, newBest: next.newBest}
    }
  }
  console.error('time-attack: saving best gave up after conflicts')
  return null
}

const busy = () =>
  new FeatureError(
    429,
    'rate_limited',
    'That collided with another action. Please try again.',
  )

/**
 * Ends `s` (claims it with a compare-and-set so only one caller records the best), then
 * records the personal best. Returns the stored result; an already-ended run returns its
 * saved result unchanged.
 */
async function finalize(
  userId: string,
  board: StoredBoard,
  before: string,
  s: StoredSession,
  reason: TimeAttackFinishReason,
  now: number,
): Promise<TimeAttackResult | null> {
  if (s.result) return s.result
  const bests = await readBests(userId)
  const previousBest = bests.boards[String(board.day)] ?? null
  const claimed = buildResult(board, s, reason, now, previousBest)
  const key = TK.session(userId)
  const claimedJson = JSON.stringify({...s, result: claimed})
  if (!(await commit(key, before, claimedJson, SESSION_TTL_SECONDS))) {
    return null
  }
  let result = claimed
  // A run without a single guess (abandoned at once) records nothing.
  if (s.guesses === 0) return result
  try {
    const saved = await saveBest(userId, bestOf(claimed, now))
    if (saved) result = {...claimed, best: saved.best, newBest: saved.newBest}
  } catch (err) {
    console.error('time-attack: recording best failed', err)
  }
  if (result !== claimed) {
    // Only this caller won the claim; a plain write cannot race another finalize.
    await commit(
      key,
      claimedJson,
      JSON.stringify({...s, result}),
      SESSION_TTL_SECONDS,
    )
  }
  return result
}

/** Finishes the stored run (retrying conflicts); null when there is none with that id. */
async function finishStored(
  userId: string,
  sessionId: string | null,
  reason: (s: StoredSession, board: StoredBoard) => TimeAttackFinishReason,
  now: number,
): Promise<TimeAttackResult | null> {
  const key = TK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const s = parseSession(before)
    if (!s || !before || (sessionId !== null && s.id !== sessionId)) return null
    if (s.result) return s.result
    const board = await getBoard(s.day)
    if (!board) return null
    const out = await finalize(userId, board, before, s, reason(s, board), now)
    if (out) return out
  }
  throw busy()
}

function requireSessionId(v: unknown): string {
  if (!isSessionId(v)) {
    throw new FeatureError(400, 'not_found', 'That run was not found.')
  }
  return v
}

const runGone = () =>
  new FeatureError(
    404,
    'not_found',
    'That run has ended. Start a new one from the menu.',
  )

/** Picks a playable board: `day` if given, else a random past one (avoiding `exclude`). */
async function pickBoard(
  currentDay: number,
  day: number | null,
  exclude: number | null,
): Promise<StoredBoard> {
  const newest = newestTimeAttackDay(currentDay)
  if (newest < 0) {
    throw new FeatureError(
      404,
      'no_board',
      'There are no past boards yet. Time attack opens in a few days.',
    )
  }
  const playable = (b: StoredBoard | null): b is StoredBoard =>
    b !== null && visibleTiles(b).length > 0
  if (day !== null) {
    if (day > newest) {
      throw new FeatureError(
        403,
        'closed',
        'That board still counts for the leaderboards. Try an older one.',
      )
    }
    const board = await getBoard(day)
    if (!playable(board)) {
      throw new FeatureError(404, 'no_board', 'That day has no board.')
    }
    return board
  }
  const picks = randomDays(newest, exclude, RANDOM_TRIES)
  const boards = await Promise.all(picks.map(d => getBoard(d)))
  const hit = boards.find(playable)
  if (hit) return hit
  let fallback: StoredBoard | null = null
  for (let d = newest; d >= Math.max(0, newest - SCAN_BUDGET + 1); d--) {
    if (picks.includes(d)) continue
    const b = await getBoard(d)
    if (!playable(b)) continue
    if (d !== exclude) return b
    fallback ??= b
  }
  const excluded =
    exclude !== null && exclude <= newest ? await getBoard(exclude) : null
  const last = fallback ?? (playable(excluded) ? excluded : null)
  if (last) return last
  throw new FeatureError(
    404,
    'no_board',
    'No past boards could be found to play.',
  )
}

// ------------------------------------------------------------------ routes

async function meRoute(req: FeatureReq): Promise<TimeAttackMeRsp> {
  const available = newestTimeAttackDay(req.currentDay) >= 0
  if (!req.userId) return {signedIn: false, available, bests: [], played: 0}
  await rateLimit('read', req.userId, READS_PER_MINUTE)
  const bests = await readBests(req.userId)
  return {
    signedIn: true,
    available,
    bests: Object.values(bests.boards)
      .sort((a, b) => b.at - a.at)
      .slice(0, TIME_ATTACK_BESTS_SHOWN),
    played: bests.played,
  }
}

async function startRoute(req: FeatureReq): Promise<TimeAttackStartRsp> {
  const userId = requireUser(req, 'play time attack')
  const rawDay = req.body.day
  const day = rawDay === undefined || rawDay === null ? null : parseDay(rawDay)
  if (day === null && rawDay !== undefined && rawDay !== null) {
    throw new FeatureError(400, 'not_found', 'Pick a board to replay.')
  }
  const exclude = parseDay(req.body.exclude)
  await rateLimit('start', userId, STARTS_PER_MINUTE)
  const board = await pickBoard(req.currentDay, day, exclude)
  const now = Date.now()

  // An unfinished earlier run still earns its best before it is replaced.
  try {
    await finishStored(userId, null, () => 'quit', now)
  } catch (err) {
    console.error('time-attack: closing the previous run failed', err)
  }

  const s: StoredSession = {
    id: newSessionId(),
    day: board.day,
    startedAt: now,
    endsAt: now + TIME_ATTACK_DURATION_MS,
    found: [],
    foundAt: [],
    misses: 0,
    missKeys: [],
    guesses: 0,
    result: null,
  }
  const key = TK.session(userId)
  await redis.set(key, JSON.stringify(s))
  await expireSafe(key, SESSION_TTL_SECONDS)
  const bests = await readBests(userId)
  return {
    sessionId: s.id,
    day: board.day,
    prompt: board.prompt,
    seeded: board.seeded,
    totalAnswers: board.total,
    tiles: tileViews(board, [], false),
    durationMs: TIME_ATTACK_DURATION_MS,
    remainingMs: TIME_ATTACK_DURATION_MS,
    best: bests.boards[String(board.day)] ?? null,
  }
}

function guessRsp(
  board: StoredBoard,
  s: StoredSession,
  result: TimeAttackGuessResult,
  tileIndex: number | null,
  now: number,
  done: TimeAttackResult | null,
): TimeAttackGuessRsp {
  const views = tileViews(board, s.found, false)
  const tile = tileIndex !== null ? (views[tileIndex] ?? null) : null
  return {
    result,
    tileIndex,
    tile: tile?.found ? tile : null,
    score: done ? done.score : scoreOf(board, s.found),
    found: done ? done.found : foundCount(board, s),
    misses: s.misses,
    remainingMs: done ? 0 : remainingMs(s, now),
    done,
  }
}

function expiredRsp(r: TimeAttackResult): TimeAttackGuessRsp {
  return {
    result: 'expired',
    tileIndex: null,
    tile: null,
    score: r.score,
    found: r.found,
    misses: r.misses,
    remainingMs: 0,
    done: r,
  }
}

async function guessRoute(req: FeatureReq): Promise<TimeAttackGuessRsp> {
  const userId = requireUser(req, 'play time attack')
  const sessionId = requireSessionId(req.body.sessionId)
  const raw = req.body.guess
  if (typeof raw !== 'string') {
    throw new FeatureError(400, 'empty', 'Type a guess first.')
  }
  if (raw.length > RAW_GUESS_MAX) {
    throw new FeatureError(
      400,
      'too_long',
      `Keep guesses to ${TIME_ATTACK_GUESS_MAX} characters or fewer.`,
    )
  }
  await rateLimit('guess', userId, GUESSES_PER_MINUTE)
  const key = TK.session(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const now = Date.now()
    const before = await redis.get(key)
    const s = parseSession(before)
    if (!s || !before || s.id !== sessionId) throw runGone()
    if (s.result) return expiredRsp(s.result)
    const board = await getBoard(s.day)
    if (!board) throw runGone()
    if (!acceptsGuesses(s, now)) {
      const r = await finalize(userId, board, before, s, 'time', now)
      if (r) return expiredRsp(r)
      continue
    }
    const applied = applyAttackGuess(board, s, raw, now)
    if (applied.s === s) {
      // Invalid or free repeat: nothing to store.
      return guessRsp(board, s, applied.result, applied.tileIndex, now, null)
    }
    const cleared = isCleared(board, applied.s)
    if (cleared || now >= s.endsAt) {
      // The guess counts, then the run ends (board cleared, or it landed in the grace window).
      const nextJson = JSON.stringify(applied.s)
      if (!(await commit(key, before, nextJson, SESSION_TTL_SECONDS))) continue
      const r = await finalize(
        userId,
        board,
        nextJson,
        applied.s,
        cleared ? 'cleared' : 'time',
        now,
      )
      if (!r) continue
      return guessRsp(
        board,
        applied.s,
        applied.result,
        applied.tileIndex,
        now,
        r,
      )
    }
    if (
      !(await commit(
        key,
        before,
        JSON.stringify(applied.s),
        SESSION_TTL_SECONDS,
      ))
    ) {
      continue
    }
    return guessRsp(
      board,
      applied.s,
      applied.result,
      applied.tileIndex,
      now,
      null,
    )
  }
  throw busy()
}

async function finishRoute(req: FeatureReq): Promise<TimeAttackResult> {
  const userId = requireUser(req, 'play time attack')
  const sessionId = requireSessionId(req.body.sessionId)
  await rateLimit('read', userId, READS_PER_MINUTE)
  const now = Date.now()
  const r = await finishStored(
    userId,
    sessionId,
    (s, board) =>
      isCleared(board, s) ? 'cleared' : now >= s.endsAt ? 'time' : 'quit',
    now,
  )
  if (!r) throw runGone()
  return r
}

registerRoute('api/f/time-attack/me', 'GET', meRoute)
registerRoute('api/f/time-attack/start', 'POST', startRoute)
registerRoute('api/f/time-attack/guess', 'POST', guessRoute)
registerRoute('api/f/time-attack/finish', 'POST', finishRoute)

export {parseDay}

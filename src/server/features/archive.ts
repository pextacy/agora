// Feature "archive": a paginated list of past boards (GET api/f/archive/list) and a
// stateless practice mode (POST api/f/archive/practice) that replays a past board with the
// core guess engine. Practice never touches K.guess, leaderboards or streaks.
import {redis} from '@devvit/web/server'
import {answerKey, matchGuess} from '../../cluster/index.ts'
import type {GuessResult} from '../../shared/api.ts'
import {
  ARCHIVE_PAGE_SIZE,
  type ArchiveDay,
  type ArchiveListRsp,
  type ArchiveRealStatus,
  type PracticeRsp,
  type PracticeState,
} from '../../shared/features/archive.ts'
import {isCreditablePostDay} from '../../shared/features/leaderboards.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  applyGuess,
  getGuess,
  type StoredGuess,
  settleGuess,
  toGuessView,
  visibleTiles,
} from '../guess.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterGuess} from '../moderation.ts'
import {getHouseRules} from './subreddit-settings.ts'
import {parseDay, postUrl} from './util.ts'

/** Days scanned per list request at most (skips gaps from failed rollovers, bounded). */
const SCAN_BUDGET = 40
/** List + practice calls allowed per user per minute. */
const CALLS_PER_MINUTE = 60
/** List + practice calls allowed per minute for all logged-out callers of one post. */
const ANON_CALLS_PER_MINUTE = 240
/** Raw guess bytes accepted before validation. */
const RAW_GUESS_MAX = 200

const AK = {
  /** string counter with TTL: per-minute call bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:archive:rl:${userId}:${minute}`,
  /** string counter with TTL: shared per-minute bucket for logged-out callers of a post. */
  anonRate: (postId: string, minute: number) =>
    `agora:f:archive:rl:anon:${postId}:${minute}`,
}

// ------------------------------------------------------------------ helpers

async function rateLimit(req: FeatureReq): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  // Logged-out callers share a coarse bucket per post (postId comes from the platform
  // context, so it cannot be rotated freely).
  const key = req.userId
    ? AK.rate(req.userId, minute)
    : AK.anonRate(req.postId ?? 'none', minute)
  const max = req.userId ? CALLS_PER_MINUTE : ANON_CALLS_PER_MINUTE
  const count = await redis.incrBy(key, 1)
  if (count === 1) await redis.expire(key, 120)
  if (count > max) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Slow down a little and try again in a minute.',
    )
  }
}

/** Newest board day that is in the past: today's live board (currentDay - 1) is excluded. */
function newestArchivedDay(currentDay: number): number {
  return currentDay - 2
}

/**
 * Practice reveals answers, so it only opens once the board's post (day + 1) no longer
 * earns weekly / all-time credit. Yesterday's board stays locked until the next rollover.
 */
function practiceOpen(day: number, currentDay: number): boolean {
  return (
    day <= newestArchivedDay(currentDay) &&
    !isCreditablePostDay(day + 1, currentDay)
  )
}

/** The player's real game on `postDay`: status + leaderboard score. */
async function realGame(
  postDay: number,
  userId: string | null,
): Promise<{realStatus: ArchiveRealStatus; myScore: number | null}> {
  if (!userId) return {realStatus: 'none', myScore: null}
  const score = await redis.zScore(K.leaderboard(postDay), userId)
  if (score !== undefined) return {realStatus: 'finished', myScore: score}
  const g = await getGuess(postDay, userId)
  if (!g || !Array.isArray(g.history) || g.history.length === 0) {
    return {realStatus: 'none', myScore: null}
  }
  // A finished game without a leaderboard entry (expired lb) still counts as played.
  return {
    realStatus: g.status === 'playing' ? 'playing' : 'finished',
    myScore: null,
  }
}

async function summarise(
  board: StoredBoard,
  userId: string | null,
  subreddit: string,
  currentDay: number,
  now: number,
): Promise<ArchiveDay> {
  const postDay = board.day + 1
  const [meta, players, real] = await Promise.all([
    getDayMeta(postDay),
    redis.zCard(K.leaderboard(postDay)),
    realGame(postDay, userId),
  ])
  // Leaderboards expire with user data; an empty one on an old day means "unknown", not 0.
  const expired =
    players === 0 &&
    (meta === null ||
      meta.startedAt === 0 ||
      now - meta.startedAt > userDataTtlSeconds * 1000)
  return {
    day: board.day,
    postDay,
    prompt: board.prompt,
    seeded: board.seeded,
    totalAnswers: board.total,
    tiles: visibleTiles(board).length,
    players: expired ? null : players,
    myScore: real.myScore,
    realStatus: real.realStatus,
    postUrl: meta?.postId ? postUrl(subreddit, meta.postId) : null,
    practiceOpen: practiceOpen(board.day, currentDay),
  }
}

// ------------------------------------------------------------------ list

async function listRoute(req: FeatureReq): Promise<ArchiveListRsp> {
  await rateLimit(req)
  const newest = newestArchivedDay(req.currentDay)
  const rawBefore = req.query.get('before')
  let top = newest
  if (rawBefore !== null && rawBefore !== '') {
    const before = parseDay(rawBefore)
    if (before === null) {
      throw new FeatureError(400, 'not_found', 'Invalid archive page.')
    }
    top = Math.min(newest, before - 1)
  }
  const signedIn = req.userId !== null
  if (top < 0) {
    return {signedIn, currentDay: req.currentDay, days: [], nextBefore: null}
  }

  const now = Date.now()
  const days: ArchiveDay[] = []
  let day = top
  const floor = Math.max(0, top - SCAN_BUDGET + 1)
  // Read boards in small parallel batches, newest first, until the page is full.
  while (day >= floor && days.length < ARCHIVE_PAGE_SIZE) {
    const want = ARCHIVE_PAGE_SIZE - days.length
    const batch: number[] = []
    for (let d = day; d >= floor && batch.length < want; d--) batch.push(d)
    const boards = await Promise.all(batch.map(d => getBoard(d)))
    const found = boards.filter((b): b is StoredBoard => b !== null)
    days.push(
      ...(await Promise.all(
        found.map(b =>
          summarise(b, req.userId, req.subreddit, req.currentDay, now),
        ),
      )),
    )
    day -= batch.length
  }
  // `day` is now the next unscanned day (or -1).
  return {
    signedIn,
    currentDay: req.currentDay,
    days,
    nextBefore: day >= 0 ? day + 1 : null,
  }
}

// ------------------------------------------------------------------ practice

function strArray(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return []
  return v.filter((x): x is string => typeof x === 'string').slice(0, max)
}

/**
 * Rebuilds a trustworthy StoredGuess from client-held practice state: unknown tile
 * keys, invalid or duplicate misses and inconsistent history are dropped.
 */
function sanitise(
  board: StoredBoard,
  raw: unknown,
  strikesMax: number,
): {g: StoredGuess; gaveUp: boolean} {
  const tiles = visibleTiles(board)
  const keys = new Set(tiles.map(t => t.key))
  const obj =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}

  const found: string[] = []
  for (const k of strArray(obj.found, 64)) {
    if (keys.has(k) && !found.includes(k)) found.push(k)
  }

  const misses: string[] = []
  const missKeys: string[] = []
  for (const m of strArray(obj.misses, 32)) {
    if (misses.length >= strikesMax) break
    const f = filterGuess(m, limits.guessMaxLength)
    if (!f.ok) continue
    const key = answerKey(f.clean)
    if (!key || missKeys.includes(key)) continue
    if (matchGuess(f.clean, tiles) >= 0) continue
    misses.push(f.clean)
    missKeys.push(key)
  }

  const hist = Array.isArray(obj.history)
    ? obj.history.filter(
        (x): x is 'hit' | 'miss' => x === 'hit' || x === 'miss',
      )
    : []
  const hits = hist.filter(x => x === 'hit').length
  const history =
    hits === found.length && hist.length - hits === misses.length
      ? hist
      : [
          ...found.map(() => 'hit' as const),
          ...misses.map(() => 'miss' as const),
        ]

  const gaveUp = obj.gaveUp === true
  const lost = gaveUp || misses.length >= strikesMax
  const g: StoredGuess = {
    found,
    misses,
    missKeys,
    history,
    status: lost ? 'lost' : 'playing',
    finishedAt: lost ? 0 : null,
    strikesMax,
  }
  // Marks the game won when every visible tile is found.
  return {g: settleGuess(board, g, 0).g, gaveUp}
}

function toState(g: StoredGuess, gaveUp: boolean): PracticeState {
  return {
    found: [...g.found],
    misses: [...g.misses],
    history: [...g.history],
    gaveUp,
  }
}

async function practiceRoute(req: FeatureReq): Promise<PracticeRsp> {
  await rateLimit(req)
  const day = parseDay(req.body.day)
  if (day === null) {
    throw new FeatureError(400, 'not_found', 'Pick a day from the archive.')
  }
  if (day > newestArchivedDay(req.currentDay)) {
    throw new FeatureError(
      403,
      'closed',
      'That board is still being played today. Practice opens once it is archived.',
    )
  }
  if (!practiceOpen(day, req.currentDay)) {
    throw new FeatureError(
      403,
      'closed',
      "That board's post still counts for the leaderboards. Practice opens after the next new board.",
    )
  }
  const board = await getBoard(day)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'That day has no board.')
  }

  const strikesMax = (await getHouseRules()).strikes
  const {g: start, gaveUp: alreadyGaveUp} = sanitise(
    board,
    req.body.state,
    strikesMax,
  )
  let g = start
  let gaveUp = alreadyGaveUp
  let result: GuessResult | null = null
  let tileIndex: number | null = null

  const guess = req.body.guess
  if (guess !== undefined && guess !== null) {
    if (typeof guess !== 'string') {
      throw new FeatureError(400, 'empty', 'Type a guess first.')
    }
    if (guess.length > RAW_GUESS_MAX) {
      throw new FeatureError(
        400,
        'too_long',
        `Keep guesses to ${limits.guessMaxLength} characters or fewer.`,
      )
    }
    const applied = applyGuess(board, g, guess, strikesMax, Date.now())
    g = applied.g
    result = applied.result
    tileIndex = applied.tileIndex
  } else if (req.body.giveUp === true && g.status === 'playing') {
    g = {...g, status: 'lost', finishedAt: Date.now()}
    gaveUp = true
  }

  const postDay = day + 1
  const [real, meta] = await Promise.all([
    realGame(postDay, req.userId),
    getDayMeta(postDay),
  ])
  return {
    day,
    postDay,
    result,
    tileIndex,
    view: toGuessView(board, g),
    state: toState(g, gaveUp),
    myScore: real.myScore,
    realStatus: real.realStatus,
    postUrl: meta?.postId ? postUrl(req.subreddit, meta.postId) : null,
  }
}

registerRoute('api/f/archive/list', 'GET', listRoute)
registerRoute('api/f/archive/practice', 'POST', practiceRoute)

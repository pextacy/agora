// Feature "board-difficulty": an Easy / Medium / Hard / Brutal chip per board, from the players who
// finished it. Each fresh finish (onFinish; finishGame runs finish hooks once per recorded game)
// adds to three atomic counters per post: finishers, wins, and the summed score as permille of
// the best possible score on that board (sum of the visible tile shares). The raw share score is
// used, not the adjusted one, so hints and hard mode do not skew the rating. No user data is kept.
// The chip stays hidden until BOARD_DIFFICULTY_MIN_FINISHES players finished.
// - stateExtras: BoardDifficultyExtras for the viewed post (anyone, before playing too).
// - GET api/f/board-difficulty/days?days=3,4,5: ratings for up to 31 post days (archive).
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  BOARD_DIFFICULTY_MAX_DAYS,
  BOARD_DIFFICULTY_MIN_FINISHES,
  type BoardDifficulty,
  type BoardDifficultyDaysRsp,
  type BoardDifficultyExtras,
  levelFor,
} from '../../shared/features/board-difficulty.ts'
import type {StoredBoard} from '../board.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'

const ID = 'board-difficulty'
/** Day-list reads allowed per caller per minute. */
export const DIFFICULTY_READS_PER_MINUTE = 30
/** Counters outlive the archive window comfortably; they hold no user data. */
const STATS_TTL_SECONDS = 400 * 24 * 60 * 60

export const BDK = {
  /** hash: n (finishers), w (wins), p (summed score permille) for the post of `postDay`. */
  stats: (postDay: number) => `agora:f:board-difficulty:post:${postDay}`,
  /** string counter with TTL: per-minute read bucket ('anon' for logged-out callers). */
  rate: (who: string, minute: number) =>
    `agora:f:board-difficulty:rl:${who}:${minute}`,
} as const

export type DifficultyCounts = {n: number; w: number; p: number}

// ------------------------------------------------------------------ pure helpers

/** Best possible score on the board: the shares of the tiles the player could see. */
export function maxScore(board: StoredBoard): number {
  const removed = new Set(board.removed)
  let sum = 0
  for (const t of board.tiles) {
    if (!removed.has(t.key) && Number.isFinite(t.share) && t.share > 0) {
      sum += t.share
    }
  }
  return sum
}

/** Pure: score as permille (0..1000) of the best possible score. */
export function scorePermille(board: StoredBoard, view: GuessView): number {
  const max = maxScore(board)
  if (!(max > 0) || !Number.isFinite(view.score) || view.score <= 0) return 0
  return Math.max(0, Math.min(1000, Math.round((view.score / max) * 1000)))
}

export function parseCounts(
  raw: Record<string, string> | null | undefined,
): DifficultyCounts {
  const num = (v: string | undefined) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const n = num(raw?.n)
  return {n, w: Math.min(n, num(raw?.w)), p: Math.min(n * 1000, num(raw?.p))}
}

/** Pure: the public rating for one post day. */
export function rate(
  day: number,
  c: DifficultyCounts,
  minFinishes: number = BOARD_DIFFICULTY_MIN_FINISHES,
): BoardDifficulty {
  if (c.n === 0) {
    return {day, level: null, finishers: 0, avgPct: null, winRate: null}
  }
  const avgFrac = c.p / 1000 / c.n
  const winFrac = c.w / c.n
  return {
    day,
    level: c.n >= minFinishes ? levelFor(avgFrac, winFrac) : null,
    finishers: c.n,
    avgPct: Math.round(avgFrac * 100),
    winRate: Math.round(winFrac * 100),
  }
}

/** Parses "3,4,5" into distinct valid post days (1..currentDay), capped; null if malformed. */
export function parseDays(
  raw: string | null,
  currentDay: number,
): number[] | null {
  if (raw === null || raw.trim() === '') return null
  const parts = raw.split(',')
  if (parts.length > BOARD_DIFFICULTY_MAX_DAYS) return null
  const out: number[] = []
  for (const p of parts) {
    const t = p.trim()
    if (!/^\d{1,7}$/.test(t)) return null
    const d = Number(t)
    if (d < 1 || d > currentDay) continue
    if (!out.includes(d)) out.push(d)
  }
  return out
}

// ------------------------------------------------------------------ redis helpers

export async function countFinish(
  postDay: number,
  won: boolean,
  permille: number,
): Promise<void> {
  const key = BDK.stats(postDay)
  const ops: Promise<unknown>[] = [redis.hIncrBy(key, 'n', 1)]
  if (won) ops.push(redis.hIncrBy(key, 'w', 1))
  if (permille > 0) ops.push(redis.hIncrBy(key, 'p', permille))
  await Promise.all(ops)
  await redis.expire(key, STATS_TTL_SECONDS)
}

export async function readRating(postDay: number): Promise<BoardDifficulty> {
  return rate(postDay, parseCounts(await redis.hGetAll(BDK.stats(postDay))))
}

function extrasOf(r: BoardDifficulty): BoardDifficultyExtras {
  return {
    ...r,
    needed: Math.max(0, BOARD_DIFFICULTY_MIN_FINISHES - r.finishers),
  }
}

async function rateLimited(who: string, now: number): Promise<boolean> {
  const key = BDK.rate(who, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  // Logged-out callers are bucketed per post, so one client cannot starve every other one.
  return n > DIFFICULTY_READS_PER_MINUTE * (who.startsWith('anon') ? 5 : 1)
}

// ------------------------------------------------------------------ route

registerRoute(
  'api/f/board-difficulty/days',
  'GET',
  async (req): Promise<BoardDifficultyDaysRsp> => {
    if (
      await rateLimited(
        req.userId ?? `anon:${req.postId ?? 'none'}`,
        Date.now(),
      )
    ) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const days = parseDays(req.query.get('days'), req.currentDay)
    if (days === null) {
      throw new FeatureError(
        400,
        'not_found',
        `Ask for 1 to ${BOARD_DIFFICULTY_MAX_DAYS} days, like ?days=3,4,5.`,
      )
    }
    return {days: await Promise.all(days.map(readRating))}
  },
)

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  await countFinish(
    c.postDay,
    c.view.status === 'won',
    scorePermille(c.board, c.view),
  )
  return extrasOf(await readRating(c.postDay))
})

onStateExtras(ID, async c => {
  if (!c.board) return undefined
  return extrasOf(await readRating(c.postDay))
})

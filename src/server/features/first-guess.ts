// Feature "first-guess": what players opened with. The guess hook records each player's first
// counted guess (hit or miss; repeats and invalid guesses never enter the history) as a bucket:
// the tile key it hit, or MISS for a miss. The per-user bucket is written with HSETNX first, so a
// retried request never counts twice, then the bucket counter moves (atomic HINCRBY). The card
// (top tiles by first guesses, the miss bucket and your own opener) is only sent once the
// viewer's own game is over; while playing nothing is revealed. Tiles hidden by moderators are
// left off the card.
// - stateExtras / guess extras (game over): FirstGuessExtras.
// - GET api/f/first-guess/card: the same card (after a give-up, or to refresh).
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  FIRST_GUESS_TOP,
  type FirstGuessCard,
  type FirstGuessCardRsp,
  type FirstGuessExtras,
  type FirstGuessRow,
  pctOf,
} from '../../shared/features/first-guess.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getGuess, settleGuess, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = 'first-guess'
/** Card reads allowed per user per minute. */
export const FIRST_GUESS_READS_PER_MINUTE = 30
/** Bucket for a first guess that missed (tile keys are normalised words, never this). */
export const MISS = '_miss'

export const FGK = {
  /** hash: bucket (tile key or MISS) -> first guesses, for the post of `postDay`. TTL userDataTtlSeconds. */
  counts: (postDay: number) => `agora:f:first-guess:post:${postDay}:counts`,
  /** hash: userId -> bucket of that player's first guess. TTL userDataTtlSeconds. */
  firsts: (postDay: number) => `agora:f:first-guess:post:${postDay}:firsts`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:first-guess:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/**
 * Pure: the bucket of a guess if it is the player's first counted one, else null. `tileIndex`
 * indexes the visible tiles (as in the guess response).
 */
export function firstBucket(
  board: StoredBoard,
  view: GuessView,
  result: string,
  tileIndex: number | null,
): string | null {
  if (view.history.length !== 1) return null
  if (result === 'miss') return MISS
  if (result !== 'hit' || tileIndex === null) return null
  if (!Number.isInteger(tileIndex) || tileIndex < 0) return null
  return visibleTiles(board)[tileIndex]?.key ?? null
}

function num(v: string | undefined): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** Pure: the card from the counts hash and the viewer's own bucket. */
export function buildCard(
  board: StoredBoard,
  counts: Record<string, string>,
  mine: string | null,
): FirstGuessCard {
  let total = 0
  for (const v of Object.values(counts)) total += num(v)
  const rows = new Map<string, FirstGuessRow>()
  visibleTiles(board).forEach((t, i) => {
    const count = Object.hasOwn(counts, t.key) ? num(counts[t.key]) : 0
    rows.set(t.key, {
      rank: i + 1,
      label: t.label,
      count,
      pct: pctOf(count, total),
    })
  })
  const top = [...rows.values()]
    .filter(r => r.count > 0)
    .sort((a, b) => b.count - a.count || (a.rank ?? 0) - (b.rank ?? 0))
    .slice(0, FIRST_GUESS_TOP)
  const missCount = num(counts[MISS])
  const miss: FirstGuessRow = {
    rank: null,
    label: null,
    count: missCount,
    pct: pctOf(missCount, total),
  }
  const yours =
    mine === null ? null : mine === MISS ? miss : (rows.get(mine) ?? null)
  return {total, top, miss, yours}
}

// ------------------------------------------------------------------ redis helpers

/** Records a first guess once per player; true when this call counted it. */
export async function recordFirst(
  postDay: number,
  userId: string,
  bucket: string,
): Promise<boolean> {
  const firsts = FGK.firsts(postDay)
  if ((await redis.hSetNX(firsts, userId, bucket)) !== 1) return false
  const counts = FGK.counts(postDay)
  const n = await redis.hIncrBy(counts, bucket, 1)
  await redis.expire(firsts, userDataTtlSeconds)
  if (n === 1) await redis.expire(counts, userDataTtlSeconds)
  return true
}

async function cardFor(
  board: StoredBoard,
  postDay: number,
  userId: string,
): Promise<FirstGuessCard> {
  const [counts, mine] = await Promise.all([
    redis.hGetAll(FGK.counts(postDay)),
    redis.hGet(FGK.firsts(postDay), userId),
  ])
  return buildCard(board, counts ?? {}, mine ?? null)
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = FGK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > FIRST_GUESS_READS_PER_MINUTE
}

// ------------------------------------------------------------------ route

registerRoute(
  'api/f/first-guess/card',
  'GET',
  async (req): Promise<FirstGuessCardRsp> => {
    if (!req.userId) {
      throw new FeatureError(
        401,
        'login_required',
        'Log in to see what everyone guessed first.',
      )
    }
    const now = Date.now()
    if (await rateLimited(req.userId, now)) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const board = await getBoard(req.postDay - 1)
    if (!board) {
      throw new FeatureError(404, 'no_board', 'There is no board here yet.')
    }
    const stored = await getGuess(req.postDay, req.userId)
    const status = stored ? settleGuess(board, stored, now).g.status : 'playing'
    if (status === 'playing') {
      throw new FeatureError(
        409,
        'closed',
        'Finish this board to see what everyone guessed first.',
      )
    }
    return {card: await cardFor(board, req.postDay, req.userId)}
  },
)

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  const bucket = firstBucket(c.board, c.view, c.result, c.tileIndex)
  if (bucket !== null) {
    try {
      await recordFirst(c.postDay, c.userId, bucket)
    } catch (err) {
      console.error('first-guess: record failed', err)
    }
  }
  if (c.view.status === 'playing') return undefined
  const out: FirstGuessExtras = {
    card: await cardFor(c.board, c.postDay, c.userId),
  }
  return out
})

onStateExtras(ID, async c => {
  if (!c.board || !c.guess || !c.userId || c.guess.status === 'playing') {
    return undefined
  }
  const out: FirstGuessExtras = {
    card: await cardFor(c.board, c.postDay, c.userId),
  }
  return out
})

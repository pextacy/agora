// Feature "reveal-recap": once a player's game is over, their own guesses in order (hit or miss,
// the tile each hit found, points and strikes after each step). Built on demand from the stored
// guess, which already keeps found tile keys in order, the misses as typed and the hit/miss
// history, so no extra data is recorded. Only the requesting player's own run is ever returned.

import {redis} from '@devvit/web/server'
import {
  RECAP_MAX_STEPS,
  type RecapStep,
  type RevealRecapRsp,
} from '../../shared/features/reveal-recap.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits} from '../config.ts'
import {getGuess, type StoredGuess, settleGuess} from '../guess.ts'
import {FeatureError, registerRoute} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'reveal-recap'
/** Recap reads allowed per user per minute. */
export const RECAP_READS_PER_MINUTE = 30

export const RK = {
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/**
 * Pure: the ordered recap of a settled guess. Hits consume `found` in order; misses consume
 * `misses` in order. A found key no longer on the board (removed by a moderator) keeps its
 * points but not its label.
 */
export function buildRecap(
  board: StoredBoard,
  g: Pick<StoredGuess, 'found' | 'misses' | 'history'>,
): {steps: RecapStep[]; missed: RevealRecapRsp['missed']} {
  const removed = new Set(board.removed)
  const visible = board.tiles.filter(t => !removed.has(t.key))
  const rankOf = new Map(visible.map((t, i) => [t.key, i + 1]))
  const history = Array.isArray(g.history) ? g.history : []
  const found = Array.isArray(g.found) ? g.found : []
  const misses = Array.isArray(g.misses) ? g.misses : []
  const steps: RecapStep[] = []
  let hit = 0
  let miss = 0
  let points = 0
  for (const outcome of history) {
    if (steps.length >= RECAP_MAX_STEPS) break
    if (outcome === 'hit') {
      const key = found[hit++]
      const tile =
        typeof key === 'string'
          ? board.tiles.find(t => t.key === key)
          : undefined
      const rank = typeof key === 'string' ? (rankOf.get(key) ?? null) : null
      const share =
        rank !== null
          ? (tile?.share ?? 0)
          : typeof key === 'string'
            ? (board.removedShares?.[key] ?? 0)
            : 0
      points += share
      steps.push({
        n: steps.length + 1,
        outcome: 'hit',
        guess: null,
        rank,
        label: rank !== null && tile ? tile.label : null,
        share,
        points,
        strikes: miss,
      })
    } else if (outcome === 'miss') {
      const text = misses[miss++]
      steps.push({
        n: steps.length + 1,
        outcome: 'miss',
        guess:
          typeof text === 'string' && text !== '' ? text.slice(0, 60) : null,
        rank: null,
        label: null,
        share: null,
        points,
        strikes: miss,
      })
    }
  }
  const foundSet = new Set(found)
  const missed = visible
    .map((t, i) => ({rank: i + 1, label: t.label, share: t.share, key: t.key}))
    .filter(t => !foundSet.has(t.key))
    .map(({rank, label, share}) => ({rank, label, share}))
  return {steps, missed}
}

// ------------------------------------------------------------------ route

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = RK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) {
    try {
      await redis.expire(key, 120)
    } catch (err) {
      console.error('reveal-recap: expire rate key failed', err)
    }
  }
  return n > RECAP_READS_PER_MINUTE
}

registerRoute('api/f/reveal-recap/recap', 'GET', async req => {
  const userId = requireUser(req, 'see your recap')
  const now = Date.now()
  if (await rateLimited(userId, now)) {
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
  const stored = await getGuess(req.postDay, userId)
  const g = stored ? settleGuess(board, stored, now).g : null
  // The recap names tiles: only after the player's own game is over.
  if (!g || g.status === 'playing') {
    throw new FeatureError(
      409,
      'closed',
      'Finish this board to see your recap.',
    )
  }
  const {steps, missed} = buildRecap(board, g)
  const rsp: RevealRecapRsp = {
    postDay: req.postDay,
    prompt: board.prompt,
    status: g.status,
    strikesMax: g.strikesMax ?? limits.strikes,
    steps,
    missed,
  }
  return rsp
})

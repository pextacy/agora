// Feature "author-impact": "Your answer built tile #2. 340 players found it so far." For players
// whose answer to the prompt that built a board landed on one of its tiles. Finds are counted per
// tile with an atomic HINCRBY from the guess hook, which only sees validated hits and never a
// repeat, so each player counts at most once per tile. The author's tile comes from the core
// "your answer" record written at rollover (its group key), checked against the live board so a
// tile hidden by moderators is never echoed back. Shown only once the viewer's game is over:
// the tile label is a spoiler.
// - stateExtras / guess extras (game over): AuthorImpactExtras.
// - GET api/f/author-impact/me: the same payload (after a give-up, or to refresh the count).
import {redis} from '@devvit/web/server'
import {cleanDisplay} from '../../cluster/index.ts'
import type {StoredTile} from '../../cluster/types.ts'
import type {GuessView} from '../../shared/api.ts'
import type {
  AuthorImpact,
  AuthorImpactExtras,
  AuthorImpactRsp,
} from '../../shared/features/author-impact.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getGuess, settleGuess, toGuessView, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = 'author-impact'
/** Reads allowed per user per minute. */
export const IMPACT_READS_PER_MINUTE = 30

export const AIK = {
  /** hash: tile key -> players who found it, for the board played on the post of `postDay`. TTL userDataTtlSeconds. */
  finds: (postDay: number) => `agora:f:author-impact:post:${postDay}:finds`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:author-impact:rl:${userId}:${minute}`,
} as const

/** The fields of the core "your answer" record this feature reads. */
export type AuthorRecord = {answer: string; key: string}

// ------------------------------------------------------------------ pure helpers

/** Parses the core K.yourAnswer record; null unless it names a ranked group. */
export function parseAuthorRecord(
  raw: string | null | undefined,
): AuthorRecord | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as {
      answer?: unknown
      key?: unknown
      status?: unknown
    } | null
    if (!v || typeof v !== 'object') return null
    if (typeof v.key !== 'string' || v.key === '') return null
    if (v.status !== undefined && v.status !== 'ranked') return null
    const answer =
      typeof v.answer === 'string'
        ? Array.from(cleanDisplay(v.answer))
            .slice(0, limits.answerMaxLength)
            .join('')
        : ''
    return {answer, key: v.key}
  } catch {
    return null
  }
}

/** Parses a finds counter value. */
export function parseFinds(raw: string | null | undefined): number {
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** Pure: the impact card, or null when the answer's tile is not (or no longer) on the board. */
export function buildImpact(
  board: StoredBoard,
  rec: AuthorRecord | null,
  finds: number,
  view: GuessView | null,
): AuthorImpact | null {
  if (!rec || board.seeded) return null
  const tiles = visibleTiles(board)
  const idx = tiles.findIndex(t => t.key === rec.key)
  const tile = idx >= 0 ? tiles[idx] : undefined
  if (!tile) return null
  return {
    rank: idx + 1,
    label: tile.label,
    answer: rec.answer || tile.label,
    coAuthors: Math.max(0, tile.count - 1),
    finds: Math.max(0, finds),
    youFound: view?.tiles[idx]?.found === true,
  }
}

/** The tile a hit at `tileIndex` refers to, if the view confirms it is found. */
export function hitTile(
  board: StoredBoard,
  view: GuessView,
  tileIndex: number | null,
): StoredTile | null {
  if (tileIndex === null || !Number.isInteger(tileIndex) || tileIndex < 0) {
    return null
  }
  const tile = visibleTiles(board)[tileIndex]
  if (!tile || view.tiles[tileIndex]?.found !== true) return null
  return tile
}

// ------------------------------------------------------------------ redis helpers

export async function countFind(postDay: number, key: string): Promise<void> {
  const k = AIK.finds(postDay)
  const n = await redis.hIncrBy(k, key, 1)
  if (n === 1) await redis.expire(k, userDataTtlSeconds)
}

async function impactFor(
  board: StoredBoard,
  postDay: number,
  userId: string,
  view: GuessView | null,
): Promise<AuthorImpact | null> {
  if (board.seeded) return null
  const rec = parseAuthorRecord(
    await redis.hGet(K.yourAnswer(board.day), userId),
  )
  if (!rec || !visibleTiles(board).some(t => t.key === rec.key)) return null
  const finds = parseFinds(await redis.hGet(AIK.finds(postDay), rec.key))
  return buildImpact(board, rec, finds, view)
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = AIK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > IMPACT_READS_PER_MINUTE
}

// ------------------------------------------------------------------ route

registerRoute(
  'api/f/author-impact/me',
  'GET',
  async (req): Promise<AuthorImpactRsp> => {
    if (!req.userId) {
      throw new FeatureError(
        401,
        'login_required',
        'Log in to see how your answer did.',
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
    const g = stored ? settleGuess(board, stored, now).g : null
    if (!g || g.status === 'playing') {
      throw new FeatureError(
        409,
        'closed',
        'Finish this board to see how your answer did.',
      )
    }
    const view = toGuessView(board, g)
    return {impact: await impactFor(board, req.postDay, req.userId, view)}
  },
)

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  if (c.result === 'hit') {
    const tile = hitTile(c.board, c.view, c.tileIndex)
    if (tile) {
      try {
        await countFind(c.postDay, tile.key)
      } catch (err) {
        console.error('author-impact: count failed', err)
      }
    }
  }
  if (c.view.status === 'playing') return undefined
  const out: AuthorImpactExtras = {
    impact: await impactFor(c.board, c.postDay, c.userId, c.view),
  }
  return out
})

onStateExtras(ID, async c => {
  if (!c.board || !c.guess || !c.userId || c.guess.status === 'playing') {
    return undefined
  }
  const out: AuthorImpactExtras = {
    impact: await impactFor(c.board, c.postDay, c.userId, c.guess),
  }
  return out
})

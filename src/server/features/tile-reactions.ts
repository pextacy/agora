// Feature "tile-reactions": once a player's game is over they can react to each revealed tile
// with one of five emojis (one per tile, changeable or removable). The player's own reactions are
// one JSON record per post (compare-and-set under WATCH, TTL userDataTtlSeconds); the crowd's
// totals are a per-post hash of "<tileKey>|<reaction>" -> count moved with atomic HINCRBY only
// after the player's record committed, so a double-submit can never count twice.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  emptyTileReactionCounts,
  isTileReactionId,
  TILE_REACTION_IDS,
  type TileReactionId,
  type TileReactionsExtras,
  type TileReactionsSummaryRsp,
  type TileReactionTile,
  type TileReactRsp,
} from '../../shared/features/tile-reactions.ts'
import {toPosInt} from '../../shared/util.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getGuess, settleGuess, toGuessView, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  type Json,
  onFinish,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'tile-reactions'
/** Reaction changes allowed per user per minute. */
export const REACTIONS_PER_MINUTE = 40
const MAX_TX_ATTEMPTS = 3
/** Longest tile label accepted for the "is this still the same tile" check. */
const MAX_LABEL_LENGTH = 200

export const TRK = {
  /** string: JSON {tileKey: reactionId} for a player on the post of `postDay`. TTL userDataTtlSeconds. */
  mine: (postDay: number, userId: string) =>
    `agora:f:tile-reactions:post:${postDay}:user:${userId}`,
  /** hash: "<tileKey>|<reactionId>" -> count for the post of `postDay`. TTL userDataTtlSeconds. */
  counts: (postDay: number) => `agora:f:tile-reactions:post:${postDay}:counts`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:tile-reactions:rl:${userId}:${minute}`,
}

/** A player's reactions on one post: tile key -> reaction. */
export type MyReactions = Record<string, TileReactionId>

// ------------------------------------------------------------------ pure helpers

/** Hash field of one (tile, reaction) counter. Tile keys are normalised text without '|'. */
export const countField = (tileKey: string, reaction: TileReactionId) =>
  `${tileKey}|${reaction}`

/** Parses a stored record, dropping anything malformed. */
export function parseMine(raw: string | null | undefined): MyReactions {
  if (!raw) return {}
  try {
    const v: unknown = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
    const out: MyReactions = {}
    for (const [k, r] of Object.entries(v as Record<string, unknown>)) {
      if (k && isTileReactionId(r)) out[k] = r
    }
    return out
  } catch (err) {
    console.error('tile-reactions: bad JSON in redis', err)
    return {}
  }
}

/** Counter changes for one player switching a tile from `prev` to `next`. */
export function reactionDelta(
  tileKey: string,
  prev: TileReactionId | null,
  next: TileReactionId | null,
): {field: string; by: number}[] {
  if (prev === next) return []
  const out: {field: string; by: number}[] = []
  if (prev) out.push({field: countField(tileKey, prev), by: -1})
  if (next) out.push({field: countField(tileKey, next), by: 1})
  return out
}

/**
 * Pure: the extras payload for a finished game. Tiles keep board rank order (rank matches
 * GuessView.tiles); tiles a mod removed are left out.
 */
export function buildExtras(
  board: StoredBoard,
  view: GuessView,
  counts: Record<string, string>,
  mine: MyReactions,
  canReact: boolean,
): TileReactionsExtras {
  const tiles: TileReactionTile[] = visibleTiles(board).map((t, i) => {
    const c = emptyTileReactionCounts()
    let total = 0
    for (const id of TILE_REACTION_IDS) {
      const n = toPosInt(counts[countField(t.key, id)])
      c[id] = n
      total += n
    }
    return {
      rank: i + 1,
      label: t.label,
      share: t.share,
      found: view.tiles[i]?.found ?? false,
      counts: c,
      total,
      mine: canReact ? (mine[t.key] ?? null) : null,
    }
  })
  return {
    canReact,
    tiles,
    totalReactions: tiles.reduce((a, t) => a + t.total, 0),
  }
}

/** Validates a react request body; throws FeatureError on bad input. */
export function parseReactBody(body: Record<string, unknown>): {
  rank: number
  label: string | null
  reaction: TileReactionId | null
} {
  const rank = body.rank
  if (
    typeof rank !== 'number' ||
    !Number.isInteger(rank) ||
    rank < 1 ||
    rank > 100
  ) {
    throw new FeatureError(400, 'empty', 'Pick a tile to react to.')
  }
  const reaction = body.reaction
  if (reaction !== null && !isTileReactionId(reaction)) {
    throw new FeatureError(400, 'empty', 'Pick one of the five reactions.')
  }
  let label: string | null = null
  if (body.label !== undefined && body.label !== null) {
    if (typeof body.label !== 'string') {
      throw new FeatureError(400, 'empty', 'Bad tile label.')
    }
    if (body.label.length > MAX_LABEL_LENGTH) {
      throw new FeatureError(400, 'too_long', 'Bad tile label.')
    }
    label = body.label
  }
  return {rank, label, reaction}
}

// ------------------------------------------------------------------ redis helpers

async function readCounts(postDay: number): Promise<Record<string, string>> {
  return (await redis.hGetAll(TRK.counts(postDay))) ?? {}
}

async function readMine(postDay: number, userId: string): Promise<MyReactions> {
  return parseMine(await redis.get(TRK.mine(postDay, userId)))
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`tile-reactions: expire ${key} failed`, err)
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TRK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > REACTIONS_PER_MINUTE
}

/** Compare-and-set of the player's record (WATCH/MULTI/EXEC, like guess.ts). */
async function commit(
  key: string,
  before: string | null | undefined,
  next: string,
): Promise<boolean> {
  const prev = before ?? undefined
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    // No transaction slot: the key is per user, so only that user's own double-submit races.
    console.error('tile-reactions: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    await redis.set(key, next)
    await expireSafe(key)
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
    if (ok) await expireSafe(key)
    return ok
  } catch (err) {
    console.error('tile-reactions: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('tile-reactions: discard failed', discardErr)
    }
    return false
  }
}

async function applyDelta(
  postDay: number,
  delta: {field: string; by: number}[],
): Promise<void> {
  if (delta.length === 0) return
  const key = TRK.counts(postDay)
  for (const d of delta) await redis.hIncrBy(key, d.field, d.by)
  await expireSafe(key)
}

async function requireBoard(postDay: number): Promise<StoredBoard> {
  const board = await getBoard(postDay - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board here yet.')
  }
  return board
}

/** The player's finished game view, or a 409 while they are still playing / never played. */
async function requireFinished(
  board: StoredBoard,
  postDay: number,
  userId: string,
): Promise<GuessView> {
  const stored = await getGuess(postDay, userId)
  const g = stored ? settleGuess(board, stored, Date.now()).g : null
  if (!g || g.status === 'playing') {
    throw new FeatureError(
      409,
      'closed',
      'Finish the game to react to the answers.',
    )
  }
  return toGuessView(board, g)
}

async function extrasFor(
  board: StoredBoard,
  view: GuessView,
  postDay: number,
  userId: string,
): Promise<TileReactionsExtras> {
  const [counts, mine] = await Promise.all([
    readCounts(postDay),
    readMine(postDay, userId),
  ])
  return buildExtras(board, view, counts, mine, true)
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/tile-reactions/react', 'POST', async req => {
  const userId = requireUser(req, 'react')
  const input = parseReactBody(req.body)
  const now = Date.now()
  const board = await requireBoard(req.postDay)
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many reactions. Try again in a minute.',
    )
  }
  const view = await requireFinished(board, req.postDay, userId)
  const tile = visibleTiles(board)[input.rank - 1]
  if (!tile || (input.label !== null && input.label !== tile.label)) {
    throw new FeatureError(
      404,
      'not_found',
      'That answer changed. Refresh and try again.',
    )
  }
  const key = TRK.mine(req.postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const mine = parseMine(before)
    const prev = mine[tile.key] ?? null
    if (prev === input.reaction) {
      const rsp: TileReactRsp = {
        extras: await extrasFor(board, view, req.postDay, userId),
      }
      return rsp
    }
    const next: MyReactions = {...mine}
    if (input.reaction) next[tile.key] = input.reaction
    else delete next[tile.key]
    if (!(await commit(key, before, JSON.stringify(next)))) continue
    try {
      await applyDelta(
        req.postDay,
        reactionDelta(tile.key, prev, input.reaction),
      )
    } catch (err) {
      // The player's own record is saved; the crowd total is off by one at worst.
      console.error('tile-reactions: count update failed', err)
    }
    const rsp: TileReactRsp = {
      extras: await extrasFor(board, view, req.postDay, userId),
    }
    return rsp
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another reaction. Please try again.',
  )
})

registerRoute('api/f/tile-reactions/summary', 'GET', async req => {
  const userId = requireUser(req, 'react')
  const board = await requireBoard(req.postDay)
  const view = await requireFinished(board, req.postDay, userId)
  const rsp: TileReactionsSummaryRsp = {
    extras: await extrasFor(board, view, req.postDay, userId),
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

/** Payload once the game is over (undefined while playing so nothing is spoiled). */
async function hookExtras(
  board: StoredBoard | null,
  view: GuessView | null,
  postDay: number,
  userId: string | null,
): Promise<Json | undefined> {
  if (!board || !view || !userId || view.status === 'playing') return undefined
  return (await extrasFor(board, view, postDay, userId)) as unknown as Json
}

onStateExtras(ID, c => hookExtras(c.board, c.guess, c.postDay, c.userId))

onGuessExtras(ID, c => hookExtras(c.board, c.view, c.postDay, c.userId))

onFinish(ID, c => hookExtras(c.board, c.view, c.postDay, c.userId))

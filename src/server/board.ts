import {redis} from '@devvit/web/server'
import {
  applyModDecisions,
  buildBoard,
  clusterAnswers,
  seedBoard,
} from '../cluster/index.ts'
import type {Cluster, ModDecisions, StoredTile} from '../cluster/types.ts'
import {limits, prompts, type SeedPrompt} from './config.ts'
import {findSpecialSeed} from './hooks.ts'
import {K} from './keys.ts'

/** Server-only board for one day's answers (played on the post of day + 1). */
export type StoredBoard = {
  day: number
  prompt: string
  seeded: boolean
  total: number
  tiles: StoredTile[]
  /** Tile keys removed by mods after publish. */
  removed: string[]
  /**
   * Share of each removed tile, so players who found it before the removal keep
   * those points. Optional: boards saved before this field existed lack it.
   */
  removedShares?: Record<string, number>
}

/** Minimum qualifying tiles for a real (non-seeded) board. */
const MIN_REAL_TILES = 3

function parseJson<T>(raw: string | undefined | null): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch (err) {
    console.error('board: bad JSON in redis', err)
    return null
  }
}

export async function getBoard(day: number): Promise<StoredBoard | null> {
  const board = parseJson<StoredBoard>(await redis.get(K.board(day)))
  if (!board || !Array.isArray(board.tiles)) return null
  return {...board, removed: Array.isArray(board.removed) ? board.removed : []}
}

export async function saveBoard(board: StoredBoard): Promise<void> {
  await redis.set(K.board(board.day), JSON.stringify(board))
}

/**
 * Pure: `board` with the tiles in `keys` hidden. Players' found tiles are stored by key, so the
 * remaining tiles keep their identity; a removed tile's share is kept in `removedShares` so
 * points already earned stay.
 */
export function withTilesRemoved(
  board: StoredBoard,
  keys: readonly string[],
): StoredBoard {
  let next = board
  for (const key of keys) {
    const tile = next.tiles.find(t => t.key === key)
    next = {
      ...next,
      tiles: next.tiles.filter(t => t.key !== key),
      removed: next.removed.includes(key)
        ? next.removed
        : [...next.removed, key],
      removedShares: tile
        ? {...next.removedShares, [key]: tile.share}
        : next.removedShares,
    }
  }
  return next
}

const REMOVE_ATTEMPTS = 6

/**
 * Removes a tile from a published board. Safe under concurrent removals (mod menu, auto-hide,
 * blocklist): the read-modify-write is a WATCH/MULTI/EXEC on the board key, retried on conflict,
 * so one removal never re-adds a tile another removal just hid.
 */
export async function removeTile(
  day: number,
  key: string,
): Promise<StoredBoard | null> {
  const boardKey = K.board(day)
  for (let attempt = 0; attempt < REMOVE_ATTEMPTS; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>>
    try {
      tx = await redis.watch(boardKey)
    } catch (err) {
      // No transaction slot: write, then verify both our removal and any earlier ones survived.
      console.error('board: watch failed; removing with verify-and-retry', err)
      const board = await getBoard(day)
      if (!board) return null
      const next = withTilesRemoved(board, [key])
      await saveBoard(next)
      const after = await getBoard(day)
      if (!after) return null
      if (
        after.removed.includes(key) &&
        board.removed.every(k => after.removed.includes(k))
      ) {
        return after
      }
      continue
    }
    try {
      const board = await getBoard(day)
      if (!board) {
        await tx.unwatch()
        return null
      }
      const next = withTilesRemoved(board, [key])
      await tx.multi()
      await tx.set(boardKey, JSON.stringify(next))
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) return next
    } catch (err) {
      console.error('board: removeTile transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('board: discard failed', discardErr)
      }
    }
  }
  throw Error(`removeTile(${day}, ${key}): too many conflicting writes`)
}

export function previewClusters(
  answers: readonly string[],
  decisions: ModDecisions | null,
): Cluster[] {
  return applyModDecisions(clusterAnswers(answers), decisions)
}

export async function getModDecisions(
  day: number,
): Promise<ModDecisions | null> {
  const d = parseJson<Partial<ModDecisions>>(
    await redis.get(K.modDecisions(day)),
  )
  if (!d) return null
  return {
    rejected: Array.isArray(d.rejected) ? d.rejected : [],
    merges: Array.isArray(d.merges) ? d.merges : [],
  }
}

export async function saveModDecisions(
  day: number,
  d: ModDecisions,
): Promise<void> {
  await redis.set(K.modDecisions(day), JSON.stringify(d))
}

function findSeed(promptId: string): SeedPrompt | null {
  if (!promptId) return null
  if (prompts.prologue.id === promptId) return prompts.prologue
  const own = prompts.prompts.find(p => p.id === promptId)
  if (own) return own
  // Dated special prompts (holidays) carry their own seed answers.
  const special = findSpecialSeed(promptId)
  return special
    ? {id: special.promptId, prompt: special.prompt, seed: special.seed}
    : null
}

/** Seed prompt for a day whose own prompt has no seed (mod-queued). */
function fallbackSeed(day: number): SeedPrompt {
  const len = prompts.prompts.length
  if (day <= 0 || len === 0) return prompts.prologue
  return prompts.prompts[(day - 1) % len] ?? prompts.prologue
}

/**
 * Pure: builds the board for `day` from that day's answers. Falls back to a seeded board
 * when there are too few answers or too few qualifying clusters.
 */
export function buildStoredBoard(args: {
  day: number
  prompt: string
  promptId: string
  answers: readonly string[]
  decisions: ModDecisions | null
  /** Overrides from feature hooks (subreddit settings); defaults to config/limits.json. */
  config?: Partial<{
    boardSize: number
    minAnswersForRealBoard: number
    minClusterCount: number
  }>
}): {board: StoredBoard; ranked: Cluster[]} {
  const {day, prompt, promptId, answers, decisions} = args
  const boardSize = args.config?.boardSize ?? limits.boardSize
  const minAnswers =
    args.config?.minAnswersForRealBoard ?? limits.minAnswersForRealBoard
  const minCount = args.config?.minClusterCount ?? limits.minClusterCount
  if (answers.length >= minAnswers) {
    const built = buildBoard(previewClusters(answers, decisions), {
      size: boardSize,
      minCount,
    })
    if (built.tiles.length >= MIN_REAL_TILES) {
      return {
        board: {
          day,
          prompt,
          seeded: false,
          total: built.total,
          tiles: built.tiles,
          removed: [],
        },
        ranked: built.ranked,
      }
    }
  }
  const own = findSeed(promptId)
  const seed = own ?? fallbackSeed(day)
  const built = seedBoard(seed.seed, boardSize)
  return {
    board: {
      day,
      prompt: own ? prompt : seed.prompt,
      seeded: true,
      total: built.total,
      tiles: built.tiles,
      removed: [],
    },
    ranked: [],
  }
}

import {redis} from '@devvit/web/server'
import {answerKey, isRepeatMiss, matchGuess} from '../cluster/index.ts'
import type {StoredTile} from '../cluster/types.ts'
import type {
  ErrorCode,
  GuessResult,
  GuessStatus,
  GuessView,
  TileView,
} from '../shared/api.ts'
import {getBoard, type StoredBoard} from './board.ts'
import {limits, userDataTtlSeconds} from './config.ts'
import {runGuessConfig} from './hooks.ts'
import {K} from './keys.ts'
import {filterGuess} from './moderation.ts'

/** Server-only guess state for one player on one post (JSON in K.guess). */
export type StoredGuess = {
  /**
   * Keys of the tiles found, in the order found. Keys (not positions) so a mod
   * removing a tile mid-day cannot shift what a player has found. Older saves
   * held visible-tile indexes; they are upgraded on read (see foundKeys).
   */
  found: string[]
  /** Wrong guesses as typed (trimmed). */
  misses: string[]
  /** Normalised keys of the misses, for repeat detection. */
  missKeys: string[]
  history: ('hit' | 'miss')[]
  status: GuessStatus
  finishedAt: number | null
  /** Strikes allowed for this player, fixed at the first guess (hooks: hard mode, settings). */
  strikesMax?: number
}

export type ApplyGuessResult = {
  g: StoredGuess
  result: GuessResult
  tileIndex: number | null
  finishedNow: boolean
}

export type MakeGuessResult =
  | {
      result: GuessResult
      tileIndex: number | null
      view: GuessView
      finishedNow: boolean
    }
  | {error: ErrorCode; message: string}

/** Optimistic-transaction retries before giving up with a retryable error. */
const MAX_TX_ATTEMPTS = 2

function emptyGuess(): StoredGuess {
  return {
    found: [],
    misses: [],
    missKeys: [],
    history: [],
    status: 'playing',
    finishedAt: null,
  }
}

/** Tiles still on the board (mod-removed tiles filtered out); index = rank - 1. */
export function visibleTiles(board: StoredBoard): StoredTile[] {
  const removed = new Set(board.removed)
  return board.tiles.filter(t => !removed.has(t.key))
}

/** Found tile keys, upgrading legacy index entries against the visible tiles. */
function foundKeys(tiles: readonly StoredTile[], g: StoredGuess): string[] {
  const out: string[] = []
  for (const f of g.found as unknown[]) {
    const k = typeof f === 'number' ? tiles[f]?.key : f
    if (typeof k === 'string' && !out.includes(k)) out.push(k)
  }
  return out
}

/** Score: shares of found tiles, including tiles a mod removed after they were found. */
function scoreOf(
  board: StoredBoard,
  tiles: readonly StoredTile[],
  found: readonly string[],
): number {
  const set = new Set(found)
  let score = 0
  for (const t of tiles) if (set.has(t.key)) score += t.share
  for (const [k, share] of Object.entries(board.removedShares ?? {})) {
    if (set.has(k)) score += share
  }
  return score
}

function allFound(tiles: readonly StoredTile[], found: readonly string[]) {
  const set = new Set(found)
  return tiles.length > 0 && tiles.every(t => set.has(t.key))
}

/**
 * Pure: normalises a stored guess against the current board. Upgrades legacy
 * index-based `found`, and finishes the game as won when every visible tile is
 * found (a mod removed the only tile the player had left).
 */
export function settleGuess(
  board: StoredBoard,
  g: StoredGuess,
  now: number,
): {g: StoredGuess; finishedNow: boolean} {
  const tiles = visibleTiles(board)
  const found = foundKeys(tiles, g)
  const done = g.status === 'playing' && allFound(tiles, found)
  return {
    g: {
      ...g,
      found,
      status: done ? 'won' : g.status,
      finishedAt: done ? now : g.finishedAt,
    },
    finishedNow: done,
  }
}

/** Pure: the player-facing view. Hidden tiles have label/share null while playing. */
export function toGuessView(
  board: StoredBoard,
  g: StoredGuess | null,
): GuessView {
  const guess = settleGuess(board, g ?? emptyGuess(), 0).g
  const tiles = visibleTiles(board)
  const found = new Set(guess.found)
  const over = guess.status !== 'playing'
  const views: TileView[] = tiles.map((t, i) => {
    const isFound = found.has(t.key)
    const show = isFound || over
    return {
      rank: i + 1,
      label: show ? t.label : null,
      share: show ? t.share : null,
      found: isFound,
    }
  })
  return {
    boardDay: board.day,
    prompt: board.prompt,
    seeded: board.seeded,
    totalAnswers: board.total,
    strikesMax: guess.strikesMax ?? limits.strikes,
    strikes: guess.misses.length,
    status: guess.status,
    score: scoreOf(board, tiles, guess.found),
    tiles: views,
    misses: [...guess.misses],
    history: [...guess.history],
  }
}

/** Pure game engine: applies one guess to a player's state. */
export function applyGuess(
  board: StoredBoard,
  stored: StoredGuess,
  raw: string,
  strikesMax: number,
  now: number,
): ApplyGuessResult {
  const settled = settleGuess(board, stored, now)
  const g = settled.g
  if (settled.finishedNow) {
    // Board changed under the player (tile removed): the game is already won.
    return {g, result: 'invalid', tileIndex: null, finishedNow: true}
  }
  const same = (result: GuessResult, tileIndex: number | null = null) => ({
    g,
    result,
    tileIndex,
    finishedNow: false,
  })
  if (g.status !== 'playing') return same('invalid')

  const filtered = filterGuess(raw, limits.guessMaxLength)
  if (!filtered.ok) return same('invalid')
  const clean = filtered.clean
  const key = answerKey(clean)
  if (!key) return same('invalid')

  const tiles = visibleTiles(board)
  const index = matchGuess(clean, tiles)
  const tile = index >= 0 ? tiles[index] : undefined

  if (tile) {
    if (g.found.includes(tile.key)) return same('repeat', index)
    const found = [...g.found, tile.key]
    const won = allFound(tiles, found)
    return {
      g: {
        ...g,
        found,
        history: [...g.history, 'hit'],
        status: won ? 'won' : 'playing',
        finishedAt: won ? now : null,
      },
      result: 'hit',
      tileIndex: index,
      finishedNow: won,
    }
  }

  if (isRepeatMiss(clean, g.missKeys)) return same('repeat')
  const misses = [...g.misses, clean]
  const lost = misses.length >= strikesMax
  return {
    g: {
      ...g,
      misses,
      missKeys: [...g.missKeys, key],
      history: [...g.history, 'miss'],
      status: lost ? 'lost' : 'playing',
      finishedAt: lost ? now : null,
    },
    result: 'miss',
    tileIndex: null,
    finishedNow: lost,
  }
}

function parseGuess(raw: string | undefined | null): StoredGuess | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as StoredGuess
  } catch (err) {
    console.error('guess: bad JSON in redis', err)
    return null
  }
}

export async function getGuess(
  postDay: number,
  userId: string,
): Promise<StoredGuess | null> {
  return parseGuess(await redis.get(K.guess(postDay, userId)))
}

/** Counts this request against the per-minute guess bucket; true when over the limit. */
async function isRateLimited(userId: string, now: number): Promise<boolean> {
  const minute = Math.floor(now / 60_000)
  const key = K.rateLimit('guess', userId, minute)
  const count = await redis.incrBy(key, 1)
  if (count === 1) await redis.expire(key, 120)
  return count > limits.guessesPerMinute
}

const gameOver = {
  error: 'game_over',
  message: 'This game is over. Come back tomorrow for a new board.',
} as const

/** SET clears a key's TTL, so the retention clock is restarted after every write. Never throws. */
async function expireGuess(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error('guess: expire failed', err)
  }
}

/**
 * Writes `next` only if the key still holds `before`. Returns false on a
 * conflict or a failed transaction (the caller re-reads and retries).
 */
async function commit(
  key: string,
  before: string | undefined,
  next: string,
): Promise<boolean> {
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    // No transaction slot (per-install cap): compare-then-set without WATCH.
    // The key is per user, so only that user's own double-submit can race here.
    console.error('guess: watch failed; using compare-then-set', err)
    if ((await redis.get(key)) !== before) return false
    await redis.set(key, next)
    await expireGuess(key)
    return true
  }
  try {
    const current = await redis.get(key)
    if (current !== before) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next)
    const out: unknown[] | null = await tx.exec()
    const ok = Array.isArray(out) && out.length > 0
    if (ok) await expireGuess(key)
    return ok
  } catch (err) {
    console.error('guess: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('guess: discard failed', discardErr)
    }
    return false
  }
}

const busy = {
  error: 'rate_limited',
  message: 'That guess collided with another one. Please try again.',
} as const

export async function makeGuess(
  postDay: number,
  userId: string,
  raw: string,
  now: number,
): Promise<MakeGuessResult> {
  const board = await getBoard(postDay - 1)
  if (!board) {
    return {error: 'no_board', message: 'There is no board to guess yet.'}
  }
  const key = K.guess(postDay, userId)
  let before = await redis.get(key)
  const status = parseGuess(before)?.status ?? 'playing'
  if (status !== 'playing') return gameOver
  if (await isRateLimited(userId, now)) {
    return {
      error: 'rate_limited',
      message: 'Too many guesses. Try again in a minute.',
    }
  }

  for (let attempt = 0; attempt <= MAX_TX_ATTEMPTS; attempt++) {
    const parsed = parseGuess(before)
    const g = parsed ?? emptyGuess()
    if (g.status !== 'playing') return gameOver
    if (g.strikesMax === undefined) {
      g.strikesMax = (
        await runGuessConfig({postDay, userId}, {strikesMax: limits.strikes})
      ).strikesMax
    }
    const applied = applyGuess(board, g, raw, g.strikesMax, now)
    const changed =
      applied.result === 'hit' ||
      applied.result === 'miss' ||
      applied.finishedNow
    if (changed && !(await commit(key, before, JSON.stringify(applied.g)))) {
      before = await redis.get(key)
      continue
    }
    return {
      result: applied.result,
      tileIndex: applied.tileIndex,
      view: toGuessView(board, applied.g),
      finishedNow: applied.finishedNow,
    }
  }
  // Never write blindly: a lost update could drop a hit/strike or un-finish a game.
  return busy
}

/**
 * Reads a player's guess and, if a mod removed the last tile they had left,
 * persists the win. Returns finishedNow so the caller can record the finish
 * (leaderboard + streak) exactly once.
 */
export async function settleStoredGuess(
  postDay: number,
  userId: string,
  board: StoredBoard,
  now: number,
): Promise<{g: StoredGuess | null; finishedNow: boolean}> {
  const key = K.guess(postDay, userId)
  const before = await redis.get(key)
  const g = parseGuess(before)
  if (!g) return {g: null, finishedNow: false}
  const settled = settleGuess(board, g, now)
  if (!settled.finishedNow) return {g: settled.g, finishedNow: false}
  const ok = await commit(key, before, JSON.stringify(settled.g))
  return ok ? settled : {g: settled.g, finishedNow: false}
}

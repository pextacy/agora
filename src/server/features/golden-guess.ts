// Feature "golden-guess": once per game a player can arm a golden charge (POST
// api/f/golden-guess/arm). The next counted guess after arming spends it: a hit earns
// GOLDEN_BONUS_PERCENT of that tile's share on the final score (onScoreAdjust), a miss earns
// nothing. Repeats and invalid guesses do not count, exactly like strikes.
//
// Resolution is derived from the stored guess, not from the request: the record keeps the number
// of counted guesses made when the charge was armed (`armedAt`), so history[armedAt] is the golden
// guess and, for a hit, found[hits before it] is the tile. That makes resolution deterministic and
// idempotent, so it can run in onGuessExtras, onScoreAdjust (the finishing guess runs the finish
// path before guess extras) and onStateExtras (self-heal after a hook timeout) without disagreeing.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  GOLDEN_BONUS_PERCENT,
  type GoldenArmRsp,
  type GoldenGuessExtras,
  type GoldenStatus,
  goldenBonus,
} from '../../shared/features/golden-guess.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {type StoredGuess, settleGuess, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onGuessExtras,
  onScoreAdjust,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = 'golden-guess'
/** Arm/disarm requests allowed per user per minute. */
const ACTIONS_PER_MINUTE = 20
const MAX_TX_ATTEMPTS = 3

export const GK = {
  /** string: JSON StoredGolden for a player on the post of `postDay`. TTL userDataTtlSeconds. */
  record: (postDay: number, userId: string) =>
    `agora:f:golden-guess:post:${postDay}:${userId}`,
  /** string counter with TTL: per-minute action bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:golden-guess:rl:${userId}:${minute}`,
}

export type StoredGolden = {
  status: GoldenStatus
  /** Counted guesses (history length) when the charge was armed; null unless armed/spent. */
  armedAt: number | null
  /** Key of the tile a golden hit found. */
  tileKey: string | null
  bonus: number
  at: number
}

const STATUSES: readonly GoldenStatus[] = ['ready', 'armed', 'hit', 'miss']

export function emptyGolden(): StoredGolden {
  return {status: 'ready', armedAt: null, tileKey: null, bonus: 0, at: 0}
}

// ------------------------------------------------------------------ pure helpers

/** Tolerant parse of the stored record; anything malformed reads as an unused charge. */
export function parseGolden(raw: string | undefined | null): StoredGolden {
  if (!raw) return emptyGolden()
  try {
    const v = JSON.parse(raw) as Partial<StoredGolden> | null
    if (!v || typeof v !== 'object') return emptyGolden()
    const status = STATUSES.includes(v.status as GoldenStatus)
      ? (v.status as GoldenStatus)
      : 'ready'
    const armedAt =
      typeof v.armedAt === 'number' &&
      Number.isInteger(v.armedAt) &&
      v.armedAt >= 0
        ? v.armedAt
        : null
    if (status !== 'ready' && armedAt === null) return emptyGolden()
    const bonus =
      status === 'hit' &&
      typeof v.bonus === 'number' &&
      Number.isFinite(v.bonus)
        ? Math.max(0, Math.min(100, Math.round(v.bonus)))
        : 0
    return {
      status,
      armedAt: status === 'ready' ? null : armedAt,
      tileKey:
        status === 'hit' && typeof v.tileKey === 'string' ? v.tileKey : null,
      bonus,
      at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
    }
  } catch (err) {
    console.error('golden-guess: bad JSON in redis', err)
    return emptyGolden()
  }
}

/** Share of a tile by key, including tiles a mod removed after the board was published. */
export function shareOf(board: StoredBoard, key: string): number {
  const tile = board.tiles.find(t => t.key === key)
  if (tile && !board.removed.includes(key)) return tile.share
  const removed = board.removedShares?.[key]
  if (typeof removed === 'number') return removed
  return tile?.share ?? 0
}

/**
 * Pure: spends an armed charge once the stored guess has a counted guess at index `armedAt`.
 * Returns null when nothing changes (not armed, or the golden guess has not happened yet).
 * `g` must be settled (found holds tile keys in the order found).
 */
export function resolveGolden(
  rec: StoredGolden,
  g: Pick<StoredGuess, 'found' | 'history'>,
  board: StoredBoard,
  now: number,
): StoredGolden | null {
  if (rec.status !== 'armed' || rec.armedAt === null) return null
  const outcome = g.history[rec.armedAt]
  if (outcome === undefined) return null
  if (outcome === 'miss') {
    return {...rec, status: 'miss', tileKey: null, bonus: 0, at: now}
  }
  let hitsBefore = 0
  for (let i = 0; i < rec.armedAt; i++) if (g.history[i] === 'hit') hitsBefore++
  const key = g.found[hitsBefore]
  const tileKey = typeof key === 'string' ? key : null
  return {
    ...rec,
    status: 'hit',
    tileKey,
    bonus: tileKey ? goldenBonus(shareOf(board, tileKey)) : 0,
    at: now,
  }
}

/** Pure: the player-facing extras. */
export function toExtras(
  rec: StoredGolden,
  board: StoredBoard,
  view: Pick<GuessView, 'status'> | null,
  loggedIn: boolean,
): GoldenGuessExtras {
  const playing = (view?.status ?? 'playing') === 'playing'
  let rank: number | null = null
  let label: string | null = null
  if (rec.status === 'hit' && rec.tileKey) {
    const tiles = visibleTiles(board)
    const idx = tiles.findIndex(t => t.key === rec.tileKey)
    if (idx >= 0) {
      rank = idx + 1
      label = tiles[idx]?.label ?? null
    }
  }
  return {
    status: rec.status,
    bonus: rec.status === 'hit' ? rec.bonus : 0,
    percent: GOLDEN_BONUS_PERCENT,
    rank,
    label,
    playing,
    canToggle:
      loggedIn && playing && (rec.status === 'ready' || rec.status === 'armed'),
  }
}

// ------------------------------------------------------------------ redis helpers

function parseGuess(raw: string | undefined | null): StoredGuess | null {
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as StoredGuess
    return g &&
      typeof g === 'object' &&
      Array.isArray(g.found) &&
      Array.isArray(g.history) &&
      Array.isArray(g.misses)
      ? g
      : null
  } catch (err) {
    console.error('golden-guess: bad guess JSON in redis', err)
    return null
  }
}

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

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`golden-guess: expire ${key} failed`, err)
  }
}

/**
 * Compare-and-set of `key` (WATCH/MULTI/EXEC). With `guard`, the write also aborts when that
 * other key (the stored guess) no longer holds the value the caller based its decision on.
 * Falls back to compare-then-set when no transaction slot is available.
 */
async function commit(
  key: string,
  before: string | undefined | null,
  next: string,
  guard?: {key: string; value: string | undefined | null},
): Promise<boolean> {
  const prev = before ?? undefined
  const guardOk = async () =>
    !guard ||
    ((await redis.get(guard.key)) ?? undefined) === (guard.value ?? undefined)
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = guard ? await redis.watch(key, guard.key) : await redis.watch(key)
  } catch (err) {
    console.error('golden-guess: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    if (!(await guardOk())) return false
    await redis.set(key, next)
    await expireSafe(key)
    return true
  }
  try {
    const current = (await redis.get(key)) ?? undefined
    if (current !== prev || !(await guardOk())) {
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
    console.error('golden-guess: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('golden-guess: discard failed', discardErr)
    }
    return false
  }
}

/**
 * Reads the record and, if it is armed and the golden guess has happened, persists its
 * resolution. Returns the up-to-date record. Never throws on a lost race: the resolution is
 * deterministic, so whoever wrote first wrote the same outcome.
 */
async function loadResolved(
  postDay: number,
  userId: string,
  board: StoredBoard,
  now: number,
): Promise<StoredGolden> {
  const key = GK.record(postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const rec = parseGolden(before)
    if (rec.status !== 'armed') return rec
    const stored = parseGuess(await redis.get(K.guess(postDay, userId)))
    if (!stored) return rec
    const g = settleGuess(board, stored, now).g
    const next = resolveGolden(rec, g, board, now)
    if (!next) return rec
    if (await commit(key, before, JSON.stringify(next))) return next
  }
  // Still contended: report the computed outcome without persisting; a later call stores it.
  const rec = parseGolden(await redis.get(key))
  const stored = parseGuess(await redis.get(K.guess(postDay, userId)))
  if (rec.status !== 'armed' || !stored) return rec
  return (
    resolveGolden(rec, settleGuess(board, stored, now).g, board, now) ?? rec
  )
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = GK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > ACTIONS_PER_MINUTE
}

const gameOver = () =>
  new FeatureError(
    409,
    'game_over',
    'This game is over. Come back tomorrow for a new board.',
  )

// ------------------------------------------------------------------ routes

registerRoute('api/f/golden-guess/arm', 'POST', async (req: FeatureReq) => {
  const userId = req.userId
  if (!userId) {
    throw new FeatureError(401, 'login_required', 'Log in to play.')
  }
  const armed = req.body.armed
  if (typeof armed !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Say whether to arm the golden guess.')
  }
  const now = Date.now()
  const board = await getBoard(req.postDay - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board to play yet.')
  }
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const guessKey = K.guess(req.postDay, userId)
  const key = GK.record(req.postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    // The commit WATCHes the stored guess too: a guess landing in another tab between this read
    // and the write aborts and retries, so `armedAt` always points at the next counted guess.
    const guessRaw = await redis.get(guessKey)
    const stored = parseGuess(guessRaw) ?? emptyGuess()
    const g = settleGuess(board, stored, now).g
    const before = await redis.get(key)
    let rec = parseGolden(before)
    // An armed charge whose golden guess already happened is spent, not toggleable.
    const resolved = resolveGolden(rec, g, board, now)
    if (resolved) {
      if (!(await commit(key, before, JSON.stringify(resolved)))) continue
      rec = resolved
    }
    if (rec.status === 'hit' || rec.status === 'miss') {
      throw new FeatureError(
        409,
        'game_over',
        'You have already used your golden guess this game.',
      )
    }
    if (g.status !== 'playing') throw gameOver()
    const want: GoldenStatus = armed ? 'armed' : 'ready'
    if (rec.status === want) {
      const rsp: GoldenArmRsp = {extras: toExtras(rec, board, g, true)}
      return rsp
    }
    const next: StoredGolden = armed
      ? {...emptyGolden(), status: 'armed', armedAt: g.history.length, at: now}
      : {...emptyGolden(), at: now}
    const guard = {key: guessKey, value: guessRaw}
    if (!(await commit(key, before, JSON.stringify(next), guard))) continue
    const rsp: GoldenArmRsp = {extras: toExtras(next, board, g, true)}
    return rsp
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another action. Please try again.',
  )
})

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  try {
    const rec = await loadResolved(c.postDay, c.userId, c.board, Date.now())
    return toExtras(rec, c.board, c.view, true)
  } catch (err) {
    console.error('golden-guess: guess extras failed', err)
    return undefined
  }
})

onScoreAdjust(ID, async c => {
  // Runs before guess extras when the golden guess is the one that finishes the game, so it
  // resolves on its own. Throws on Redis errors so the runner retries (never a silent 0).
  const rec = await loadResolved(c.postDay, c.userId, c.board, Date.now())
  return rec.status === 'hit' ? rec.bonus : 0
})

onStateExtras(ID, async c => {
  if (!c.board) return undefined
  try {
    if (!c.userId) {
      return toExtras(emptyGolden(), c.board, c.guess, false)
    }
    const rec = await loadResolved(c.postDay, c.userId, c.board, Date.now())
    return toExtras(rec, c.board, c.guess, true)
  } catch (err) {
    console.error('golden-guess: state extras failed', err)
    return undefined
  }
})

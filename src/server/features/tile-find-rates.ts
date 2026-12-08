// Feature "tile-find-rates": per-tile find counts among the players who finished a board. Each
// fresh finish is counted once (onFinish): a per-post hash holds the finisher total plus, per tile
// key, how many finishers found it and how many wrong guesses they had made before finding it
// (misses-to-find). A per-post userId marker hash (hSetNX) makes counting idempotent, so a finish
// seen again (self-heal on state, leaderboard backfill on the route) never counts twice. Counters
// are atomic hIncrBy. Everything comes from server state (board, stored guess), never the client.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  isRare,
  percentOf,
  RARE_FIND_PERCENT,
  type TileFindRate,
  type TileFindRatesRsp,
  type TileFindRatesView,
} from '../../shared/features/tile-find-rates.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  getGuess,
  type StoredGuess,
  settleGuess,
  visibleTiles,
} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = 'tile-find-rates'
/** Today-route reads allowed per user per minute (the card's refresh button). */
const READS_PER_MINUTE = 30
/** Leaderboards up to this size are reconciled into the counts on a route read. */
const BACKFILL_MAX = 500
/** Hash field holding the number of counted finishers. */
const FINISHERS_FIELD = '_finishers'

export const TFK = {
  /**
   * hash: '_finishers' -> count; 'f:<tileKey>' -> finds; 'm:<tileKey>' -> summed misses before
   * those finds; 'n:<tileKey>' -> finds that carried miss data. TTL userDataTtlSeconds.
   */
  counts: (postDay: number) => `agora:f:tile-find-rates:post:${postDay}:counts`,
  /** hash: userId -> '1' once that finish is counted (idempotency). TTL userDataTtlSeconds. */
  counted: (postDay: number) =>
    `agora:f:tile-find-rates:post:${postDay}:counted`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:tile-find-rates:rl:${userId}:${minute}`,
} as const

/** Parsed counts hash. */
export type FindCounts = {
  finishers: number
  finds: Map<string, number>
  /** Summed misses before find, per tile key. */
  missSum: Map<string, number>
  /** Number of finds that contributed to missSum, per tile key. */
  missN: Map<string, number>
}

// ------------------------------------------------------------------ pure helpers

/** Keys of the tiles a view marks as found (view.tiles are the visible tiles, in order). */
export function foundFromView(board: StoredBoard, view: GuessView): string[] {
  const tiles = visibleTiles(board)
  const out: string[] = []
  view.tiles.forEach((t, i) => {
    const key = tiles[i]?.key
    if (t?.found && key && !out.includes(key)) out.push(key)
  })
  return out
}

/**
 * Wrong guesses made before each find, from a stored guess: the i-th 'hit' in history is the
 * i-th key in `found`. Returns an empty map when the two disagree (legacy saves, a win settled
 * by a mod removing the last tile), so bad data never skews the averages.
 */
export function missesBeforeFinds(
  g: Pick<StoredGuess, 'found' | 'history'> | null | undefined,
): Map<string, number> {
  const out = new Map<string, number>()
  if (!g || !Array.isArray(g.found) || !Array.isArray(g.history)) return out
  const found = g.found.filter((k): k is string => typeof k === 'string')
  const hits = g.history.filter(x => x === 'hit').length
  if (hits !== found.length || found.length !== g.found.length) return out
  let misses = 0
  let hit = 0
  for (const step of g.history) {
    if (step === 'miss') misses++
    else if (step === 'hit') {
      const key = found[hit++]
      if (key !== undefined && !out.has(key)) out.set(key, misses)
    }
  }
  return out
}

function toCount(v: string | undefined): number {
  if (v === undefined || !/^\d+$/.test(v)) return 0
  const n = Number.parseInt(v, 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** Parses the counts hash, dropping malformed fields. */
export function parseCounts(
  raw: Record<string, string> | null | undefined,
): FindCounts {
  const out: FindCounts = {
    finishers: 0,
    finds: new Map(),
    missSum: new Map(),
    missN: new Map(),
  }
  for (const [field, value] of Object.entries(raw ?? {})) {
    if (field === FINISHERS_FIELD) {
      out.finishers = toCount(value)
      continue
    }
    const kind = field.slice(0, 2)
    const key = field.slice(2)
    if (!key) continue
    const n = toCount(value)
    if (n <= 0) continue
    if (kind === 'f:') out.finds.set(key, n)
    else if (kind === 'm:') out.missSum.set(key, n)
    else if (kind === 'n:') out.missN.set(key, n)
  }
  return out
}

/**
 * Rates as the owner of `mine` sees them. When `addSelf` is set (the owner's finish is not in
 * the counts yet), they are added on the fly so you always count yourself.
 */
export function buildView(
  postDay: number,
  board: StoredBoard,
  counts: FindCounts,
  mine: ReadonlySet<string>,
  addSelf = false,
): TileFindRatesView {
  const finishers = Math.max(1, counts.finishers + (addSelf ? 1 : 0))
  const tiles: TileFindRate[] = visibleTiles(board).map((t, i) => {
    const isMine = mine.has(t.key)
    let finds = (counts.finds.get(t.key) ?? 0) + (addSelf && isMine ? 1 : 0)
    if (isMine) finds = Math.max(1, finds)
    finds = Math.min(finishers, finds)
    const n = counts.missN.get(t.key) ?? 0
    const sum = counts.missSum.get(t.key) ?? 0
    return {
      rank: i + 1,
      label: t.label,
      share: t.share,
      finds,
      percent: percentOf(finds, finishers),
      mine: isMine,
      rare: isMine && isRare(finds, finishers),
      avgMissesBefore: n > 0 ? Math.round((sum / n) * 10) / 10 : null,
    }
  })
  return {
    postDay,
    finishers,
    tiles,
    rareCount: tiles.filter(t => t.rare).length,
    rareThreshold: RARE_FIND_PERCENT,
  }
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`tile-find-rates: expire ${key} failed`, err)
  }
}

/**
 * Counts one finish once. Returns true when this call counted it. hSetNX on the per-user marker
 * is the idempotency gate; every counter is an atomic hIncrBy.
 */
export async function countFinish(
  postDay: number,
  userId: string,
  foundKeys: readonly string[],
  misses: ReadonlyMap<string, number> = new Map(),
): Promise<boolean> {
  const markerKey = TFK.counted(postDay)
  const fresh = await redis.hSetNX(markerKey, userId, '1')
  if (fresh !== 1) return false
  const countsKey = TFK.counts(postDay)
  const keys = [...new Set(foundKeys.filter(k => typeof k === 'string' && k))]
  const ops: Promise<unknown>[] = [redis.hIncrBy(countsKey, FINISHERS_FIELD, 1)]
  for (const key of keys) {
    ops.push(redis.hIncrBy(countsKey, `f:${key}`, 1))
    const m = misses.get(key)
    if (m !== undefined && Number.isInteger(m) && m >= 0) {
      ops.push(redis.hIncrBy(countsKey, `n:${key}`, 1))
      if (m > 0) ops.push(redis.hIncrBy(countsKey, `m:${key}`, m))
    }
  }
  await Promise.all(ops)
  await Promise.all([expireSafe(markerKey), expireSafe(countsKey)])
  return true
}

export async function readCounts(postDay: number): Promise<FindCounts> {
  return parseCounts(await redis.hGetAll(TFK.counts(postDay)))
}

async function isCounted(postDay: number, userId: string): Promise<boolean> {
  return (await redis.hGet(TFK.counted(postDay), userId)) !== undefined
}

/** Found keys + misses-to-find of a stored, finished guess; null while playing or missing. */
async function finishedGuess(
  board: StoredBoard,
  postDay: number,
  userId: string,
): Promise<{found: string[]; misses: Map<string, number>} | null> {
  const stored = await getGuess(postDay, userId)
  if (!stored || typeof stored !== 'object' || !Array.isArray(stored.found)) {
    return null
  }
  const g = settleGuess(board, stored, Date.now()).g
  if (g.status === 'playing') return null
  return {found: g.found, misses: missesBeforeFinds(stored)}
}

/**
 * Counts leaderboard entries recorded before this feature saw them (feature installed mid-day,
 * a finish hook that timed out). Idempotent; skipped for very large leaderboards.
 */
export async function backfill(
  board: StoredBoard,
  postDay: number,
): Promise<number> {
  const lbKey = K.leaderboard(postDay)
  const [players, counted] = await Promise.all([
    redis.zCard(lbKey),
    redis.hLen(TFK.counted(postDay)),
  ])
  if (players <= counted || players > BACKFILL_MAX) return 0
  const entries = await redis.zRange(lbKey, 0, -1, {by: 'rank'})
  let added = 0
  for (const e of entries) {
    if (await isCounted(postDay, e.member)) continue
    const g = await finishedGuess(board, postDay, e.member)
    if (!g) continue
    if (await countFinish(postDay, e.member, g.found, g.misses)) added++
  }
  return added
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TFK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

/** Rates for a finished player; self-heals a missing count of their own finish. */
async function viewFor(
  board: StoredBoard,
  postDay: number,
  userId: string,
  found: readonly string[],
): Promise<TileFindRatesView> {
  let addSelf = false
  try {
    if (!(await isCounted(postDay, userId))) {
      const g = await finishedGuess(board, postDay, userId)
      await countFinish(postDay, userId, found, g?.misses)
    }
  } catch (err) {
    console.error('tile-find-rates: self-count failed', err)
    addSelf = true
  }
  return buildView(
    postDay,
    board,
    await readCounts(postDay),
    new Set(found),
    addSelf,
  )
}

// ------------------------------------------------------------------ route

registerRoute(
  'api/f/tile-find-rates/today',
  'GET',
  async (req: FeatureReq): Promise<TileFindRatesRsp> => {
    if (!req.userId) {
      throw new FeatureError(
        401,
        'login_required',
        'Log in to see which answers people found.',
      )
    }
    const userId = req.userId
    if (await rateLimited(userId, Date.now())) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const postDay = req.postDay
    const board = await getBoard(postDay - 1)
    if (!board) {
      throw new FeatureError(404, 'no_board', 'There is no board to play yet.')
    }
    const g = await finishedGuess(board, postDay, userId)
    if (!g) {
      throw new FeatureError(
        404,
        'not_found',
        'Finish the game to see which answers people found.',
      )
    }
    try {
      await backfill(board, postDay)
    } catch (err) {
      console.error('tile-find-rates: backfill failed', err)
    }
    return {rates: await viewFor(board, postDay, userId, g.found)}
  },
)

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  const found = foundFromView(c.board, c.view)
  let addSelf = false
  try {
    let misses = new Map<string, number>()
    try {
      misses = missesBeforeFinds(await getGuess(c.postDay, c.userId))
    } catch (err) {
      console.error('tile-find-rates: reading guess for misses failed', err)
    }
    await countFinish(c.postDay, c.userId, found, misses)
  } catch (err) {
    console.error('tile-find-rates: counting a finish failed', err)
    addSelf = true
  }
  return buildView(
    c.postDay,
    c.board,
    await readCounts(c.postDay),
    new Set(found),
    addSelf,
  )
})

onStateExtras(ID, async c => {
  if (!c.userId || !c.board || !c.guess || c.guess.status === 'playing') {
    return undefined
  }
  return viewFor(c.board, c.postDay, c.userId, foundFromView(c.board, c.guess))
})

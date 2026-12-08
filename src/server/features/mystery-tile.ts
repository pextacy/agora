// Feature "mystery-tile": every board has one deterministic "mystery" tile, picked from a hash of
// the board day among the tiles ranked #2 and below (never #1). Finding it adds
// MYSTERY_BONUS_RATE of its share to the final score (onScoreAdjust). Its identity stays hidden
// until the player finds it or the game ends; until then the extras only carry a teaser.
//
// The pick is pinned in Redis the first time a board is seen (SET NX), so a moderator removing
// another tile later can never move the bonus to a different answer mid-day. If the mystery tile
// itself is removed, players who already found it keep the bonus (like they keep its points).
//
// Opt-in: the bonus changes every player's final score, so it only runs when a moderator turns on
// the subreddit setting MYSTERY_TILE_SETTING (mystery-tile.devvit.json, default off). While it is
// off every hook is a no-op and the status route reports no mystery tile.
import {redis, settings} from '@devvit/web/server'
import type {StoredTile} from '../../cluster/types.ts'
import type {GuessView} from '../../shared/api.ts'
import {
  MYSTERY_BONUS_RATE,
  MYSTERY_HINT,
  type MysteryTileExtras,
  type MysteryTileStatusRsp,
  mysteryBonus,
} from '../../shared/features/mystery-tile.ts'
import {fnv1a} from '../../shared/util.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {toGuessView, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  onFinish,
  onGuessExtras,
  onScoreAdjust,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'mystery-tile'
/** Status reads allowed per user per minute. */
export const STATUS_READS_PER_MINUTE = 30
/** Stored pick meaning "this board has no mystery tile" (fewer than two tiles). */
export const NO_MYSTERY = '-'

export const MK = {
  /** string: key of the mystery tile of the board built from `boardDay`, or NO_MYSTERY. TTL userDataTtlSeconds. */
  pick: (boardDay: number) => `agora:f:mystery-tile:pick:${boardDay}`,
  /** hash: userId -> '1' for players who found the mystery tile on the post of `postDay`. TTL userDataTtlSeconds. */
  finders: (postDay: number) => `agora:f:mystery-tile:finders:${postDay}`,
  /** string counter with TTL: per-minute status read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:mystery-tile:rl:${userId}:${minute}`,
} as const

/** The board's mystery tile as the server sees it. */
export type Mystery = {
  key: string
  /** The tile while it is on the board; null once a moderator removed it. */
  tile: StoredTile | null
  /** Index into the visible tiles (= GuessView.tiles), -1 when removed. */
  index: number
  /** Share used for the bonus (kept for removed tiles via removedShares). */
  share: number | null
}

/** Subreddit setting (boolean, default false) that turns the feature on. */
export const MYSTERY_TILE_SETTING = 'agoraMysteryTileEnabled'
const SETTING_MEMO_MS = 30_000
let settingMemo: {on: boolean; until: number} | null = null

/** Test helper: forget the memoised setting. */
export function resetMysteryTileSettingMemo(): void {
  settingMemo = null
}

/**
 * Whether mods turned the mystery tile on. Memoised for 30 s per instance; a failed read keeps
 * the last known value (off when never read), so one flaky read cannot flip a score.
 */
export async function mysteryTileEnabled(now = Date.now()): Promise<boolean> {
  if (settingMemo && settingMemo.until > now) return settingMemo.on
  try {
    const on = (await settings.get(MYSTERY_TILE_SETTING)) === true
    settingMemo = {on, until: now + SETTING_MEMO_MS}
    return on
  } catch (err) {
    console.error(
      `${ID}: reading the ${MYSTERY_TILE_SETTING} setting failed`,
      err,
    )
    return settingMemo?.on ?? false
  }
}

// ------------------------------------------------------------------ pure helpers

/** 32-bit FNV-1a hash of a string. */
export {fnv1a}

/**
 * Deterministic mystery tile key for a board: a hash of the board day (salted with the prompt so
 * boards of the same day in different seasons differ) picks one tile among ranks #2 and below.
 * Null when the board has fewer than two tiles.
 */
export function pickMysteryKey(board: StoredBoard): string | null {
  const candidates = visibleTiles(board).slice(1)
  if (candidates.length === 0) return null
  const idx = fnv1a(`mystery-tile:${board.day}:${board.prompt}`)
  return candidates[idx % candidates.length]?.key ?? null
}

/** Pure: where `key` sits on the board now. Null if the key is unknown to the board. */
export function locateMystery(board: StoredBoard, key: string): Mystery | null {
  const tiles = visibleTiles(board)
  const index = tiles.findIndex(t => t.key === key)
  if (index >= 0) {
    const tile = tiles[index] ?? null
    return {key, tile, index, share: tile?.share ?? null}
  }
  if (!board.removed.includes(key)) return null
  const kept = board.removedShares?.[key]
  return {
    key,
    tile: null,
    index: -1,
    share: typeof kept === 'number' && Number.isFinite(kept) ? kept : null,
  }
}

/** Pure: the extras a player sees for `m` given their view and whether they found it. */
export function buildExtras(
  m: Mystery,
  view: GuessView,
  found: boolean,
  opts: {finders?: number | null; justFound?: boolean; final?: boolean} = {},
): MysteryTileExtras {
  const over = view.status !== 'playing'
  const revealed = found || over
  const removed = m.index < 0
  const worth = mysteryBonus(m.share)
  return {
    hint: MYSTERY_HINT,
    rate: MYSTERY_BONUS_RATE,
    revealed,
    rank: revealed && !removed ? m.index + 1 : null,
    label: revealed ? (m.tile?.label ?? null) : null,
    found,
    bonus: revealed ? worth : null,
    earned: found ? worth : 0,
    justFound: opts.justFound === true,
    final: opts.final === true,
    removed,
    finders: revealed ? (opts.finders ?? null) : null,
  }
}

function foundKeysOf(raw: string | undefined | null): string[] {
  if (!raw) return []
  try {
    const g = JSON.parse(raw) as {found?: unknown}
    return Array.isArray(g?.found)
      ? g.found.filter((x): x is string => typeof x === 'string')
      : []
  } catch (err) {
    console.error('mystery-tile: bad guess JSON in redis', err)
    return []
  }
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`mystery-tile: expire ${key} failed`, err)
  }
}

/**
 * The board's mystery tile, pinned on first sight. A pinned key the board no longer knows (the
 * board was rebuilt) is re-picked.
 */
export async function resolveMystery(
  board: StoredBoard,
): Promise<Mystery | null> {
  const key = MK.pick(board.day)
  const pinned = await redis.get(key)
  if (pinned === NO_MYSTERY) return null
  if (pinned) {
    const m = locateMystery(board, pinned)
    if (m) return m
  }
  const pick = pickMysteryKey(board) ?? NO_MYSTERY
  const expiration = new Date(Date.now() + userDataTtlSeconds * 1000)
  if (pinned) {
    // Stale pin (unknown key): overwrite it.
    await redis.set(key, pick, {expiration})
  } else {
    await redis.set(key, pick, {nx: true, expiration})
  }
  // Another request may have pinned first: whatever is stored wins.
  const winner = (await redis.get(key)) ?? pick
  if (winner === NO_MYSTERY) return null
  return locateMystery(board, winner)
}

/** Whether the player found the mystery tile (view for live tiles, stored guess for removed ones). */
async function playerFound(
  m: Mystery,
  view: GuessView,
  postDay: number,
  userId: string | null,
): Promise<boolean> {
  if (m.index >= 0) return view.tiles[m.index]?.found === true
  if (!userId) return false
  return foundKeysOf(await redis.get(K.guess(postDay, userId))).includes(m.key)
}

/** Records the finder once; true when this call recorded them (the find is new). */
async function recordFinder(postDay: number, userId: string): Promise<boolean> {
  const key = MK.finders(postDay)
  const added = await redis.hSetNX(key, userId, '1')
  await expireSafe(key)
  return added === 1
}

async function finderCount(postDay: number): Promise<number | null> {
  try {
    return await redis.hLen(MK.finders(postDay))
  } catch (err) {
    console.error('mystery-tile: finder count failed', err)
    return null
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = MK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > STATUS_READS_PER_MINUTE
}

/** Full extras for a player; records the finder when `record` and the tile is found. */
async function extrasFor(args: {
  board: StoredBoard
  view: GuessView
  postDay: number
  userId: string | null
  record: boolean
  final?: boolean
}): Promise<MysteryTileExtras | undefined> {
  const m = await resolveMystery(args.board)
  if (!m) return undefined
  const found = await playerFound(m, args.view, args.postDay, args.userId)
  let justFound = false
  if (found && args.record && args.userId) {
    try {
      justFound = await recordFinder(args.postDay, args.userId)
    } catch (err) {
      console.error('mystery-tile: recording finder failed', err)
    }
  }
  const revealed = found || args.view.status !== 'playing'
  const finders = revealed ? await finderCount(args.postDay) : null
  return buildExtras(m, args.view, found, {
    finders,
    justFound,
    final: args.final === true,
  })
}

// ------------------------------------------------------------------ routes

registerRoute(
  'api/f/mystery-tile/status',
  'GET',
  async (req): Promise<MysteryTileStatusRsp> => {
    const userId = requireUser(req, 'play')
    if (await rateLimited(userId, Date.now())) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const postDay = req.postDay
    if (!(await mysteryTileEnabled())) {
      return {postDay, status: 'none', mystery: null}
    }
    const board = await getBoard(postDay - 1)
    if (!board) return {postDay, status: 'none', mystery: null}
    const raw = await redis.get(K.guess(postDay, userId))
    let stored = null
    if (raw) {
      try {
        const g = JSON.parse(raw)
        stored =
          g && typeof g === 'object' && Array.isArray(g.misses) ? g : null
      } catch (err) {
        console.error('mystery-tile: bad guess JSON in redis', err)
      }
    }
    const view = toGuessView(board, stored)
    const mystery =
      (await extrasFor({board, view, postDay, userId, record: false})) ?? null
    return {postDay, status: view.status, mystery}
  },
)

// ------------------------------------------------------------------ hooks

onScoreAdjust(ID, async c => {
  if (!(await mysteryTileEnabled())) return 0
  const m = await resolveMystery(c.board)
  if (!m) return 0
  const found = await playerFound(m, c.view, c.postDay, c.userId)
  return found ? mysteryBonus(m.share) : 0
})

onStateExtras(ID, async c => {
  if (!c.board || !c.guess || c.guess.tiles.length === 0) return undefined
  if (!(await mysteryTileEnabled())) return undefined
  return extrasFor({
    board: c.board,
    view: c.guess,
    postDay: c.postDay,
    userId: c.userId,
    record: false,
  })
})

onGuessExtras(ID, async c => {
  if (!(await mysteryTileEnabled())) return undefined
  return extrasFor({
    board: c.board,
    view: c.view,
    postDay: c.postDay,
    userId: c.userId,
    record: c.result === 'hit',
  })
})

// Finish extras replace the guess extras of the same response, so they carry the full payload
// (and record a find made by the finishing guess itself: finish hooks run before guess hooks).
onFinish(ID, async c => {
  if (!(await mysteryTileEnabled())) return undefined
  return extrasFor({
    board: c.board,
    view: c.view,
    postDay: c.postDay,
    userId: c.userId,
    record: true,
    final: true,
  })
})

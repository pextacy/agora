// Feature "first-finders": records the first player to find each tile of a board with an atomic
// set-if-not-exists (HSETNX) from the guess hook, which only runs after the core validated a hit,
// so a client can never claim a tile it did not find. Once a player's game is over, StateRsp /
// GuessRsp extras carry a "First to find" card (username + time after the board opened per tile);
// the guess that makes a first find carries `firstNow` so the client can toast it.
import {redis} from '@devvit/web/server'
import type {StoredTile} from '../../cluster/types.ts'
import type {GuessView} from '../../shared/api.ts'
import type {
  FirstFindersCard,
  FirstFindersCardRsp,
  FirstFindersExtras,
  FirstFinderTile,
  FirstFindNow,
} from '../../shared/features/first-finders.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {getGuess, settleGuess, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'first-finders'
/** Card reads allowed per user per minute. */
export const CARD_READS_PER_MINUTE = 30
/** Longest username kept (Reddit caps them at 20; anything longer is not a real name). */
const NAME_MAX = 32

export const FFK = {
  /** hash: tile key -> JSON StoredFinder for the board played on the post of `postDay`. TTL userDataTtlSeconds. */
  finders: (postDay: number) => `agora:f:first-finders:post:${postDay}`,
  /** string counter with TTL: per-minute card read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:first-finders:rl:${userId}:${minute}`,
} as const

/** One first find as stored: user id, username at the time ('' if unknown), epoch ms. */
export type StoredFinder = {u: string; n: string; at: number}

// ------------------------------------------------------------------ pure helpers

/** Parses one stored record; null for anything malformed. */
export function parseFinder(
  raw: string | null | undefined,
): StoredFinder | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredFinder> | null
    if (
      !v ||
      typeof v !== 'object' ||
      typeof v.u !== 'string' ||
      v.u === '' ||
      typeof v.at !== 'number' ||
      !Number.isFinite(v.at)
    ) {
      return null
    }
    const n = typeof v.n === 'string' ? v.n.slice(0, NAME_MAX) : ''
    return {u: v.u, n, at: v.at}
  } catch {
    return null
  }
}

/** Cleans a username for storage: Reddit names are [A-Za-z0-9_-]; anything else is dropped. */
export function cleanName(name: string | null | undefined): string {
  if (typeof name !== 'string') return ''
  const t = name.trim().replace(/^u\//i, '')
  return /^[A-Za-z0-9_-]{1,32}$/.test(t) ? t : ''
}

/** Elapsed ms since the board opened; null when either time is unknown or out of order. */
export function elapsedSince(
  openedAt: number | null,
  at: number,
): number | null {
  if (openedAt === null || !(openedAt > 0) || !Number.isFinite(at)) return null
  const d = at - openedAt
  return d >= 0 ? d : null
}

/** Builds the "First to find" card for `userId` from the raw finder hash. */
export function buildCard(
  board: StoredBoard,
  raw: Record<string, string>,
  openedAt: number | null,
  userId: string | null,
): FirstFindersCard {
  const opened = openedAt !== null && openedAt > 0 ? openedAt : null
  let yourFirsts = 0
  const tiles: FirstFinderTile[] = visibleTiles(board).map((t, i) => {
    const rec = Object.hasOwn(raw, t.key) ? parseFinder(raw[t.key]) : null
    const you = !!rec && userId !== null && rec.u === userId
    if (you) yourFirsts++
    return {
      rank: i + 1,
      label: t.label,
      finder: rec?.n ? rec.n : null,
      found: rec !== null,
      elapsedMs: rec ? elapsedSince(opened, rec.at) : null,
      you,
    }
  })
  return {openedAt: opened, tiles, yourFirsts}
}

// ------------------------------------------------------------------ redis helpers

async function readFinders(postDay: number): Promise<Record<string, string>> {
  return (await redis.hGetAll(FFK.finders(postDay))) ?? {}
}

async function openedAtOf(postDay: number): Promise<number | null> {
  const meta = await getDayMeta(postDay)
  return meta && meta.startedAt > 0 ? meta.startedAt : null
}

async function cardFor(
  postDay: number,
  board: StoredBoard,
  userId: string | null,
  openedAt?: number | null,
): Promise<FirstFindersCard> {
  const [raw, opened] = await Promise.all([
    readFinders(postDay),
    openedAt === undefined ? openedAtOf(postDay) : Promise.resolve(openedAt),
  ])
  return buildCard(board, raw, opened, userId)
}

/**
 * Atomically claims `tileKey` for the player. True only for the first finder; the TTL is
 * (re)set on every successful claim so the whole board's record expires together.
 */
export async function claimFirst(
  postDay: number,
  tileKey: string,
  rec: StoredFinder,
): Promise<boolean> {
  const key = FFK.finders(postDay)
  const won = (await redis.hSetNX(key, tileKey, JSON.stringify(rec))) === 1
  if (won) {
    try {
      await redis.expire(key, userDataTtlSeconds)
    } catch (err) {
      console.error(`first-finders: expire ${key} failed`, err)
    }
  }
  return won
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = FFK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > CARD_READS_PER_MINUTE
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

// ------------------------------------------------------------------ routes

registerRoute('api/f/first-finders/card', 'GET', async req => {
  const userId = requireUser(req, 'see who found each answer first')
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
  const status = stored ? settleGuess(board, stored, now).g.status : 'playing'
  if (status === 'playing') {
    throw new FeatureError(
      409,
      'closed',
      'Finish this board to see who found each answer first.',
    )
  }
  const rsp: FirstFindersCardRsp = {
    card: await cardFor(req.postDay, board, userId),
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  let firstNow: FirstFindNow | null = null
  if (c.result === 'hit') {
    const tile = hitTile(c.board, c.view, c.tileIndex)
    if (tile) {
      try {
        const won = await claimFirst(c.postDay, tile.key, {
          u: c.userId,
          n: cleanName(c.username),
          at: Date.now(),
        })
        if (won) firstNow = {rank: (c.tileIndex ?? 0) + 1, label: tile.label}
      } catch (err) {
        console.error('first-finders: claim failed', err)
      }
    }
  }
  const over = c.view.status !== 'playing'
  if (!firstNow && !over) return undefined
  let card: FirstFindersCard | null = null
  if (over) {
    try {
      card = await cardFor(c.postDay, c.board, c.userId)
    } catch (err) {
      console.error('first-finders: card failed', err)
    }
  }
  const out: FirstFindersExtras = {firstNow, card}
  return out
})

onStateExtras(ID, async c => {
  // No card (labels are spoilers) until the viewer's own game is over.
  if (!c.board || !c.guess || !c.userId || c.guess.status === 'playing') {
    return undefined
  }
  // The core already loaded the post day's meta: reuse it instead of a second read.
  const opened =
    c.meta?.day === c.postDay
      ? c.meta.startedAt > 0
        ? c.meta.startedAt
        : null
      : undefined
  const card = await cardFor(c.postDay, c.board, c.userId, opened)
  const out: FirstFindersExtras = {firstNow: null, card}
  return out
})

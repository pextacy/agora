// Feature "near-miss": the answers that just missed the board.
// - onRollover stores ranks (boardTiles+1)..40 of a real board (count >= 2, label passes filterAnswer).
// - onGuessExtras: a miss that matches one of them returns {rank, label, share} so the client can
//   toast "Close! “Sunglasses” was #11 with 3%".
// - GET api/f/near-miss/list: the full long tail, only once the player's game is over (mods: always).
// - POST api/f/near-miss/remove: moderators hide an entry (user-written labels stay mod-removable).
// Seeded boards have no long tail.
import {redis} from '@devvit/web/server'
import {matchGuess} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  NEAR_MISS_MAX_RANK,
  type NearMissEntry,
  type NearMissGuessExtras,
  type NearMissHit,
  type NearMissListRsp,
  type NearMissRemoveRsp,
  type NearMissState,
} from '../../shared/features/near-miss.ts'
import {getBoard} from '../board.ts'
import {limits} from '../config.ts'
import {getGuess} from '../guess.ts'
import {
  FeatureError,
  onGuessExtras,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {isCustomBlocked} from './reports.ts'

const ID = 'near-miss'
/** Long-tail data is aggregate (no user ids) but bounded in time all the same. */
const DAY_TTL_SECONDS = 90 * 24 * 60 * 60
/** Aliases kept per entry for guess matching (most common variants first). */
const MAX_ALIASES = 16
const MIN_COUNT = 2
const MAX_KEY_LENGTH = 200
const REMOVES_PER_MINUTE = 30

const NK = {
  /** string: JSON StoredTail for the board built from `boardDay`'s answers. */
  day: (boardDay: number) => `agora:f:near-miss:day:${boardDay}`,
  /** string counter with TTL: moderator remove rate limit. */
  rate: (userId: string, minute: number) =>
    `agora:f:near-miss:rl:${userId}:${minute}`,
}

type StoredEntry = {
  rank: number
  key: string
  label: string
  count: number
  share: number
  aliases: string[]
}

type StoredTail = {
  boardDay: number
  seeded: boolean
  total: number
  boardTiles: number
  entries: StoredEntry[]
  /** Keys hidden by moderators. */
  removed: string[]
}

// ------------------------------------------------------------------ storage

function parseTail(raw: string | undefined | null): StoredTail | null {
  if (!raw) return null
  try {
    const t = JSON.parse(raw) as Partial<StoredTail>
    if (typeof t.boardDay !== 'number' || !Array.isArray(t.entries)) return null
    const entries = t.entries.filter(
      (e): e is StoredEntry =>
        !!e &&
        typeof e.rank === 'number' &&
        typeof e.key === 'string' &&
        typeof e.label === 'string' &&
        typeof e.count === 'number' &&
        typeof e.share === 'number' &&
        Array.isArray(e.aliases),
    )
    return {
      boardDay: t.boardDay,
      seeded: t.seeded === true,
      total: typeof t.total === 'number' ? t.total : 0,
      boardTiles: typeof t.boardTiles === 'number' ? t.boardTiles : 0,
      entries,
      removed: Array.isArray(t.removed)
        ? t.removed.filter((k): k is string => typeof k === 'string')
        : [],
    }
  } catch (err) {
    console.error('near-miss: bad JSON in redis', err)
    return null
  }
}

async function getTail(boardDay: number): Promise<StoredTail | null> {
  if (!Number.isInteger(boardDay) || boardDay < 0) return null
  return parseTail(await redis.get(NK.day(boardDay)))
}

async function saveTail(tail: StoredTail): Promise<void> {
  await redis.set(NK.day(tail.boardDay), JSON.stringify(tail), {
    expiration: new Date(Date.now() + DAY_TTL_SECONDS * 1000),
  })
}

function visible(tail: StoredTail): StoredEntry[] {
  if (tail.removed.length === 0) return tail.entries
  const gone = new Set(tail.removed)
  return tail.entries.filter(e => !gone.has(e.key))
}

function aliasesOf(c: Cluster): string[] {
  const variants = Object.entries(c.variants)
    .filter(([k]) => k.length > 0 && k !== c.key)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k]) => k)
  return [c.key, ...variants].slice(0, MAX_ALIASES)
}

/** Pure: the long tail of a ranked cluster list, starting after the board's tiles. */
export function buildTail(args: {
  boardDay: number
  seeded: boolean
  total: number
  boardTiles: number
  boardKeys: readonly string[]
  ranked: readonly Cluster[]
}): StoredTail {
  const {boardDay, seeded, total, boardTiles, ranked} = args
  const entries: StoredEntry[] = []
  if (!seeded && total > 0) {
    const onBoard = new Set(args.boardKeys)
    for (let i = boardTiles; i < ranked.length && i < NEAR_MISS_MAX_RANK; i++) {
      const c = ranked[i]
      if (!c || c.count < MIN_COUNT || onBoard.has(c.key)) continue
      const filtered = filterAnswer(c.label, limits.answerMaxLength)
      if (!filtered.ok) continue
      entries.push({
        rank: i + 1,
        key: c.key,
        label: filtered.clean,
        count: c.count,
        share: Math.round((c.count / total) * 100),
        aliases: aliasesOf(c),
      })
    }
  }
  return {boardDay, seeded, total, boardTiles, entries, removed: []}
}

function stateOf(boardDay: number, tail: StoredTail | null): NearMissState {
  const list = tail ? visible(tail) : []
  return {
    boardDay,
    seeded: tail?.seeded ?? false,
    count: list.length,
    fromRank: list[0]?.rank ?? null,
  }
}

function closeMatch(raw: string, tail: StoredTail): NearMissHit | null {
  const list = visible(tail)
  if (list.length === 0) return null
  const i = matchGuess(raw, list)
  const e = i >= 0 ? list[i] : undefined
  if (!e) return null
  return {rank: e.rank, label: e.label, share: e.share, count: e.count}
}

// ------------------------------------------------------------------ hooks

onRollover(ID, async c => {
  const tail = buildTail({
    boardDay: c.fromDay,
    seeded: c.board.seeded,
    total: c.board.total,
    boardTiles: c.board.tiles.length,
    boardKeys: c.board.tiles.map(t => t.key),
    ranked: c.ranked,
  })
  // Also honour the mods' custom blocklist (reports feature) for shown labels.
  const blocked = await Promise.all(
    tail.entries.map(e => isCustomBlocked(e.label).catch(() => false)),
  )
  tail.entries = tail.entries.filter((_, i) => !blocked[i])
  // A retried / mod-triggered rollover for the same day must not bring back entries
  // a moderator already hid: carry the existing removals over.
  const previous = await getTail(c.fromDay)
  if (previous) tail.removed = [...new Set(previous.removed)]
  await saveTail(tail)
  console.log(
    `near-miss: day ${c.fromDay} long tail saved (${tail.entries.length} entries, seeded=${tail.seeded})`,
  )
})

onStateExtras(ID, async c => {
  if (!c.board) return undefined
  const boardDay = c.board.day
  if (c.board.seeded) return {...stateOf(boardDay, null), seeded: true}
  return stateOf(boardDay, await getTail(boardDay))
})

onGuessExtras(ID, async c => {
  const boardDay = c.board.day
  if (c.board.seeded) {
    const out: NearMissGuessExtras = {
      ...stateOf(boardDay, null),
      seeded: true,
      close: null,
    }
    return out
  }
  const tail = await getTail(boardDay)
  const close = c.result === 'miss' && tail ? closeMatch(c.raw, tail) : null
  const out: NearMissGuessExtras = {...stateOf(boardDay, tail), close}
  return out
})

// ------------------------------------------------------------------ routes

registerRoute('api/f/near-miss/list', 'GET', async req => {
  const boardDay = req.postDay - 1
  const board = await getBoard(boardDay)
  if (!board) throw new FeatureError(404, 'no_board', 'No board for this post.')
  const isMod = await isModerator(req.username)
  const stored = req.userId ? await getGuess(req.postDay, req.userId) : null
  const over = !!stored && stored.status !== 'playing'
  if (!isMod && !over) {
    if (!req.userId)
      throw new FeatureError(
        401,
        'login_required',
        'Log in and play the board to see the long tail.',
      )
    throw new FeatureError(
      403,
      'game_over',
      'Finish the board first: the long tail would give answers away.',
    )
  }
  const tail = board.seeded ? null : await getTail(boardDay)
  const entries: NearMissEntry[] = []
  if (tail) {
    const misses = (stored?.misses ?? []).filter(
      (m): m is string => typeof m === 'string',
    )
    const list = visible(tail)
    const guessed = new Set<number>()
    for (const m of misses) {
      const i = matchGuess(m, list)
      if (i >= 0) guessed.add(i)
    }
    list.forEach((e, i) => {
      entries.push({
        rank: e.rank,
        key: e.key,
        label: e.label,
        count: e.count,
        share: e.share,
        guessed: guessed.has(i),
      })
    })
  }
  const rsp: NearMissListRsp = {
    boardDay,
    prompt: board.prompt,
    seeded: board.seeded,
    total: tail?.total ?? board.total,
    boardTiles: tail?.boardTiles ?? board.tiles.length + board.removed.length,
    entries,
    removed: tail ? tail.entries.length - visible(tail).length : 0,
    isMod,
  }
  return rsp
})

registerRoute('api/f/near-miss/remove', 'POST', async req => {
  if (!req.userId)
    throw new FeatureError(401, 'login_required', 'Log in first.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(403, 'blocked', 'Only moderators can do that.')
  const minute = Math.floor(Date.now() / 60_000)
  const rk = NK.rate(req.userId, minute)
  const n = await redis.incrBy(rk, 1)
  if (n === 1) await redis.expire(rk, 120)
  if (n > REMOVES_PER_MINUTE)
    throw new FeatureError(429, 'rate_limited', 'Slow down a little.')

  const key = req.body.key
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH
  )
    throw new FeatureError(400, 'empty', 'Missing answer key.')
  const boardDay = req.postDay - 1
  const tail = await getTail(boardDay)
  if (!tail?.entries.some(e => e.key === key))
    throw new FeatureError(
      404,
      'not_found',
      'That answer is not in the long tail.',
    )
  if (!tail.removed.includes(key)) {
    tail.removed.push(key)
    await saveTail(tail)
    console.log(
      `near-miss: u/${req.username ?? '?'} removed "${key}" from day ${boardDay}`,
    )
  }
  const rsp: NearMissRemoveRsp = {
    ok: true,
    removed: tail.removed.length,
    count: visible(tail).length,
  }
  return rsp
})

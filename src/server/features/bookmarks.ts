// Feature "bookmarks": players bookmark boards they liked, by post day (up to BOOKMARKS_MAX).
// Each bookmark snapshots the board's prompt, the post id and the player's final score (from the
// leaderboard, never from the client); onFinish fills in the score of a board bookmarked
// mid-game. One hash per player, TTL userDataTtlSeconds refreshed on every write.
import {redis} from '@devvit/web/server'
import {
  BOOKMARKS_MAX,
  type BookmarkAddRsp,
  type BookmarkRemoveRsp,
  type BookmarksExtras,
  type BookmarksListRsp,
  type BookmarkView,
  isBookmarkDay,
} from '../../shared/features/bookmarks.ts'
import {getBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'bookmarks'
/** Add/remove requests allowed per user per minute. */
export const BOOKMARK_WRITES_PER_MINUTE = 20
const MAX_TX_ATTEMPTS = 4
/** Stored prompts are cut to this many characters (core prompts are far shorter). */
export const PROMPT_MAX = 300

export const BMK = {
  /** hash: post day -> JSON StoredBookmark. TTL userDataTtlSeconds, refreshed on writes. */
  user: (userId: string) => `agora:f:bookmarks:u:${userId}`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:bookmarks:rl:${userId}:${minute}`,
} as const

export type StoredBookmark = {
  prompt: string
  seeded: boolean
  score: number | null
  at: number
  postId: string | null
}

// ------------------------------------------------------------------ pure helpers

const isScore = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0

/** Parses one stored bookmark; null for garbage. */
export function parseStored(
  raw: string | undefined | null,
): StoredBookmark | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredBookmark> | null
    if (!v || typeof v !== 'object' || typeof v.prompt !== 'string') {
      return null
    }
    return {
      prompt: v.prompt.slice(0, PROMPT_MAX),
      seeded: v.seeded === true,
      score: isScore(v.score) ? v.score : null,
      at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
      postId:
        typeof v.postId === 'string' && /^t3_[a-z0-9]+$/i.test(v.postId)
          ? v.postId
          : null,
    }
  } catch {
    return null
  }
}

export function postUrl(
  subreddit: string,
  postId: string | null,
): string | null {
  if (!postId || !subreddit) return null
  return `https://www.reddit.com/r/${encodeURIComponent(subreddit)}/comments/${postId.replace(/^t3_/, '')}/`
}

export function toView(
  day: number,
  b: StoredBookmark,
  subreddit: string,
): BookmarkView {
  return {
    day,
    prompt: b.prompt,
    seeded: b.seeded,
    score: b.score,
    at: b.at,
    postUrl: postUrl(subreddit, b.postId),
  }
}

/**
 * Turns a raw hash into bookmarks sorted newest day first, dropping bad fields and keeping at
 * most BOOKMARKS_MAX.
 */
export function parseAll(
  hash: Record<string, string> | null | undefined,
): {day: number; b: StoredBookmark}[] {
  const out: {day: number; b: StoredBookmark}[] = []
  for (const [field, raw] of Object.entries(hash ?? {})) {
    if (!/^[1-9]\d{0,9}$/.test(field)) continue
    const day = Number(field)
    const b = parseStored(raw)
    if (b) out.push({day, b})
  }
  out.sort((a, z) => z.day - a.day)
  return out.slice(0, BOOKMARKS_MAX)
}

/**
 * Reads the target day of an add/remove body: `day` if given (must be a valid post day not after
 * the current day), else the requesting post's day.
 */
export function parseDay(
  body: Record<string, unknown>,
  postDay: number,
  currentDay: number,
): number {
  const v = body.day === undefined || body.day === null ? postDay : body.day
  if (!isBookmarkDay(v)) {
    throw new FeatureError(400, 'empty', 'Pick a day to bookmark.')
  }
  if (v > Math.max(1, currentDay)) {
    throw new FeatureError(404, 'not_found', 'That day has not happened yet.')
  }
  return v
}

// ------------------------------------------------------------------ redis helpers

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = BMK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > BOOKMARK_WRITES_PER_MINUTE
}

async function checkRate(userId: string, now: number): Promise<void> {
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many bookmark changes. Try again in a minute.',
    )
  }
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`bookmarks: expire ${key} failed`, err)
  }
}

async function finalScore(day: number, userId: string): Promise<number | null> {
  try {
    const s = await redis.zScore(K.leaderboard(day), userId)
    return isScore(s) ? s : null
  } catch (err) {
    console.error('bookmarks: score lookup failed', err)
    return null
  }
}

const busy = () =>
  new FeatureError(
    429,
    'rate_limited',
    'That collided with another change. Please try again.',
  )

/**
 * Adds `field` unless present, enforcing the cap atomically (WATCH the hash, check HLEN, then
 * HSETNX in MULTI). Returns 'added' | 'exists' | 'full'.
 */
async function addField(
  key: string,
  field: string,
  value: string,
): Promise<'added' | 'exists' | 'full'> {
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const tx = await redis.watch(key)
    try {
      if ((await redis.hGet(key, field)) !== undefined) {
        await tx.unwatch()
        return 'exists'
      }
      if ((await redis.hLen(key)) >= BOOKMARKS_MAX) {
        await tx.unwatch()
        return 'full'
      }
      await tx.multi()
      await tx.hSetNX(key, field, value)
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) return 'added'
    } catch (err) {
      console.error('bookmarks: add transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('bookmarks: discard failed', discardErr)
      }
    }
  }
  throw busy()
}

/**
 * Overwrites `field` only while it still holds `before` (so a concurrent remove is never undone).
 * Returns false if it changed or the transaction lost a race.
 */
async function replaceField(
  key: string,
  field: string,
  before: string,
  next: string,
): Promise<boolean> {
  const tx = await redis.watch(key)
  try {
    if ((await redis.hGet(key, field)) !== before) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.hDel(key, [field])
    await tx.hSetNX(key, field, next)
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('bookmarks: replace transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('bookmarks: discard failed', discardErr)
    }
    return false
  }
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/bookmarks/list', 'GET', async req => {
  const userId = requireUser(req, 'keep bookmarks')
  const key = BMK.user(userId)
  const all = parseAll(await redis.hGetAll(key))
  // Fill scores still unknown (bookmarked mid-game, finish hook missed) from the leaderboards.
  const filled = await Promise.all(
    all.map(async ({day, b}) =>
      b.score === null
        ? {day, b: {...b, score: await finalScore(day, userId)}}
        : {day, b},
    ),
  )
  const rsp: BookmarksListRsp = {
    bookmarks: filled.map(({day, b}) => toView(day, b, req.subreddit)),
    max: BOOKMARKS_MAX,
  }
  return rsp
})

registerRoute('api/f/bookmarks/add', 'POST', async req => {
  const userId = requireUser(req, 'keep bookmarks')
  const day = parseDay(req.body, req.postDay, req.currentDay)
  const now = Date.now()
  await checkRate(userId, now)
  // The board played on post `day` is built from day `day - 1`'s answers.
  const board = await getBoard(day - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board for that day.')
  }
  const key = BMK.user(userId)
  const field = String(day)
  const [meta, score] = await Promise.all([
    getDayMeta(day).catch(err => {
      console.error('bookmarks: day meta lookup failed', err)
      return null
    }),
    finalScore(day, userId),
  ])
  const stored: StoredBookmark = {
    prompt: String(board.prompt ?? '').slice(0, PROMPT_MAX),
    seeded: board.seeded === true,
    score,
    at: now,
    postId: meta?.postId ?? null,
  }
  const outcome = await addField(key, field, JSON.stringify(stored))
  if (outcome === 'full') {
    throw new FeatureError(
      409,
      'game_over',
      `You have ${BOOKMARKS_MAX} bookmarks. Remove one to add another.`,
    )
  }
  await expireSafe(key)
  const existing =
    outcome === 'exists' ? parseStored(await redis.hGet(key, field)) : null
  const count = await redis.hLen(key)
  const rsp: BookmarkAddRsp = {
    bookmark: toView(day, existing ?? stored, req.subreddit),
    count,
    max: BOOKMARKS_MAX,
    added: outcome === 'added',
  }
  return rsp
})

registerRoute('api/f/bookmarks/remove', 'POST', async req => {
  const userId = requireUser(req, 'keep bookmarks')
  const v = req.body.day
  if (!isBookmarkDay(v)) {
    throw new FeatureError(400, 'empty', 'Pick a bookmark to remove.')
  }
  await checkRate(userId, Date.now())
  const key = BMK.user(userId)
  const removed = (await redis.hDel(key, [String(v)])) > 0
  const count = await redis.hLen(key)
  if (removed && count > 0) await expireSafe(key)
  const rsp: BookmarkRemoveRsp = {
    day: v,
    removed,
    count,
    max: BOOKMARKS_MAX,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId || !c.board) return undefined
  const key = BMK.user(c.userId)
  const [one, count] = await Promise.all([
    redis.hGet(key, String(c.postDay)),
    redis.hLen(key),
  ])
  const x: BookmarksExtras = {
    day: c.postDay,
    bookmarked: parseStored(one) !== null,
    count,
    max: BOOKMARKS_MAX,
  }
  return x
})

/** Records the final score on a board bookmarked before the game ended. */
onFinish(ID, async c => {
  const key = BMK.user(c.userId)
  const field = String(c.postDay)
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await redis.hGet(key, field)
    const b = parseStored(before)
    if (!before || !b || b.score === c.score) return undefined
    const next: StoredBookmark = {...b, score: Math.max(0, c.score)}
    if (await replaceField(key, field, before, JSON.stringify(next))) {
      await expireSafe(key)
      return undefined
    }
  }
  return undefined
})

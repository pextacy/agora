// Feature "popular-misses": counts every wrong guess per board (normalised lowercase text in a
// zset per board day) and, once the viewer's own game is over, shows the top wrong guesses with
// counts ("Everyone also guessed…").
// - onGuessExtras records each 'miss' (repeats / invalid guesses never reach it, so a player
//   counts at most once per text) and returns the list on the guess that ends the game. The
//   guess route runs finish hooks BEFORE guess extras, so the final miss would be missing from an
//   onFinish payload; recording and answering in one hook keeps it consistent.
// - onStateExtras returns the list to players whose game is over.
// - GET api/f/popular-misses/top: same list (after a give-up, which bypasses the guess route).
// - POST api/f/popular-misses/hide: moderators hide one text for that board.
// Every shown text passes the core moderation filter at write AND read time (lists can change)
// (plus the moderators' custom blocklist from reports at read time), and each needs
// POPULAR_MISSES_MIN_COUNT players, so a single troll cannot put text on the card.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  normaliseMissText,
  POPULAR_MISSES_MIN_COUNT,
  POPULAR_MISSES_TOP,
  type PopularMissEntry,
  type PopularMissesExtras,
  type PopularMissesHideRsp,
} from '../../shared/features/popular-misses.ts'
import {getBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getGuess} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer, filterGuess} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {isCustomBlocked} from './reports-blocklist.ts'
import {requireUser} from './util.ts'

const ID = 'popular-misses'
/** Aggregate board data (no user ids) kept as long as other per-day data. */
export const DATA_TTL_SECONDS = userDataTtlSeconds
/** Distinct texts kept per board; the rarest are trimmed beyond this (bounded memory). */
export const MAX_MEMBERS = 2000
/** Top members read before filtering (hidden / blocked / too rare ones are skipped). */
const READ_WINDOW = 60
/** Moderator hides + list reads allowed per user per minute. */
export const ACTIONS_PER_MINUTE = 30
/** Hidden texts kept per board. */
const MAX_HIDDEN = 500

export const PMK = {
  /** zset: normalised wrong guess -> players who made it, for the board built from `boardDay`. */
  misses: (boardDay: number) => `agora:f:popular-misses:day:${boardDay}`,
  /** string counter: all wrong guesses recorded on that board. */
  total: (boardDay: number) => `agora:f:popular-misses:total:${boardDay}`,
  /** hash: normalised text -> hiding moderator's user id, for that board. */
  hidden: (boardDay: number) => `agora:f:popular-misses:hidden:${boardDay}`,
  /** string counter with TTL: per-minute action bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:popular-misses:rl:${userId}:${minute}`,
}

// ------------------------------------------------------------------ pure helpers

/**
 * The counted member for a raw guess, or null when it must not be stored (empty, too long,
 * or blocked by the core moderation filter).
 */
export function missMember(raw: string): string | null {
  const g = filterGuess(raw, limits.guessMaxLength)
  if (!g.ok) return null
  const text = normaliseMissText(g.clean)
  if (!text || !showable(text)) return null
  return text
}

/** Core moderation filter, applied to every text before it is stored or shown. */
export function showable(text: string): boolean {
  if (!text) return false
  return filterAnswer(text, limits.guessMaxLength).ok
}

/**
 * Pure: picks the top entries from zset members (any order): drops hidden, blocked and
 * too-rare texts, sorts by count desc then text, marks the viewer's own misses.
 */
export function pickTop(
  members: readonly {member: string; score: number}[],
  opts: {
    hidden?: ReadonlySet<string>
    mine?: ReadonlySet<string>
    limit?: number
    minCount?: number
  } = {},
): PopularMissEntry[] {
  const limit = opts.limit ?? POPULAR_MISSES_TOP
  const minCount = opts.minCount ?? POPULAR_MISSES_MIN_COUNT
  const seen = new Set<string>()
  const out: PopularMissEntry[] = []
  const sorted = [...members]
    .filter(m => typeof m.member === 'string' && Number.isFinite(m.score))
    .sort((a, b) => b.score - a.score || a.member.localeCompare(b.member))
  for (const m of sorted) {
    if (out.length >= limit) break
    const count = Math.floor(m.score)
    if (count < minCount) continue
    const text = normaliseMissText(m.member)
    if (!text || seen.has(text) || opts.hidden?.has(text)) continue
    if (!showable(text)) continue
    seen.add(text)
    out.push({text, count, mine: opts.mine?.has(text) ?? false})
  }
  return out
}

/** Normalised forms of a player's own misses. */
export function mineOf(misses: readonly string[] | undefined): Set<string> {
  const out = new Set<string>()
  for (const m of misses ?? []) {
    const t = normaliseMissText(m)
    if (t) out.add(t)
  }
  return out
}

// ------------------------------------------------------------------ storage

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, DATA_TTL_SECONDS)
  } catch (err) {
    console.error(`popular-misses: expire ${key} failed`, err)
  }
}

/** Atomically counts one wrong guess on a board. */
export async function recordMiss(boardDay: number, raw: string): Promise<void> {
  if (!Number.isInteger(boardDay) || boardDay < 0) return
  const text = missMember(raw)
  if (!text) return
  const key = PMK.misses(boardDay)
  const totalKey = PMK.total(boardDay)
  const [n, total] = await Promise.all([
    redis.zIncrBy(key, text, 1),
    redis.incrBy(totalKey, 1),
  ])
  if (total === 1) await expireSafe(totalKey)
  if (n !== 1) return
  // A new text: refresh the TTL and keep the zset bounded (drop the rarest).
  await expireSafe(key)
  const size = await redis.zCard(key)
  if (size > MAX_MEMBERS) {
    await redis.zRemRangeByRank(key, 0, size - MAX_MEMBERS - 1)
  }
}

async function readHidden(boardDay: number): Promise<Set<string>> {
  const all = await redis.hGetAll(PMK.hidden(boardDay))
  return new Set(Object.keys(all ?? {}))
}

/** The list as a viewer with these misses sees it. */
export async function readTop(
  boardDay: number,
  viewerMisses: readonly string[] | undefined,
  isMod: boolean,
): Promise<PopularMissesExtras> {
  const [members, totalRaw, hidden] = await Promise.all([
    redis.zRange(PMK.misses(boardDay), 0, READ_WINDOW - 1, {
      by: 'rank',
      reverse: true,
    }),
    redis.get(PMK.total(boardDay)),
    readHidden(boardDay),
  ])
  const total = Number(totalRaw ?? 0)
  // The moderators' custom blocklist (reports feature) applies to shown text too.
  try {
    for (const m of members) {
      const text = normaliseMissText(m.member)
      if (text && !hidden.has(text) && (await isCustomBlocked(text))) {
        hidden.add(text)
      }
    }
  } catch (err) {
    console.error('popular-misses: custom blocklist check failed', err)
  }
  return {
    boardDay,
    entries: pickTop(members, {hidden, mine: mineOf(viewerMisses)}),
    totalMisses: Number.isFinite(total) && total > 0 ? Math.floor(total) : 0,
    isMod,
  }
}

const over = (v: Pick<GuessView, 'status'> | null | undefined) =>
  !!v && v.status !== 'playing'

// ------------------------------------------------------------------ routes

async function rateLimited(userId: string): Promise<boolean> {
  const key = PMK.rate(userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > ACTIONS_PER_MINUTE
}

async function requireLimit(userId: string): Promise<void> {
  if (await rateLimited(userId)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

/** Board day of the viewed post, after checking the board exists and the viewer finished. */
async function requireFinished(
  req: FeatureReq,
  userId: string,
): Promise<{boardDay: number; misses: string[]}> {
  const boardDay = req.postDay - 1
  const board = boardDay >= 0 ? await getBoard(boardDay) : null
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board here yet.')
  }
  const g = await getGuess(req.postDay, userId)
  if (!g || g.status === 'playing') {
    throw new FeatureError(
      409,
      'game_over',
      'Finish today’s game to see what everyone else guessed.',
    )
  }
  return {boardDay, misses: Array.isArray(g.misses) ? g.misses : []}
}

registerRoute(
  'api/f/popular-misses/top',
  'GET',
  async (req): Promise<PopularMissesExtras> => {
    const userId = requireUser(req, 'see what others guessed')
    await requireLimit(userId)
    const {boardDay, misses} = await requireFinished(req, userId)
    return readTop(boardDay, misses, await isModerator(req.username))
  },
)

registerRoute(
  'api/f/popular-misses/hide',
  'POST',
  async (req): Promise<PopularMissesHideRsp> => {
    const userId = requireUser(req, 'see what others guessed')
    if (!(await isModerator(req.username))) {
      throw new FeatureError(403, 'blocked', 'Only moderators can do that.')
    }
    await requireLimit(userId)
    const raw = req.body.text
    if (typeof raw !== 'string' || raw.length > limits.guessMaxLength * 4) {
      throw new FeatureError(400, 'empty', 'Choose a guess to hide.')
    }
    const text = normaliseMissText(raw)
    if (!text || [...text].length > limits.guessMaxLength) {
      throw new FeatureError(400, 'empty', 'Choose a guess to hide.')
    }
    const {boardDay, misses} = await requireFinished(req, userId)
    const key = PMK.hidden(boardDay)
    const size = await redis.hLen(key)
    if (size >= MAX_HIDDEN && (await redis.hGet(key, text)) == null) {
      throw new FeatureError(
        409,
        'rate_limited',
        'Too many hidden guesses on this board already.',
      )
    }
    await redis.hSet(key, {[text]: userId})
    await expireSafe(key)
    console.log(`popular-misses: ${userId} hid a guess on board ${boardDay}`)
    return readTop(boardDay, misses, true)
  },
)

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  const boardDay = c.view.boardDay
  if (c.result === 'miss') {
    try {
      await recordMiss(boardDay, c.raw)
    } catch (err) {
      // Never break the guess; a lost count is harmless.
      console.error('popular-misses: recording a miss failed', err)
    }
  }
  if (!over(c.view)) return undefined
  return readTop(boardDay, c.view.misses, await isModerator(c.username))
})

onStateExtras(ID, async c => {
  if (!c.userId || !c.board || !over(c.guess) || !c.guess) return undefined
  return readTop(c.guess.boardDay, c.guess.misses, await c.isMod())
})

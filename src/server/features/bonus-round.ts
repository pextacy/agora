// Feature "bonus-round": once a player has finished today's board, they get ONE shot at naming
// the #1 answer of a past board. The past board is a deterministic pick for the day (the same for
// every player, cached per day), drawn from stored boards older than today's. The server checks
// the guess with the core match function (matchGuess against the past board's visible tiles), the
// shot is claimed atomically (SET NX, so it can never be taken twice), and a correct shot adds a
// bonus badge to the player's own record (badges, plays, win streak).
import {redis} from '@devvit/web/server'
import {matchGuess} from '../../cluster/index.ts'
import {
  BONUS_GUESS_MAX_LENGTH,
  type BonusAttemptView,
  type BonusGuessRsp,
  type BonusRecordView,
  type BonusRoundExtras,
  type BonusRoundView,
  emptyBonusRecord,
} from '../../shared/features/bonus-round.ts'
import {fnv1a} from '../../shared/util.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getGuess, settleGuess, visibleTiles} from '../guess.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {requireUser} from './util.ts'

const ID = 'bonus-round'
/** Bonus guess requests allowed per user per minute (rejected shots included). */
export const BONUS_WRITES_PER_MINUTE = 10
/** How many past board days are tried (in the deterministic order) before giving up. */
export const MAX_PROBES = 12
/** With a long history, the most recent boards are skipped (players still remember them). */
export const RECENT_SKIP = 3
/** History size (boards) from which RECENT_SKIP applies. */
export const MIN_POOL_FOR_SKIP = 10
/** The day's pick is cached this long (only today's post uses it). */
export const PICK_TTL_SECONDS = 3 * 24 * 60 * 60
/** A "no past board" pick is cached briefly so a fresh install is not re-probed every request. */
export const NONE_PICK_TTL_SECONDS = 60 * 60
const MAX_TX_ATTEMPTS = 4

export const BK = {
  /** string: chosen source board day for the bonus round of `postDay` ('-1' = none). TTL PICK_TTL_SECONDS. */
  pick: (postDay: number) => `agora:f:bonus-round:pick:${postDay}`,
  /** string: JSON StoredAttempt, set NX (one shot per day). TTL userDataTtlSeconds. */
  attempt: (postDay: number, userId: string) =>
    `agora:f:bonus-round:try:${postDay}:${userId}`,
  /** string: JSON StoredRecord, the player's own bonus record. TTL userDataTtlSeconds (refreshed on write). */
  record: (userId: string) => `agora:f:bonus-round:user:${userId}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:bonus-round:rl:${userId}:${minute}`,
} as const

export type StoredAttempt = BonusAttemptView & {sourceDay: number}
export type StoredRecord = BonusRecordView & {
  /** Post day of the last correct shot (streak bookkeeping); 0 if none. */
  lastWinDay: number
  /** Post day of the last shot; 0 if none. */
  lastDay: number
}

// ------------------------------------------------------------------ pure helpers

/** FNV-1a 32-bit hash: stable across runtimes, used for the deterministic daily pick. */
export {fnv1a as hash32}

/**
 * Past board days to try for the bonus round of `postDay`, in order. Today's board is day
 * postDay - 1, so the pool is board days 0..postDay - 2 (day 0 is the prologue board). With a long
 * history the newest RECENT_SKIP boards are left out. The start is a hash of the post day, so the
 * pick is the same for every player and changes daily; following days wrap around the pool.
 */
export function candidateDays(postDay: number, max = MAX_PROBES): number[] {
  if (!Number.isInteger(postDay) || postDay < 2 || max <= 0) return []
  const newest = postDay - 2
  const poolSize = newest + 1
  const size = poolSize >= MIN_POOL_FOR_SKIP ? poolSize - RECENT_SKIP : poolSize
  const start = fnv1a(`agora-bonus:${postDay}`) % size
  const out: number[] = []
  for (let i = 0; i < Math.min(size, max); i++) out.push((start + i) % size)
  return out
}

const fold = (s: string) => s.trim().toLocaleLowerCase('en-US')

/** True when `board` can host a bonus round next to today's board `today`. */
export function usableBoard(
  board: StoredBoard | null,
  today: StoredBoard | null,
): board is StoredBoard {
  if (!board) return false
  if (visibleTiles(board).length === 0) return false
  if (typeof board.prompt !== 'string' || !board.prompt.trim()) return false
  if (today && fold(today.prompt) === fold(board.prompt)) return false
  return true
}

/** Judges one shot against the past board: correct only when the guess matches its #1 tile. */
export function judgeGuess(
  board: StoredBoard,
  clean: string,
): {correct: boolean; rank: number | null; answer: string; share: number} {
  const tiles = visibleTiles(board)
  const top = tiles[0]
  if (!top) throw new FeatureError(404, 'no_board', 'No bonus round today.')
  const index = matchGuess(clean, tiles)
  return {
    correct: index === 0,
    rank: index >= 0 ? index + 1 : null,
    answer: top.label,
    share: top.share,
  }
}

const nonNeg = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0

export function parseRecord(raw: string | null | undefined): StoredRecord {
  const empty: StoredRecord = {...emptyBonusRecord(), lastWinDay: 0, lastDay: 0}
  if (!raw) return empty
  try {
    const v = JSON.parse(raw) as Partial<StoredRecord> | null
    if (!v || typeof v !== 'object') return empty
    const streak = nonNeg(v.streak)
    return {
      badges: nonNeg(v.badges),
      plays: nonNeg(v.plays),
      streak,
      best: Math.max(nonNeg(v.best), streak),
      lastWinDay: nonNeg(v.lastWinDay),
      lastDay: nonNeg(v.lastDay),
    }
  } catch (err) {
    console.error('bonus-round: bad record JSON in redis', err)
    return empty
  }
}

/** Record after a shot on `postDay`. Idempotent per day: a day already counted is not re-applied. */
export function applyShot(
  rec: StoredRecord,
  postDay: number,
  correct: boolean,
): StoredRecord {
  if (rec.lastDay >= postDay) return rec
  const streak = correct
    ? rec.lastWinDay === postDay - 1
      ? rec.streak + 1
      : 1
    : 0
  return {
    badges: rec.badges + (correct ? 1 : 0),
    plays: rec.plays + 1,
    streak,
    best: Math.max(rec.best, streak),
    lastWinDay: correct ? postDay : rec.lastWinDay,
    lastDay: postDay,
  }
}

/** Public view of a record; a win streak whose last win is older than yesterday shows as 0. */
export function recordView(
  rec: StoredRecord,
  currentDay: number,
): BonusRecordView {
  const alive = rec.lastWinDay > 0 && rec.lastWinDay >= currentDay - 1
  return {
    badges: rec.badges,
    plays: rec.plays,
    streak: alive ? rec.streak : 0,
    best: rec.best,
  }
}

export function parseAttempt(
  raw: string | null | undefined,
): StoredAttempt | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredAttempt> | null
    if (
      !v ||
      typeof v.guess !== 'string' ||
      typeof v.correct !== 'boolean' ||
      typeof v.answer !== 'string'
    ) {
      return null
    }
    return {
      guess: v.guess,
      correct: v.correct,
      rank: typeof v.rank === 'number' && v.rank > 0 ? v.rank : null,
      answer: v.answer,
      share: nonNeg(v.share),
      at: nonNeg(v.at),
      sourceDay: nonNeg(v.sourceDay),
    }
  } catch (err) {
    console.error('bonus-round: bad attempt JSON in redis', err)
    return null
  }
}

const toAttemptView = (a: StoredAttempt): BonusAttemptView => ({
  guess: a.guess,
  correct: a.correct,
  rank: a.rank,
  answer: a.answer,
  share: a.share,
  at: a.at,
})

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`bonus-round: expire ${key} failed`, err)
  }
}

/**
 * The past board for today's bonus round, or null when there is none. The first caller of the
 * day probes candidateDays() and caches the winner (SET NX, so concurrent first callers agree);
 * a cached board that has since become unusable (mods removed every tile) means no round.
 */
export async function pickRound(
  postDay: number,
  today: StoredBoard | null,
): Promise<StoredBoard | null> {
  const key = BK.pick(postDay)
  const cached = await redis.get(key)
  if (cached !== undefined && cached !== null) {
    const day = Number.parseInt(cached, 10)
    if (!Number.isInteger(day) || day < 0) return null
    const board = await getBoard(day)
    return usableBoard(board, today) ? board : null
  }
  let chosen: StoredBoard | null = null
  for (const day of candidateDays(postDay)) {
    const board = await getBoard(day)
    if (usableBoard(board, today)) {
      chosen = board
      break
    }
  }
  const value = chosen ? String(chosen.day) : '-1'
  const won = await redis.set(key, value, {nx: true})
  if (won) {
    await expireSafe(key, chosen ? PICK_TTL_SECONDS : NONE_PICK_TTL_SECONDS)
    return chosen
  }
  // Another request cached a pick first: use that one so everyone sees the same round.
  const other = await redis.get(key)
  if (other === value || other === undefined || other === null) return chosen
  const day = Number.parseInt(other, 10)
  if (!Number.isInteger(day) || day < 0) return null
  const board = await getBoard(day)
  return usableBoard(board, today) ? board : null
}

function roundView(postDay: number, board: StoredBoard): BonusRoundView {
  return {
    postDay,
    sourceDay: board.day,
    prompt: board.prompt,
    seeded: board.seeded === true,
    tiles: visibleTiles(board).length,
  }
}

async function readRecord(userId: string): Promise<StoredRecord> {
  return parseRecord(await redis.get(BK.record(userId)))
}

async function readAttempt(
  postDay: number,
  userId: string,
): Promise<StoredAttempt | null> {
  return parseAttempt(await redis.get(BK.attempt(postDay, userId)))
}

/** Compare-and-set of the record key (WATCH/MULTI/EXEC; compare-then-set without a slot). */
async function commitRecord(
  key: string,
  before: string | null | undefined,
  next: string,
): Promise<boolean> {
  const prev = before ?? undefined
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('bonus-round: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    await redis.set(key, next)
    await expireSafe(key, userDataTtlSeconds)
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
    if (ok) await expireSafe(key, userDataTtlSeconds)
    return ok
  } catch (err) {
    console.error('bonus-round: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('bonus-round: discard failed', discardErr)
    }
    return false
  }
}

/** Applies a shot to the player's record; retried on conflict. Returns the new record. */
async function recordShot(
  userId: string,
  postDay: number,
  correct: boolean,
): Promise<StoredRecord> {
  const key = BK.record(userId)
  for (let i = 0; i < MAX_TX_ATTEMPTS; i++) {
    const before = await redis.get(key)
    const rec = parseRecord(before)
    const next = applyShot(rec, postDay, correct)
    if (next === rec) return rec
    if (await commitRecord(key, before, JSON.stringify(next))) return next
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'Your bonus result collided with another request. Refresh to see it.',
  )
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = BK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  return n > BONUS_WRITES_PER_MINUTE
}

async function buildExtras(
  postDay: number,
  currentDay: number,
  userId: string,
  today: StoredBoard,
  unlocked: boolean,
): Promise<BonusRoundExtras> {
  const [round, attempt, rec] = await Promise.all([
    pickRound(postDay, today),
    readAttempt(postDay, userId),
    readRecord(userId),
  ])
  return {
    available: round !== null || attempt !== null,
    unlocked,
    round: round && unlocked ? roundView(postDay, round) : null,
    attempt: attempt ? toAttemptView(attempt) : null,
    record: recordView(rec, currentDay),
  }
}

// ------------------------------------------------------------------ route

registerRoute('api/f/bonus-round/guess', 'POST', async req => {
  const userId = requireUser(req, 'play the bonus round')
  const raw = req.body.guess
  if (typeof raw !== 'string') {
    throw new FeatureError(400, 'empty', 'Type your bonus guess first.')
  }
  const filtered = filterAnswer(raw, BONUS_GUESS_MAX_LENGTH)
  if (!filtered.ok) {
    throw new FeatureError(400, filtered.code, filtered.reason)
  }
  if (req.postDay !== req.currentDay) {
    throw new FeatureError(
      409,
      'closed',
      "The bonus round is only on today's post.",
    )
  }
  const now = Date.now()
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const postDay = req.postDay
  const today = await getBoard(postDay - 1)
  if (!today) {
    throw new FeatureError(404, 'no_board', 'There is no board to play yet.')
  }
  const stored = await getGuess(postDay, userId)
  const status = stored ? settleGuess(today, stored, now).g.status : 'playing'
  if (status === 'playing') {
    throw new FeatureError(
      409,
      'closed',
      "Finish today's board to unlock the bonus round.",
    )
  }
  const existing = await readAttempt(postDay, userId)
  if (existing) {
    throw new FeatureError(
      409,
      'game_over',
      "You've already played today's bonus round. Come back tomorrow.",
    )
  }
  const round = await pickRound(postDay, today)
  if (!round) {
    throw new FeatureError(404, 'no_board', 'There is no bonus round today.')
  }
  const verdict = judgeGuess(round, filtered.clean)
  const attempt: StoredAttempt = {
    guess: filtered.clean,
    ...verdict,
    at: now,
    sourceDay: round.day,
  }
  // Claim the one shot atomically: a double submit (two tabs) gets exactly one winner.
  const key = BK.attempt(postDay, userId)
  const claimed = await redis.set(key, JSON.stringify(attempt), {nx: true})
  if (!claimed) {
    throw new FeatureError(
      409,
      'game_over',
      "You've already played today's bonus round. Come back tomorrow.",
    )
  }
  await expireSafe(key, userDataTtlSeconds)
  let rec: StoredRecord
  try {
    rec = await recordShot(userId, postDay, verdict.correct)
  } catch (err) {
    // The shot stands (it is claimed above); only the badge counter missed this one.
    console.error('bonus-round: recording the shot failed', err)
    rec = await readRecord(userId)
  }
  const extras: BonusRoundExtras = {
    available: true,
    unlocked: true,
    round: roundView(postDay, round),
    attempt: toAttemptView(attempt),
    record: recordView(rec, req.currentDay),
  }
  const rsp: BonusGuessRsp = {
    attempt: toAttemptView(attempt),
    extras,
    badgeEarned: verdict.correct,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId || !c.board || !c.guess) return undefined
  if (c.postDay !== c.currentDay) return undefined
  try {
    return await buildExtras(
      c.postDay,
      c.currentDay,
      c.userId,
      c.board,
      c.guess.status !== 'playing',
    )
  } catch (err) {
    console.error('bonus-round: state extras failed', err)
    return undefined
  }
})

onFinish(ID, async c => {
  if (c.postDay !== c.currentDay) return undefined
  try {
    return await buildExtras(c.postDay, c.currentDay, c.userId, c.board, true)
  } catch (err) {
    console.error('bonus-round: finish extras failed', err)
    return undefined
  }
})

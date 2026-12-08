// Feature "board-rating": after finishing a game, a player rates how fair/fun the board was
// (1-5 stars). One rating per player per board, changeable for RATING_WINDOW_DAYS. The per-board
// aggregate is a hash of star buckets updated with atomic HINCRBY; the player's own rating is a
// per-user string (TTL userDataTtlSeconds) written with WATCH/MULTI so a double-submit can never
// count twice. Mods get per-day averages for the last RATING_SUMMARY_DAYS days.
// - stateExtras / finish extras: BoardRatingExtras (your stars, community average + count).
// - POST api/f/board-rating/rate {stars}: rate or change your rating.
// - GET api/f/board-rating/summary: moderators only.
import {redis} from '@devvit/web/server'
import {
  aggregateOf,
  type BoardRatingDay,
  BoardRatingEndpoint,
  type BoardRatingExtras,
  type BoardRatingRateRsp,
  type BoardRatingSummaryRsp,
  isStars,
  RATING_MAX,
  RATING_MIN,
  RATING_SUMMARY_DAYS,
  RATING_WINDOW_DAYS,
  type RatingDistribution,
} from '../../shared/features/board-rating.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getGuess, settleGuess} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {isModerator} from '../perm.ts'
import {requireUser} from './util.ts'

const ID = 'board-rating'
/** Rate/summary requests allowed per user per minute. */
export const RATINGS_PER_MINUTE = 10
/** Aggregates are not user data; they outlive the per-user votes so mods can look back. */
export const AGG_TTL_SECONDS = 90 * 24 * 60 * 60
const MAX_TX_ATTEMPTS = 3

export const BRK = {
  /** string: the player's stars ("1".."5") for the board of `postDay`. TTL userDataTtlSeconds. */
  vote: (postDay: number, userId: string) =>
    `agora:f:board-rating:vote:${postDay}:${userId}`,
  /** hash: s1..s5 -> number of ratings with that many stars. TTL AGG_TTL_SECONDS. */
  agg: (postDay: number) => `agora:f:board-rating:agg:${postDay}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:board-rating:rl:${userId}:${minute}`,
} as const

/** Hash field of a star bucket. */
export const bucketField = (stars: number): string => `s${stars}`

// ------------------------------------------------------------------ pure helpers

/** Distribution from the stored bucket hash; missing/garbage fields read as 0. */
export function parseAgg(
  hash: Record<string, string> | null | undefined,
): RatingDistribution {
  const d: RatingDistribution = [0, 0, 0, 0, 0]
  if (!hash) return d
  for (let s = RATING_MIN; s <= RATING_MAX; s++) {
    const n = Number.parseInt(hash[bucketField(s)] ?? '', 10)
    d[s - 1] = Number.isFinite(n) && n > 0 ? n : 0
  }
  return d
}

/** The player's stored stars, or null when missing/invalid. */
export function parseVote(raw: string | null | undefined): number | null {
  if (!raw || !/^[1-5]$/.test(raw)) return null
  const n = Number(raw)
  return isStars(n) ? n : null
}

/** Validates the rate body; throws a 400 FeatureError on anything but an integer 1-5. */
export function parseRateBody(body: Record<string, unknown>): number {
  const stars = body.stars
  if (!isStars(stars)) {
    throw new FeatureError(
      400,
      'empty',
      `Pick a rating from ${RATING_MIN} to ${RATING_MAX} stars.`,
    )
  }
  return stars
}

/** Bucket changes for moving a player's rating from `prev` to `next`. */
export function voteDelta(
  prev: number | null,
  next: number,
): {field: string; by: number}[] {
  if (prev === next) return []
  const out = [{field: bucketField(next), by: 1}]
  if (prev !== null) out.unshift({field: bucketField(prev), by: -1})
  return out
}

/** True when the board of `postDay` can still be rated on `currentDay`. */
export function inRatingWindow(postDay: number, currentDay: number): boolean {
  return (
    Number.isInteger(postDay) &&
    postDay >= 1 &&
    postDay <= currentDay &&
    currentDay - postDay <= RATING_WINDOW_DAYS
  )
}

/** Post days the moderator summary covers, newest first. */
export function summaryDays(currentDay: number): number[] {
  const out: number[] = []
  for (let d = currentDay; d >= 1 && out.length < RATING_SUMMARY_DAYS; d--) {
    out.push(d)
  }
  return out
}

export function buildExtras(args: {
  day: number
  dist: RatingDistribution
  mine: number | null
  canRate: boolean
  isMod: boolean
}): BoardRatingExtras {
  return {
    ...aggregateOf(args.dist),
    day: args.day,
    mine: args.mine,
    canRate: args.canRate,
    isMod: args.isMod,
  }
}

// ------------------------------------------------------------------ redis helpers

async function readDist(postDay: number): Promise<RatingDistribution> {
  return parseAgg(await redis.hGetAll(BRK.agg(postDay)))
}

async function readVote(
  postDay: number,
  userId: string | null,
): Promise<number | null> {
  if (!userId) return null
  return parseVote(await redis.get(BRK.vote(postDay, userId)))
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`board-rating: expire ${key} failed`, err)
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = BRK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > RATINGS_PER_MINUTE
}

/**
 * Writes the vote only if the key still holds `before` (WATCH/MULTI/EXEC). Falls back to
 * compare-then-set when no transaction slot is available (the key is per user, so only that
 * user's own double-submit can race).
 */
async function commitVote(
  key: string,
  before: string | null,
  next: string,
): Promise<boolean> {
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('board-rating: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? null) !== before) return false
    await redis.set(key, next)
    return true
  }
  try {
    if (((await redis.get(key)) ?? null) !== before) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next)
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('board-rating: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('board-rating: discard failed', discardErr)
    }
    return false
  }
}

/** Applies the bucket changes atomically per field; a bucket never stays below 0. */
async function applyDelta(
  postDay: number,
  delta: {field: string; by: number}[],
): Promise<void> {
  const key = BRK.agg(postDay)
  for (const {field, by} of delta) {
    const n = await redis.hIncrBy(key, field, by)
    if (n < 0) await redis.hSet(key, {[field]: '0'})
  }
  if (delta.length > 0) await expireSafe(key, AGG_TTL_SECONDS)
}

// ------------------------------------------------------------------ route helpers

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can see board ratings.',
    )
  }
  return req.userId
}

async function limit(userId: string, now: number): Promise<void> {
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

/** True once the player's game on `postDay` is over (settled against the current board). */
async function hasFinished(
  board: StoredBoard,
  postDay: number,
  userId: string,
  now: number,
): Promise<boolean> {
  const g = await getGuess(postDay, userId)
  if (!g || !Array.isArray(g.misses)) return false
  return settleGuess(board, g, now).g.status !== 'playing'
}

// ------------------------------------------------------------------ routes

registerRoute(BoardRatingEndpoint.Rate, 'POST', async req => {
  const userId = requireUser(req, 'rate the board')
  const stars = parseRateBody(req.body)
  const postDay = req.postDay
  if (!inRatingWindow(postDay, req.currentDay)) {
    throw new FeatureError(409, 'closed', 'Ratings for this board are closed.')
  }
  const now = Date.now()
  await limit(userId, now)
  const board = await getBoard(postDay - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board to rate.')
  }
  if (!(await hasFinished(board, postDay, userId, now))) {
    throw new FeatureError(
      409,
      'closed',
      'Finish the game before rating the board.',
    )
  }
  const key = BRK.vote(postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = (await redis.get(key)) ?? null
    const prev = parseVote(before)
    const delta = voteDelta(prev, stars)
    if (delta.length > 0) {
      if (!(await commitVote(key, before, String(stars)))) continue
      await applyDelta(postDay, delta)
    }
    // SET clears the TTL; restart the retention clock on every write (and on a no-op re-rate).
    await expireSafe(key, userDataTtlSeconds)
    const rsp: BoardRatingRateRsp = {
      extras: buildExtras({
        day: postDay,
        dist: await readDist(postDay),
        mine: stars,
        canRate: true,
        isMod: false,
      }),
    }
    return rsp
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another rating. Please try again.',
  )
})

registerRoute(BoardRatingEndpoint.Summary, 'GET', async req => {
  const userId = await requireMod(req)
  await limit(userId, Date.now())
  const days = summaryDays(req.currentDay)
  const rows = await Promise.all(
    days.map(async (day): Promise<BoardRatingDay | null> => {
      const [board, dist] = await Promise.all([
        getBoard(day - 1),
        readDist(day),
      ])
      if (!board) return null
      return {
        day,
        prompt: typeof board.prompt === 'string' ? board.prompt : '',
        seeded: board.seeded === true,
        ...aggregateOf(dist),
      }
    }),
  )
  const listed = rows.filter((r): r is BoardRatingDay => r !== null)
  const total: number[] = [0, 0, 0, 0, 0]
  for (const r of listed) {
    r.distribution.forEach((n, i) => {
      total[i] = (total[i] ?? 0) + n
    })
  }
  const rsp: BoardRatingSummaryRsp = {
    currentDay: req.currentDay,
    days: listed,
    overall: aggregateOf(total),
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.board) return undefined
  try {
    const [dist, mine, isMod] = await Promise.all([
      readDist(c.postDay),
      readVote(c.postDay, c.userId),
      c.username ? c.isMod() : Promise.resolve(false),
    ])
    const finished = !!c.guess && c.guess.status !== 'playing'
    return buildExtras({
      day: c.postDay,
      dist,
      mine,
      canRate:
        !!c.userId && finished && inRatingWindow(c.postDay, c.currentDay),
      isMod,
    })
  } catch (err) {
    console.error('board-rating: state extras failed', err)
    return undefined
  }
})

onFinish(ID, async c => {
  try {
    const [dist, mine] = await Promise.all([
      readDist(c.postDay),
      readVote(c.postDay, c.userId),
    ])
    return buildExtras({
      day: c.postDay,
      dist,
      mine,
      canRate: inRatingWindow(c.postDay, c.currentDay),
      isMod: false,
    })
  } catch (err) {
    console.error('board-rating: finish extras failed', err)
    return undefined
  }
})

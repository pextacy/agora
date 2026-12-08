// Feature "tile-bingo": a weekly 4x4 card of small feats (src/shared/features/tile-bingo.ts).
// Squares are marked only on the server, from the stored finish (game view, final score, streak)
// and the answer hook; each square is claimed with HSETNX so racing tabs mark it once. The games
// counter behind "finish N games" moves once per post.
import {redis} from '@devvit/web/server'
import {
  type BingoCard,
  type BingoSquareDef,
  type BingoSquareId,
  bingoCardFor,
  completedLines,
  featsOfGame,
  TileBingoEndpoint,
  type TileBingoExtras,
  type TileBingoRsp,
} from '../../shared/features/tile-bingo.ts'
import {isoWeekEnd, isoWeekKey} from '../../shared/features/weekly-challenge.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onAnswerAccepted,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = 'tile-bingo'
export const READS_PER_MINUTE = 30

export const TBK = {
  /** hash per user and ISO week: s:<square> -> epoch ms, g:<postDay> guard, games counter. TTL userDataTtlSeconds. */
  week: (userId: string, week: string) =>
    `agora:f:tile-bingo:u:${userId}:w:${week}`,
  rate: (userId: string, minute: number) =>
    `agora:f:tile-bingo:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

export function buildCard(
  defs: readonly BingoSquareDef[],
  week: string,
  raw: Record<string, string>,
  now: number,
): BingoCard {
  const squares = defs.map(d => {
    const at = toPosInt(raw[`s:${d.id}`])
    return {
      id: d.id,
      icon: d.icon,
      label: d.label,
      markedAt: at > 0 ? at : null,
    }
  })
  const flags = squares.map(s => s.markedAt !== null)
  return {
    week,
    squares,
    lines: completedLines(flags),
    marked: flags.filter(Boolean).length,
    endsAt: isoWeekEnd(now),
  }
}

// ------------------------------------------------------------------ redis

async function readWeek(
  userId: string,
  week: string,
): Promise<Record<string, string>> {
  return (await redis.hGetAll(TBK.week(userId, week))) ?? {}
}

/** Marks the squares of `ids` that are on this week's card; returns those newly marked. */
export async function mark(
  userId: string,
  week: string,
  defs: readonly BingoSquareDef[],
  ids: ReadonlySet<BingoSquareId>,
  now: number,
): Promise<BingoSquareId[]> {
  const key = TBK.week(userId, week)
  const todo = defs.filter(d => ids.has(d.id))
  const won = await Promise.all(
    todo.map(d => redis.hSetNX(key, `s:${d.id}`, String(now))),
  )
  const fresh = todo.filter((_, i) => won[i] === 1).map(d => d.id)
  if (fresh.length > 0) await redis.expire(key, userDataTtlSeconds)
  return fresh
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TBK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

async function cardFor(userId: string, now: number): Promise<BingoCard> {
  const week = isoWeekKey(now)
  return buildCard(bingoCardFor(now), week, await readWeek(userId, week), now)
}

// ------------------------------------------------------------------ routes

registerRoute(TileBingoEndpoint.Card, 'GET', async req => {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', 'Log in to play tile bingo.')
  }
  const now = Date.now()
  if (await rateLimited(req.userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const rsp: TileBingoRsp = {card: await cardFor(req.userId, now)}
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  const now = Date.now()
  const week = isoWeekKey(now)
  const defs = bingoCardFor(now)
  const key = TBK.week(c.userId, week)
  const before = await readWeek(c.userId, week)
  let games = toPosInt(before.games)
  if ((await redis.hSetNX(key, `g:${c.postDay}`, '1')) === 1) {
    games = await redis.hIncrBy(key, 'games', 1)
    await redis.expire(key, userDataTtlSeconds)
  }
  const feats = featsOfGame({
    view: c.view,
    score: c.score,
    at: now,
    streak: c.streak.current,
    gamesThisWeek: games,
  })
  const newSquares = await mark(c.userId, week, defs, feats, now)
  const card = buildCard(defs, week, await readWeek(c.userId, week), now)
  const had = new Set(buildCard(defs, week, before, now).lines)
  const out: TileBingoExtras = {
    card,
    newSquares,
    newLines: card.lines.filter(l => !had.has(l)),
  }
  return out
})

onAnswerAccepted(ID, async c => {
  const now = Date.now()
  await mark(
    c.userId,
    isoWeekKey(now),
    bingoCardFor(now),
    new Set<BingoSquareId>(['answer']),
    now,
  )
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const out: TileBingoExtras = {
    card: await cardFor(c.userId, Date.now()),
    newSquares: [],
    newLines: [],
  }
  return out
})

// Feature "welcome-back": remembers the last game day each player opened the game. A visit after
// AWAY_MIN_DAYS or more game days builds a one-off card (days away, the most played boards they
// missed with the crowd's top answer, what happened to their streak), stored so it is built once
// and shown until dismissed or the day ends. xp-levels has no bonus hook, so there is no XP bonus.
import {redis} from '@devvit/web/server'
import {isBoardPublic} from '../../shared/features/on-this-day.ts'
import {
  AWAY_MIN_DAYS,
  MISSED_TOP,
  type MissedBoard,
  WELCOME_BACK_ID,
  type WelcomeBackCard,
  type WelcomeBackDismissRsp,
  type WelcomeBackExtras,
} from '../../shared/features/welcome-back.ts'
import {toPosInt} from '../../shared/util.ts'
import {getBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = WELCOME_BACK_ID
const WRITES_PER_MINUTE = 10
/** Most missed days looked at when building a card. */
const SCAN_DAYS = 30
const PROMPT_MAX = 200
const LABEL_MAX = 60

export const WBK = {
  /** hash: seen (last game day opened), ret (day of the latest return), card (JSON), dismissed (day). TTL userDataTtlSeconds. */
  user: (userId: string) => `agora:f:${ID}:u:${userId}`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** Pure: the post days missed between the last visit and today, newest first, capped. */
export function missedDays(lastSeen: number, today: number): number[] {
  const out: number[] = []
  for (let d = today - 1; d > lastSeen && out.length < SCAN_DAYS; d--) {
    if (d >= 1) out.push(d)
  }
  return out
}

/** Pure: days ranked by players (most first; ties: more recent first), top `n`. */
export function topDays(
  counts: readonly {day: number; players: number}[],
  n: number,
): {day: number; players: number}[] {
  return counts
    .filter(c => c.players > 0)
    .sort((a, b) => b.players - a.players || b.day - a.day)
    .slice(0, n)
}

/** Pure: true when the gap since `lastSeen` counts as a return. */
export function isReturn(lastSeen: number | null, today: number): boolean {
  return lastSeen !== null && lastSeen > 0 && today - lastSeen >= AWAY_MIN_DAYS
}

export function parseCard(raw: string | undefined): WelcomeBackCard | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as WelcomeBackCard | null
    if (
      !v ||
      typeof v.awayDays !== 'number' ||
      typeof v.lastSeenDay !== 'number' ||
      !Array.isArray(v.top) ||
      !v.streak
    ) {
      return null
    }
    return v
  } catch {
    return null
  }
}

// ------------------------------------------------------------------ redis helpers

async function missedBoard(
  day: number,
  players: number,
  today: number,
): Promise<MissedBoard | null> {
  const board = await getBoard(day - 1)
  if (!board) return null
  const removed = new Set(board.removed)
  // A post that can still be played for credit keeps its answers hidden.
  const top = isBoardPublic(board.day, today)
    ? board.tiles.find(t => !removed.has(t.key))
    : undefined
  return {
    day,
    prompt: String(board.prompt ?? '').slice(0, PROMPT_MAX),
    players,
    topAnswer: top ? top.label.slice(0, LABEL_MAX) : null,
  }
}

export async function buildCard(
  userId: string,
  lastSeen: number,
  today: number,
): Promise<WelcomeBackCard> {
  const days = missedDays(lastSeen, today)
  const [counts, streakH] = await Promise.all([
    Promise.all(
      days.map(async day => ({
        day,
        players: await redis.zCard(K.leaderboard(day)),
      })),
    ),
    redis.hGetAll(K.streak(userId)),
  ])
  const top = (
    await Promise.all(
      topDays(counts, MISSED_TOP).map(c =>
        missedBoard(c.day, c.players, today),
      ),
    )
  ).filter((b): b is MissedBoard => b !== null)
  const lastDay = toPosInt(streakH?.lastDay)
  const alive = lastDay > 0 && lastDay >= today - 1
  return {
    lastSeenDay: lastSeen,
    awayDays: today - lastSeen,
    missedCount: Math.max(0, today - lastSeen - 1),
    top,
    streak: {
      lost: lastDay > 0 && !alive ? toPosInt(streakH?.current) : 0,
      best: toPosInt(streakH?.best),
      lastDay: lastDay > 0 ? lastDay : null,
    },
  }
}

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

/**
 * Records today's visit and returns the card to show, if any. The first visit of a return
 * builds and stores the card; later visits that day reuse it.
 */
export async function visit(
  userId: string,
  today: number,
): Promise<WelcomeBackExtras | null> {
  if (today < 1) return null
  const key = WBK.user(userId)
  const h = (await redis.hGetAll(key)) ?? {}
  if (toPosInt(h.ret) === today) {
    const card = parseCard(h.card)
    return card && toPosInt(h.dismissed) !== today ? {card, day: today} : null
  }
  let lastSeen: number | null = toPosInt(h.seen) || null
  if (lastSeen === null) {
    // First visit since this feature shipped: the last streak day is the best guess.
    lastSeen = toPosInt(await redis.hGet(K.streak(userId), 'lastDay')) || null
  }
  if (lastSeen !== null && lastSeen >= today) return null
  if (isReturn(lastSeen, today) && lastSeen !== null) {
    const card = await buildCard(userId, lastSeen, today)
    await redis.hSet(key, {
      seen: String(today),
      ret: String(today),
      card: JSON.stringify(card),
    })
    await touch(key)
    return {card, day: today}
  }
  await redis.hSet(key, {seen: String(today)})
  await touch(key)
  return null
}

// ------------------------------------------------------------------ routes + hooks

function requireUser(req: FeatureReq): string {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', 'Log in first.')
  }
  return req.userId
}

registerRoute(
  'api/f/welcome-back/dismiss',
  'POST',
  async (req): Promise<WelcomeBackDismissRsp> => {
    const userId = requireUser(req)
    const rl = WBK.rate(userId, Math.floor(Date.now() / 60_000))
    const n = await redis.incrBy(rl, 1)
    if (n === 1) await redis.expire(rl, 120)
    if (n > WRITES_PER_MINUTE) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    if (req.body.day !== req.currentDay) {
      throw new FeatureError(409, 'closed', 'The day has changed. Reload.')
    }
    const key = WBK.user(userId)
    await redis.hSet(key, {dismissed: String(req.currentDay)})
    await touch(key)
    return {dismissed: true}
  },
)

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  return (await visit(c.userId, c.currentDay)) ?? undefined
})

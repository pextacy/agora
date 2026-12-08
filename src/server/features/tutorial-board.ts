// Feature "tutorial-board": an interactive practice board for first-time players. The board is
// played entirely client-side (src/client/features/tutorial-board.ts); the server only
// - adds StateRsp.extras['tutorial-board'] = {firstTime, choice} so the auto-offer follows the
//   player across devices,
// - records the player's choice (completed / dismissed) with a TTL, rate-limited, and
// - keeps aggregate counts (each player counted once per choice) for moderators.
// Nothing here touches the real board, guesses, streaks or scores.
import {redis} from '@devvit/web/server'
import {
  isFirstTimer,
  TUTORIAL_TILES,
  TutorialBoardEndpoint,
  type TutorialBoardExtras,
  type TutorialChoice,
  type TutorialChoiceRsp,
  type TutorialStatsRsp,
} from '../../shared/features/tutorial-board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {isModerator} from '../perm.ts'
import {requireUser} from './util.ts'

const ID = 'tutorial-board'
/** Choice writes allowed per user per minute. */
export const TUTORIAL_WRITES_PER_MINUTE = 10
const MAX_TX_ATTEMPTS = 3

export const TBK = {
  /** string: JSON StoredChoice for a player. TTL userDataTtlSeconds (refreshed on write). */
  user: (userId: string) => `agora:f:tutorial-board:user:${userId}`,
  /** hash: completed / dismissed -> count of players (each counted once per choice). */
  stats: () => 'agora:f:tutorial-board:stats',
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:tutorial-board:rl:${userId}:${minute}`,
}

export type StoredChoice = {
  how: TutorialChoice
  at: number
  /** Practice tiles found (informational, clamped; never scored). */
  found: number
}

// ------------------------------------------------------------------ pure helpers

/** Clamps a client-reported found count to 0..TUTORIAL_TILES.length (0 when not a number). */
export function clampFound(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 0
  return Math.max(0, Math.min(TUTORIAL_TILES.length, Math.floor(v)))
}

export function parseChoice(
  raw: string | null | undefined,
): StoredChoice | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredChoice> | null
    if (!v || typeof v !== 'object') return null
    if (v.how !== 'done' && v.how !== 'dismissed') return null
    const at =
      typeof v.at === 'number' && Number.isFinite(v.at) && v.at >= 0 ? v.at : 0
    return {how: v.how, at, found: clampFound(v.found)}
  } catch (err) {
    console.error('tutorial-board: bad JSON in redis', err)
    return null
  }
}

/**
 * Whether recording `next` over `prev` changes anything. "done" is final; "dismissed" can be
 * upgraded to "done" (a player who said "no thanks" may still play it from the hub).
 */
export function shouldRecord(
  prev: StoredChoice | null,
  next: TutorialChoice,
): boolean {
  if (!prev) return true
  return prev.how === 'dismissed' && next === 'done'
}

// ------------------------------------------------------------------ redis helpers

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TBK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > TUTORIAL_WRITES_PER_MINUTE
}

/** Reads a player's stored choice; never throws (a read error means "unknown"). */
export async function readChoice(userId: string): Promise<StoredChoice | null> {
  try {
    return parseChoice(await redis.get(TBK.user(userId)))
  } catch (err) {
    console.error('tutorial-board: read failed', err)
    return null
  }
}

async function bumpStat(how: TutorialChoice): Promise<void> {
  try {
    await redis.hIncrBy(
      TBK.stats(),
      how === 'done' ? 'completed' : 'dismissed',
      1,
    )
  } catch (err) {
    // Aggregate counts are best-effort; the player's own record is already saved.
    console.error('tutorial-board: stats increment failed', err)
  }
}

/**
 * Records `how` for the player with WATCH/MULTI so two concurrent requests (two tabs) cannot
 * both count as the first completion. Returns the resulting choice and whether it changed.
 */
async function record(
  userId: string,
  how: TutorialChoice,
  found: number,
  now: number,
): Promise<TutorialChoiceRsp> {
  const key = TBK.user(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const tx = await redis.watch(key)
    const prev = parseChoice(await redis.get(key))
    if (!shouldRecord(prev, how)) {
      await tx.unwatch()
      return {choice: prev?.how ?? how, changed: false}
    }
    const value: StoredChoice = {
      how,
      at: now,
      found: how === 'done' ? found : 0,
    }
    await tx.multi()
    await tx.set(key, JSON.stringify(value), {
      expiration: new Date(now + userDataTtlSeconds * 1000),
    })
    const res = await tx.exec()
    if (res === null) continue
    await bumpStat(how)
    return {choice: how, changed: true}
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another request. Please try again.',
  )
}

async function handleChoice(
  req: FeatureReq,
  how: TutorialChoice,
): Promise<TutorialChoiceRsp> {
  const userId = requireUser(req, 'save your practice progress')
  const now = Date.now()
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const found = how === 'done' ? clampFound(req.body.found) : 0
  return record(userId, how, found, now)
}

// ------------------------------------------------------------------ hooks + routes

onStateExtras(ID, async c => {
  const extras: TutorialBoardExtras = {
    firstTime: isFirstTimer(c.streak, c.guess),
    choice: null,
  }
  if (!c.userId) return extras
  // Only first-timers need the lookup: veterans are never offered the practice board.
  if (extras.firstTime) {
    extras.choice = (await readChoice(c.userId))?.how ?? null
  }
  return extras
})

registerRoute(TutorialBoardEndpoint.Complete, 'POST', req =>
  handleChoice(req, 'done'),
)

registerRoute(TutorialBoardEndpoint.Dismiss, 'POST', req =>
  handleChoice(req, 'dismissed'),
)

registerRoute(TutorialBoardEndpoint.Stats, 'GET', async req => {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can see practice-board stats.',
    )
  }
  const all = await redis.hGetAll(TBK.stats())
  const n = (v: string | undefined) => {
    const x = Number(v ?? 0)
    return Number.isFinite(x) && x > 0 ? Math.floor(x) : 0
  }
  const out: TutorialStatsRsp = {
    completed: n(all.completed),
    dismissed: n(all.dismissed),
  }
  return out
})

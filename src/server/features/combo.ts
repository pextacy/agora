// Feature "combo": a display-only combo meter. Consecutive hits build a combo (x2, x3...);
// it never changes the score. The live and per-game numbers are derived from the stored guess
// history (never from the client). The best combo of each game is recorded per player while
// playing, and the personal record (best ever, recent games) is updated once when a game ends.
import {redis} from '@devvit/web/server'
import {
  COMBO_MIN,
  COMBO_RECENT_MAX,
  type ComboExtras,
  type ComboFinal,
  type ComboMeRsp,
  type ComboProfile,
  type ComboRecentGame,
  currentRun,
  longestRun,
} from '../../shared/features/combo.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onFinish,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'combo'
/** Profile reads allowed per user per minute. */
const READS_PER_MINUTE = 30
const MAX_TX_ATTEMPTS = 3
/** Post days remembered as already counted (idempotency of the finish hook). */
const COUNTED_MAX = 60
/** Upper bound for any stored combo (a board never has more tiles than this). */
const COMBO_CAP = 100

export const CK = {
  /** string: JSON StoredGame, best combo of a player on the post of `postDay`. TTL userDataTtlSeconds. */
  game: (postDay: number, userId: string) =>
    `agora:f:combo:game:${postDay}:${userId}`,
  /** string: JSON StoredProfile, a player's combo record. TTL userDataTtlSeconds after the last finish. */
  profile: (userId: string) => `agora:f:combo:user:${userId}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:combo:rl:${userId}:${minute}`,
}

export type StoredGame = {best: number; at: number}

export type StoredProfile = {
  best: number
  bestDay: number | null
  games: number
  comboGames: number
  /** Sum of the best combo of every counted game (for the average). */
  sum: number
  recent: ComboRecentGame[]
  /** Post days already counted, most recent first. */
  counted: number[]
}

// ------------------------------------------------------------------ pure helpers

function count(v: unknown, cap = Number.MAX_SAFE_INTEGER): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
    ? Math.min(cap, Math.floor(v))
    : 0
}

function isDay(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

export function emptyProfile(): StoredProfile {
  return {
    best: 0,
    bestDay: null,
    games: 0,
    comboGames: 0,
    sum: 0,
    recent: [],
    counted: [],
  }
}

/** Parses a stored profile, dropping anything malformed. */
export function parseProfile(raw: string | null | undefined): StoredProfile {
  if (!raw) return emptyProfile()
  let v: Partial<StoredProfile>
  try {
    v = JSON.parse(raw) as Partial<StoredProfile>
  } catch (err) {
    console.error('combo: bad profile JSON in redis', err)
    return emptyProfile()
  }
  if (!v || typeof v !== 'object') return emptyProfile()
  const recent = Array.isArray(v.recent)
    ? v.recent
        .filter(
          (x): x is ComboRecentGame =>
            !!x && typeof x === 'object' && isDay(x.day),
        )
        .map(x => ({day: x.day, best: count(x.best, COMBO_CAP)}))
        .slice(0, COMBO_RECENT_MAX)
    : []
  const counted = Array.isArray(v.counted)
    ? v.counted.filter(isDay).slice(0, COUNTED_MAX)
    : []
  const games = count(v.games)
  return {
    best: count(v.best, COMBO_CAP),
    bestDay: isDay(v.bestDay) ? v.bestDay : null,
    games,
    comboGames: Math.min(games, count(v.comboGames)),
    sum: count(v.sum),
    recent,
    counted,
  }
}

export function parseGame(raw: string | null | undefined): StoredGame | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredGame>
    if (!v || typeof v !== 'object') return null
    return {best: count(v.best, COMBO_CAP), at: count(v.at)}
  } catch (err) {
    console.error('combo: bad game JSON in redis', err)
    return null
  }
}

/**
 * Adds one finished game to a profile. Returns null when `postDay` was already counted
 * (the finish hook is idempotent).
 */
export function addGame(
  p: StoredProfile,
  postDay: number,
  gameBest: number,
): StoredProfile | null {
  if (p.counted.includes(postDay)) return null
  const best = count(gameBest, COMBO_CAP)
  const newBest = best >= COMBO_MIN && best > p.best
  const recent = [
    {day: postDay, best},
    ...p.recent.filter(r => r.day !== postDay),
  ]
    .sort((a, b) => b.day - a.day)
    .slice(0, COMBO_RECENT_MAX)
  return {
    best: newBest ? best : p.best,
    bestDay: newBest ? postDay : p.bestDay,
    games: p.games + 1,
    comboGames: p.comboGames + (best >= COMBO_MIN ? 1 : 0),
    sum: p.sum + best,
    recent,
    counted: [postDay, ...p.counted].slice(0, COUNTED_MAX),
  }
}

/** Public view of a stored profile. */
export function toProfile(p: StoredProfile): ComboProfile {
  return {
    best: p.best,
    bestDay: p.best > 0 ? p.bestDay : null,
    games: p.games,
    comboGames: p.comboGames,
    average: p.games > 0 ? Math.round((p.sum / p.games) * 10) / 10 : 0,
    recent: p.recent,
  }
}

export function toExtras(
  history: readonly string[],
  playing: boolean,
  personalBest: number,
): ComboExtras {
  return {
    current: playing ? currentRun(history) : 0,
    gameBest: longestRun(history),
    personalBest,
    playing,
  }
}

// ------------------------------------------------------------------ redis

async function readProfile(userId: string): Promise<StoredProfile> {
  return parseProfile(await redis.get(CK.profile(userId)))
}

const expiry = (now: number) => new Date(now + userDataTtlSeconds * 1000)

/**
 * Optimistic read-modify-write of a JSON string key: `update` gets the current raw value and
 * returns the next value, or null to leave the key untouched. WATCH/MULTI/EXEC with retries;
 * falls back to compare-then-set when no transaction slot is available.
 */
async function casUpdate(
  key: string,
  update: (raw: string | undefined) => string | null,
  now: number,
): Promise<{written: boolean; raw: string | undefined}> {
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>>
    try {
      tx = await redis.watch(key)
    } catch (err) {
      console.error('combo: watch failed; using compare-then-set', err)
      const before = (await redis.get(key)) ?? undefined
      const next = update(before)
      if (next === null) return {written: false, raw: before}
      if (((await redis.get(key)) ?? undefined) !== before) continue
      await redis.set(key, next, {expiration: expiry(now)})
      return {written: true, raw: next}
    }
    try {
      const before = (await redis.get(key)) ?? undefined
      const next = update(before)
      if (next === null) {
        await tx.unwatch()
        return {written: false, raw: before}
      }
      await tx.multi()
      await tx.set(key, next, {expiration: expiry(now)})
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0)
        return {written: true, raw: next}
    } catch (err) {
      console.error('combo: transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('combo: discard failed', discardErr)
      }
    }
  }
  throw Error(`combo: ${key} kept changing; gave up`)
}

/** Raises the recorded best combo of one game to `best` (never lowers it). */
export async function recordGameBest(
  postDay: number,
  userId: string,
  best: number,
  now: number,
): Promise<void> {
  const value = count(best, COMBO_CAP)
  if (value <= 0) return
  await casUpdate(
    CK.game(postDay, userId),
    raw => {
      const cur = parseGame(raw)
      if (cur && cur.best >= value) return null
      return JSON.stringify({best: value, at: now} satisfies StoredGame)
    },
    now,
  )
}

/** Counts a finished game into the player's profile (once per post) and reports the outcome. */
export async function recordFinish(
  postDay: number,
  userId: string,
  gameBest: number,
  now: number,
): Promise<ComboFinal> {
  let previous: StoredProfile = emptyProfile()
  const res = await casUpdate(
    CK.profile(userId),
    raw => {
      previous = parseProfile(raw)
      const next = addGame(previous, postDay, gameBest)
      return next ? JSON.stringify(next) : null
    },
    now,
  )
  const best = count(gameBest, COMBO_CAP)
  if (!res.written) {
    // Already counted: report against the stored record without claiming a new best again.
    return {
      gameBest: best,
      previousBest: previous.best,
      personalBest: previous.best,
      newBest: false,
    }
  }
  const after = parseProfile(res.raw)
  return {
    gameBest: best,
    previousBest: previous.best,
    personalBest: after.best,
    newBest: after.best > previous.best,
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = CK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/combo/me', 'GET', async req => {
  const userId = requireUser(req, 'see your combo record')
  if (await rateLimited(userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const rsp: ComboMeRsp = {profile: toProfile(await readProfile(userId))}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.guess || c.guess.tiles.length === 0) return undefined
  const personalBest = c.userId ? (await readProfile(c.userId)).best : 0
  return toExtras(c.guess.history, c.guess.status === 'playing', personalBest)
})

onGuessExtras(ID, async c => {
  const history = c.view.history
  const playing = c.view.status === 'playing'
  const now = Date.now()
  const write =
    c.result === 'hit'
      ? recordGameBest(c.postDay, c.userId, longestRun(history), now).catch(
          err => console.error('combo: recording game best failed', err),
        )
      : Promise.resolve()
  const [profile] = await Promise.all([readProfile(c.userId), write])
  return toExtras(history, playing, profile.best)
})

onFinish(ID, async c => {
  const history = c.view.history
  const gameBest = longestRun(history)
  const now = Date.now()
  try {
    await recordGameBest(c.postDay, c.userId, gameBest, now)
  } catch (err) {
    console.error('combo: recording game best at finish failed', err)
  }
  const final = await recordFinish(c.postDay, c.userId, gameBest, now)
  const extras: ComboExtras = {
    ...toExtras(history, false, final.personalBest),
    final,
  }
  return extras
})

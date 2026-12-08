// Feature "personal-bests": per-player records (best score, most answers found, fewest strikes in
// a win, longest streak, perfect boards) with the day each was set. The finish hook updates them
// with a compare-and-set transaction and reports which records the game beat, so the results card
// can say so. A player's first tracked game sets the records without announcing any.
import {redis} from '@devvit/web/server'
import {
  PB_BEATABLE,
  PB_KINDS,
  type PbBeaten,
  type PbKind,
  type PbRecord,
  type PbRecords,
  PERSONAL_BESTS_ID,
  type PersonalBestsFinish,
  type PersonalBestsRsp,
} from '../../shared/features/personal-bests.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FinishCtx,
  onFinish,
  registerRoute,
} from '../hooks.ts'

const ID = PERSONAL_BESTS_ID
const READS_PER_MINUTE = 30
const MAX_TX_ATTEMPTS = 4

export const PBK = {
  /** hash: one JSON PbRecord per kind, plus 'games'. TTL userDataTtlSeconds. */
  user: (userId: string) => `agora:f:${ID}:u:${userId}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

/** Pure: one stored record, or null when missing or malformed. */
export function parseRecord(raw: string | undefined | null): PbRecord | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<PbRecord> | null
    if (!v || typeof v !== 'object' || !isNum(v.value) || v.value < 0) {
      return null
    }
    return {
      value: Math.floor(v.value),
      day: isNum(v.day) && v.day > 0 ? Math.floor(v.day) : null,
      at: isNum(v.at) && v.at > 0 ? v.at : null,
    }
  } catch {
    return null
  }
}

export function parseRecords(h: Record<string, string>): PbRecords {
  const out = {} as PbRecords
  for (const k of PB_KINDS) out[k] = parseRecord(h[k])
  return out
}

/** What one finished game offers for each record kind (null: this game does not compete). */
export type GameFacts = {
  score: number
  found: number
  /** Strikes used when the game was won, else null. */
  winStrikes: number | null
  /** Streak after this finish (0 when it did not count). */
  streak: number
  /** Best streak the core knows of (may predate tracking). */
  bestStreak: number
  perfect: boolean
}

export function factsOf(c: FinishCtx): GameFacts {
  const won = c.view.status === 'won'
  return {
    score: Math.max(0, Math.round(c.score)),
    found: c.view.tiles.filter(t => t.found).length,
    winStrikes: won ? Math.max(0, c.view.strikes) : null,
    streak: c.postDay === c.currentDay ? Math.max(0, c.streak.current) : 0,
    bestStreak: Math.max(0, c.streak.best),
    perfect: won && c.view.strikes === 0,
  }
}

/**
 * Pure: records after one game and the ones it beat. Ties never count. With `firstGame` the
 * records are set but nothing is reported as beaten.
 */
export function applyGame(
  prev: PbRecords,
  f: GameFacts,
  day: number,
  at: number,
  firstGame: boolean,
): {next: PbRecords; beaten: PbBeaten[]} {
  const next: PbRecords = {...prev}
  const beaten: PbBeaten[] = []
  const here = (value: number): PbRecord => ({value, day, at})
  const consider = (kind: PbKind, value: number, better: boolean) => {
    const old = prev[kind]
    if (!old) {
      next[kind] = here(value)
      return
    }
    if (!better) return
    next[kind] = here(value)
    if (!firstGame && PB_BEATABLE.includes(kind)) {
      beaten.push({kind, value, prev: old.value})
    }
  }
  consider('score', f.score, f.score > (prev.score?.value ?? -1))
  consider('found', f.found, f.found > (prev.found?.value ?? -1))
  if (f.winStrikes !== null) {
    consider(
      'fewestStrikes',
      f.winStrikes,
      f.winStrikes < (prev.fewestStrikes?.value ?? Infinity),
    )
  }
  // A streak longer than any tracked one but already known to the core (from before tracking)
  // is recorded without a date and not announced.
  const known = prev.streak?.value ?? 0
  if (!prev.streak && f.bestStreak > f.streak) {
    next.streak = {value: f.bestStreak, day: null, at: null}
  } else if (f.streak > 0) {
    consider('streak', f.streak, f.streak > known)
  }
  if (f.perfect) {
    next.perfect = here((prev.perfect?.value ?? 0) + 1)
  }
  return {next, beaten}
}

// ------------------------------------------------------------------ redis helpers

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

/** Applies one game with WATCH/MULTI so two finishes at once cannot lose a record. */
export async function recordGame(
  userId: string,
  f: GameFacts,
  day: number,
  at: number,
): Promise<PersonalBestsFinish> {
  const key = PBK.user(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const tx = await redis.watch(key)
    try {
      const h = (await redis.hGetAll(key)) ?? {}
      const prev = parseRecords(h)
      const games = Number.parseInt(h.games ?? '0', 10) || 0
      const {next, beaten} = applyGame(prev, f, day, at, games === 0)
      const fields: Record<string, string> = {games: String(games + 1)}
      for (const k of PB_KINDS) {
        const r = next[k]
        if (r && r !== prev[k]) fields[k] = JSON.stringify(r)
      }
      await tx.multi()
      await tx.hSet(key, fields)
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) {
        await touch(key)
        return {beaten, records: next}
      }
    } catch (err) {
      console.error(`${ID}: transaction failed`, err)
      try {
        await tx.discard()
      } catch {
        // Nothing queued that matters.
      }
    }
  }
  throw Error(`${ID}: could not record the game after retries`)
}

// ------------------------------------------------------------------ routes + hooks

registerRoute(
  'api/f/personal-bests/me',
  'GET',
  async (req): Promise<PersonalBestsRsp> => {
    if (!req.userId) return {signedIn: false}
    const rl = `${PBK.rate(req.userId, Math.floor(Date.now() / 60_000))}`
    const n = await redis.incrBy(rl, 1)
    if (n === 1) await redis.expire(rl, 120)
    if (n > READS_PER_MINUTE) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const h = (await redis.hGetAll(PBK.user(req.userId))) ?? {}
    return {
      signedIn: true,
      records: parseRecords(h),
      games: Number.parseInt(h.games ?? '0', 10) || 0,
    }
  },
)

onFinish(ID, async c => recordGame(c.userId, factsOf(c), c.postDay, Date.now()))

// Feature "typo-guard": the client warns before a guess that duplicates an earlier miss of the
// same game (src/client/features/typo-guard.ts). This module keeps the tallies: the client
// reports each warning shown ('warned') and each "Guess anyway" ('overridden'). Reports are
// verified against the player's stored game (the guess must really duplicate a stored miss,
// overrides can never exceed warnings), rate-limited and capped per game, and expire with the
// rest of the player's data. Guess text is only compared, never stored or shown, so it needs no
// moderation pass.
import {redis} from '@devvit/web/server'
import {
  emptyTally,
  isTypoGuardOutcome,
  makeTally,
  TYPO_GUARD_MAX_PER_GAME,
  TypoGuardEndpoint,
  type TypoGuardExtras,
  type TypoGuardOutcome,
  type TypoGuardReportRsp,
  type TypoGuardTally,
} from '../../shared/features/typo-guard.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getGuess} from '../guess.ts'
import {FeatureError, onStateExtras, registerRoute} from '../hooks.ts'
import {closestMiss} from './typo-guard-match.ts'
import {requireUser} from './util.ts'

const ID = 'typo-guard'
/** Reports allowed per user per minute. */
export const TYPO_GUARD_REPORTS_PER_MINUTE = 20
const MAX_TX_ATTEMPTS = 3

export const TGK = {
  /** string: JSON {warned, overridden} for a player on the post of `postDay`. TTL userDataTtlSeconds. */
  game: (postDay: number, userId: string) =>
    `agora:f:typo-guard:post:${postDay}:${userId}`,
  /** hash: fields warned, overridden across all games. TTL userDataTtlSeconds, refreshed on write. */
  total: (userId: string) => `agora:f:typo-guard:user:${userId}`,
  /** string counter with TTL: per-minute report bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:typo-guard:rl:${userId}:${minute}`,
}

// ------------------------------------------------------------------ helpers

/** Parses the stored per-game JSON; junk reads as an empty tally. */
export function parseGameTally(raw: string | null | undefined): TypoGuardTally {
  if (!raw) return emptyTally()
  try {
    const v = JSON.parse(raw) as {warned?: unknown; overridden?: unknown}
    if (!v || typeof v !== 'object') return emptyTally()
    return makeTally(v.warned, v.overridden)
  } catch (err) {
    console.error('typo-guard: bad JSON in redis', err)
    return emptyTally()
  }
}

/**
 * Validates a report body. Returns the trimmed guess and outcome, or throws a 400.
 */
export function parseReport(body: Record<string, unknown>): {
  guess: string
  outcome: TypoGuardOutcome
} {
  const outcome = body.outcome
  if (!isTypoGuardOutcome(outcome)) {
    throw new FeatureError(400, 'empty', 'Unknown report.')
  }
  const raw = body.guess
  const guess = typeof raw === 'string' ? raw.trim() : ''
  if (!guess) throw new FeatureError(400, 'empty', 'Type a guess first.')
  if ([...guess].length > limits.guessMaxLength) {
    throw new FeatureError(
      400,
      'too_long',
      `Keep guesses to ${limits.guessMaxLength} characters or fewer.`,
    )
  }
  return {guess, outcome}
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TGK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > TYPO_GUARD_REPORTS_PER_MINUTE
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`typo-guard: expire ${key} failed`, err)
  }
}

async function readTotal(userId: string): Promise<TypoGuardTally> {
  const h = await redis.hGetAll(TGK.total(userId))
  return makeTally(h?.warned, h?.overridden)
}

async function readExtras(
  postDay: number,
  userId: string,
): Promise<TypoGuardExtras> {
  const [raw, total] = await Promise.all([
    redis.get(TGK.game(postDay, userId)),
    readTotal(userId),
  ])
  return {game: parseGameTally(raw), total}
}

/** The per-game tally after applying `outcome`, or null when it must not be counted. */
export function nextGameTally(
  cur: TypoGuardTally,
  outcome: TypoGuardOutcome,
): TypoGuardTally | null {
  if (outcome === 'warned') {
    if (cur.warned >= TYPO_GUARD_MAX_PER_GAME) return null
    return makeTally(cur.warned + 1, cur.overridden)
  }
  if (cur.overridden >= cur.warned) return null
  return makeTally(cur.warned, cur.overridden + 1)
}

/**
 * Applies `outcome` to the per-game record with an optimistic transaction. Returns the new
 * tally, or null when it was not counted (cap reached / nothing to override).
 * Throws a retryable 500 when the record keeps changing underneath.
 */
async function bumpGame(
  postDay: number,
  userId: string,
  outcome: TypoGuardOutcome,
): Promise<TypoGuardTally | null> {
  const key = TGK.game(postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const tx = await redis.watch(key)
    try {
      const cur = parseGameTally(await redis.get(key))
      const next = nextGameTally(cur, outcome)
      if (!next) {
        await tx.unwatch()
        return null
      }
      await tx.multi()
      await tx.set(
        key,
        JSON.stringify({warned: next.warned, overridden: next.overridden}),
      )
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) {
        await expireSafe(key)
        return next
      }
    } catch (err) {
      console.error('typo-guard: transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('typo-guard: discard failed', discardErr)
      }
    }
  }
  throw new FeatureError(500, 'server', 'Busy. Please try again.')
}

// ------------------------------------------------------------------ routes

registerRoute(TypoGuardEndpoint.Report, 'POST', async req => {
  const userId = requireUser(req, 'play')
  const {guess, outcome} = parseReport(req.body)
  if (await rateLimited(userId, Date.now())) {
    throw new FeatureError(429, 'rate_limited', 'Slow down a little.')
  }
  const g = await getGuess(req.postDay, userId)
  if (!g || g.misses.length === 0) {
    throw new FeatureError(404, 'not_found', 'No earlier misses in this game.')
  }
  if (outcome === 'warned') {
    // Warnings happen before a guess is sent, so the game must still be running and the
    // guess must really duplicate one of the stored misses.
    if (g.status !== 'playing') {
      throw new FeatureError(409, 'game_over', 'This game is over.')
    }
    if (!closestMiss(guess, g.misses)) {
      throw new FeatureError(
        400,
        'blocked',
        'That guess is not like an earlier miss.',
      )
    }
  }
  const next = await bumpGame(req.postDay, userId, outcome)
  if (next) {
    const totalKey = TGK.total(userId)
    await redis.hIncrBy(totalKey, outcome, 1)
    await expireSafe(totalKey)
  }
  const extras = await readExtras(req.postDay, userId)
  const rsp: TypoGuardReportRsp = {...extras, counted: next !== null}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId || !c.guess) return undefined
  try {
    return await readExtras(c.postDay, c.userId)
  } catch (err) {
    console.error('typo-guard: state extras failed', err)
    return undefined
  }
})

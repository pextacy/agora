// Hard mode (#15) + game timer (#16).
// - POST api/f/hard-mode/toggle: opt in/out before the first guess (stored per post + user).
// - onGuessConfig: at the first guess the choice is locked in; hard games get fewer strikes.
// - onScoreAdjust: a locked hard-mode game that really ran with fewer strikes earns +25%.
// - Timer: first guess time (guess config / guess extras) and finish time (onFinish), server clock.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  HARD_MODE_BONUS_PCT,
  HARD_MODE_ID,
  HardModeEndpoint,
  type HardModeExtras,
  type HardModeToggleRsp,
  hardModeBonus,
  hardModeStrikes,
} from '../../shared/features/hard-mode.ts'
import {toInt} from '../../shared/util.ts'
import {getBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getGuess, toGuessView} from '../guess.ts'
import {
  FeatureError,
  onFinish,
  onGuessConfig,
  onGuessExtras,
  onScoreAdjust,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = HARD_MODE_ID

const HK = {
  /**
   * hash per player per post: hard ('1'|'0'), locked ('1' once the first guess fixed the rules),
   * strikes (hard-mode strikes used), normal (strikes a normal game would have had),
   * start / end (epoch ms of first guess / finish).
   */
  game: (postDay: number, userId: string) =>
    `agora:f:${ID}:g:${postDay}:${userId}`,
  /** string counter with TTL: toggle rate limit bucket. */
  rl: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

const TOGGLES_PER_MINUTE = 12

type GameHash = Record<string, string>

function optTime(v: string | undefined): number | null {
  const n = toInt(v)
  return n > 0 ? n : null
}

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

async function readGame(postDay: number, userId: string): Promise<GameHash> {
  return (await redis.hGetAll(HK.game(postDay, userId))) ?? {}
}

/** True when this finished/playing game was locked in hard mode and really ran with the hard strike limit. */
function playedHard(h: GameHash, view: GuessView): boolean {
  if (h.hard !== '1' || h.locked !== '1') return false
  const strikes = toInt(h.strikes)
  return strikes > 0 && view.strikesMax <= strikes
}

function buildExtras(
  h: GameHash,
  view: GuessView,
  signedIn: boolean,
  now: number,
): HardModeExtras {
  const locked = h.locked === '1'
  const hard = signedIn && h.hard === '1'
  const playing = view.status === 'playing'
  const normalStrikes =
    toInt(h.normal) > 0
      ? toInt(h.normal)
      : locked && hard
        ? view.strikesMax + 1
        : view.strikesMax
  const strikes =
    locked && hard && toInt(h.strikes) > 0
      ? toInt(h.strikes)
      : hardModeStrikes(normalStrikes)
  const startedAt = signedIn ? optTime(h.start) : null
  const endedAt = signedIn && !playing ? optTime(h.end) : null
  const elapsedMs =
    startedAt !== null && endedAt !== null
      ? Math.max(0, endedAt - startedAt)
      : null
  const canToggle = signedIn
    ? playing && !locked && view.history.length === 0
    : playing && view.history.length === 0
  return {
    signedIn,
    hard: locked ? playedHard(h, view) : hard,
    locked,
    canToggle,
    strikes,
    normalStrikes,
    bonusPct: HARD_MODE_BONUS_PCT,
    bonus: !playing && playedHard(h, view) ? hardModeBonus(view.score) : null,
    startedAt,
    endedAt,
    elapsedMs,
    serverNow: now,
  }
}

async function isRateLimited(userId: string, now: number): Promise<boolean> {
  const key = HK.rl(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > TOGGLES_PER_MINUTE
}

const notNow = () =>
  new FeatureError(
    409,
    'closed',
    'Hard mode can only be changed before your first guess.',
  )

/**
 * Writes the hard flag before the first committed guess. WATCHes both the hard-mode
 * hash and the stored guess: a first guess committing meanwhile (guess key) or locking
 * the rules (hash) aborts this write. A `locked` flag left without any stored guess is
 * stale (older builds locked on rejected input) and is cleared here.
 */
async function writeHard(
  key: string,
  guessKey: string,
  on: boolean,
): Promise<void> {
  const value = on ? '1' : '0'
  for (let attempt = 0; attempt < 3; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>>
    try {
      tx = await redis.watch(key, guessKey)
    } catch (err) {
      // No transaction slot: check-then-set. The window is one player's own first guess.
      console.error(`${ID}: watch failed; using check-then-set`, err)
      if (await redis.get(guessKey)) throw notNow()
      await redis.hSet(key, {hard: value})
      await redis.hDel(key, ['locked', 'start', 'end'])
      await touch(key)
      return
    }
    try {
      if (await redis.get(guessKey)) {
        await tx.unwatch()
        throw notNow()
      }
      const stale = (await redis.hGet(key, 'locked')) !== undefined
      await tx.multi()
      await tx.hSet(key, {hard: value})
      if (stale) await tx.hDel(key, ['locked', 'start', 'end'])
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) {
        await touch(key)
        return
      }
      // Aborted by a concurrent write: re-check (a committed guess now refuses).
    } catch (err) {
      if (err instanceof FeatureError) throw err
      console.error(`${ID}: toggle transaction failed`, err)
      try {
        await tx.discard()
      } catch {
        // already finished
      }
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'Could not change hard mode. Please try again.',
  )
}

/**
 * Locks the rules once the game really started (a committed hit/miss in the view).
 * `hard` is derived from the stored guess's strike limit, so the hash always matches
 * the rules the game is actually played with. Also stamps the timer start.
 */
async function lockIfStarted(
  postDay: number,
  userId: string,
  view: GuessView,
): Promise<GameHash> {
  const key = HK.game(postDay, userId)
  const h = await readGame(postDay, userId)
  if (h.locked === '1' || view.history.length === 0) return h
  const strikes = toInt(h.strikes)
  const ranHard =
    h.hard === '1' &&
    strikes > 0 &&
    view.strikesMax <= strikes &&
    toInt(h.normal) > strikes
  const now = Date.now()
  if ((await redis.hSetNX(key, 'locked', '1')) === 1) {
    await redis.hSet(key, {hard: ranHard ? '1' : '0'})
  }
  await redis.hSetNX(key, 'start', String(now))
  await touch(key)
  return readGame(postDay, userId)
}

// ------------------------------------------------------------------ toggle (#15)

registerRoute(HardModeEndpoint.Toggle, 'POST', async req => {
  const userId = req.userId
  if (!userId) {
    throw new FeatureError(401, 'login_required', 'Log in to play hard mode.')
  }
  const on = req.body.on
  if (typeof on !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Choose hard mode on or off.')
  }
  const now = Date.now()
  if (await isRateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many changes. Try again in a minute.',
    )
  }
  const board = await getBoard(req.postDay - 1)
  if (!board) {
    throw new FeatureError(409, 'no_board', 'There is no board to play yet.')
  }
  const stored = await getGuess(req.postDay, userId)
  if (stored) throw notNow()

  const key = HK.game(req.postDay, userId)
  await writeHard(key, K.guess(req.postDay, userId), on)
  const rsp: HardModeToggleRsp = buildExtras(
    await readGame(req.postDay, userId),
    toGuessView(board, null),
    true,
    now,
  )
  return rsp
})

// ------------------------------------------------------------------ rules (#15)

onGuessConfig(ID, async ({postDay, userId}, base) => {
  // Runs before the first guess is applied, which may still be rejected ('invalid')
  // or lose a commit race: nothing is locked or timed here (see lockIfStarted).
  const key = HK.game(postDay, userId)
  const h = await readGame(postDay, userId)
  const patch: Record<string, string> = {}
  if (toInt(h.normal) <= 0) patch.normal = String(base.strikesMax)
  let out: {strikesMax?: number} = {}
  if (h.hard === '1') {
    // Reuse the stored limit on retries so the game's rules never drift.
    const strikes =
      toInt(h.strikes) > 0 ? toInt(h.strikes) : hardModeStrikes(base.strikesMax)
    if (toInt(h.strikes) <= 0) patch.strikes = String(strikes)
    out = {strikesMax: strikes}
  }
  if (Object.keys(patch).length > 0) {
    await redis.hSet(key, patch)
    await touch(key)
  }
  return out
})

onScoreAdjust(ID, async c => {
  // Runs before guess extras when the first guess already ends the game: lock here too.
  const h = await lockIfStarted(c.postDay, c.userId, c.view)
  return playedHard(h, c.view) ? hardModeBonus(c.view.score) : 0
})

// ------------------------------------------------------------------ timer (#16)

onGuessExtras(ID, async c => {
  // 'invalid' input is never committed: it neither locks the rules nor starts the clock.
  const h =
    c.result === 'invalid'
      ? await readGame(c.postDay, c.userId)
      : await lockIfStarted(c.postDay, c.userId, c.view)
  return buildExtras(h, c.view, true, Date.now())
})

onFinish(ID, async c => {
  const key = HK.game(c.postDay, c.userId)
  const now = Date.now()
  // A game ended without any guess (e.g. "reveal the board") has no start: no time is shown.
  const h0 = await lockIfStarted(c.postDay, c.userId, c.view)
  if (h0.start !== undefined && c.view.history.length > 0) {
    await redis.hSetNX(key, 'end', String(now))
    await touch(key)
  }
  return buildExtras(await readGame(c.postDay, c.userId), c.view, true, now)
})

onStateExtras(ID, async c => {
  if (!c.guess) return undefined
  const now = Date.now()
  if (!c.userId) return buildExtras({}, c.guess, false, now)
  const h = await readGame(c.postDay, c.userId)
  return buildExtras(h, c.guess, true, now)
})

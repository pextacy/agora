// Feature "daily-wager": before the first guess on today's post a player may wager how many
// answers they will find (POST api/f/daily-wager/place). The wager locks with the first counted
// guess. When the game ends (onFinish, with onStateExtras / onGuessExtras as a self-heal after a
// hook timeout) the wager is settled exactly once: found >= wager pays wager² laurel points into
// the player's lifetime record; falling short costs nothing. Laurel points are this feature's own
// currency and never touch the leaderboard score (no onScoreAdjust).
//
// Settlement writes the per-game record and the lifetime record in one WATCH/MULTI/EXEC, so a
// finish racing a state refresh can never pay twice. Neither record ever takes a value from the
// client: the wager is validated against the board, and the outcome is derived from the stored
// guess the core wrote.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  type DailyWagerExtras,
  emptyTotals,
  laurelPoints,
  WAGER_MIN,
  WAGER_RECENT_MAX,
  type WagerPlaceRsp,
  type WagerRecentEntry,
  type WagerRecordRsp,
  type WagerStatus,
  type WagerTotals,
  wagerMax,
} from '../../shared/features/daily-wager.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {type StoredGuess, settleGuess} from '../guess.ts'
import {
  FeatureError,
  onFinish,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'daily-wager'
/** Place/withdraw requests allowed per user per minute. */
const ACTIONS_PER_MINUTE = 20
/** Record reads allowed per user per minute. */
const READS_PER_MINUTE = 30
const MAX_TX_ATTEMPTS = 3

export const WK = {
  /** string: JSON StoredWager for a player on the post of `postDay`. TTL userDataTtlSeconds. */
  record: (postDay: number, userId: string) =>
    `agora:f:daily-wager:post:${postDay}:${userId}`,
  /** string: JSON StoredLedger (lifetime record). TTL userDataTtlSeconds from the last write. */
  ledger: (userId: string) => `agora:f:daily-wager:user:${userId}`,
  /** string counter with TTL: per-minute action bucket. */
  rate: (kind: 'place' | 'read', userId: string, minute: number) =>
    `agora:f:daily-wager:rl:${kind}:${userId}:${minute}`,
}

export type StoredWager = {
  wager: number
  status: 'placed' | 'won' | 'lost'
  /** Answers found at settlement (0 while placed). */
  found: number
  /** Laurel points paid (0 unless won). */
  earned: number
  /** When the wager was (last) placed. */
  at: number
  /** When it was settled; null while placed. */
  settledAt: number | null
}

export type StoredLedger = {totals: WagerTotals; recent: WagerRecentEntry[]}

// ------------------------------------------------------------------ pure helpers

const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0

/** Tolerant parse of the per-game record; anything malformed reads as "no wager". */
export function parseWager(raw: string | undefined | null): StoredWager | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredWager> | null
    if (!v || typeof v !== 'object') return null
    if (laurelPoints(v.wager as number) === 0) return null
    const status =
      v.status === 'won' || v.status === 'lost' ? v.status : 'placed'
    const wager = v.wager as number
    return {
      wager,
      status,
      found: status !== 'placed' && isCount(v.found) ? v.found : 0,
      earned: status === 'won' ? laurelPoints(wager) : 0,
      at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
      settledAt:
        status !== 'placed' &&
        typeof v.settledAt === 'number' &&
        Number.isFinite(v.settledAt)
          ? v.settledAt
          : null,
    }
  } catch (err) {
    console.error('daily-wager: bad wager JSON in redis', err)
    return null
  }
}

/** Tolerant parse of the lifetime record. */
export function parseLedger(raw: string | undefined | null): StoredLedger {
  const empty = {totals: emptyTotals(), recent: []}
  if (!raw) return empty
  try {
    const v = JSON.parse(raw) as Partial<StoredLedger> | null
    if (!v || typeof v !== 'object') return empty
    const t = (v.totals ?? {}) as Partial<WagerTotals>
    const totals: WagerTotals = {
      points: isCount(t.points) ? t.points : 0,
      wagers: isCount(t.wagers) ? t.wagers : 0,
      won: isCount(t.won) ? t.won : 0,
      lost: isCount(t.lost) ? t.lost : 0,
      bestWin: isCount(t.bestWin) ? t.bestWin : 0,
      streak: isCount(t.streak) ? t.streak : 0,
    }
    const recent = Array.isArray(v.recent)
      ? v.recent
          .filter(
            (e): e is WagerRecentEntry =>
              !!e &&
              typeof e === 'object' &&
              isCount(e.day) &&
              laurelPoints(e.wager) > 0 &&
              isCount(e.found) &&
              typeof e.won === 'boolean' &&
              isCount(e.points),
          )
          .slice(0, WAGER_RECENT_MAX)
      : []
    return {totals, recent}
  } catch (err) {
    console.error('daily-wager: bad ledger JSON in redis', err)
    return empty
  }
}

/** Number of tiles the player found in a view. */
export function foundCount(view: Pick<GuessView, 'tiles'>): number {
  return view.tiles.filter(t => t.found).length
}

/** Visible (not mod-removed) tiles on a board. */
export function visibleCount(board: StoredBoard): number {
  const removed = new Set(board.removed)
  return board.tiles.filter(t => !removed.has(t.key)).length
}

/** True while the stored guess has no counted guess yet (the wager window). */
export function untouched(
  g: Pick<StoredGuess, 'found' | 'misses' | 'history' | 'status'> | null,
): boolean {
  return (
    !g ||
    (g.status === 'playing' &&
      g.history.length === 0 &&
      g.found.length === 0 &&
      g.misses.length === 0)
  )
}

/** The parts of a stored guess `untouched` needs, rebuilt from a player-facing view. */
export function fromView(
  view: Pick<GuessView, 'tiles' | 'misses' | 'history' | 'status'>,
): Pick<StoredGuess, 'found' | 'misses' | 'history' | 'status'> {
  return {
    found: view.tiles.filter(t => t.found).map(t => String(t.rank)),
    misses: view.misses,
    history: view.history,
    status: view.status,
  }
}

/**
 * Pure: settles a placed wager against the final found count. Returns null when there is
 * nothing to settle (no wager, or already settled).
 */
export function settle(
  rec: StoredWager | null,
  found: number,
  now: number,
): StoredWager | null {
  if (rec?.status !== 'placed') return null
  const won = found >= rec.wager
  return {
    ...rec,
    status: won ? 'won' : 'lost',
    found: Math.max(0, Math.floor(found)),
    earned: won ? laurelPoints(rec.wager) : 0,
    settledAt: now,
  }
}

/** Pure: the lifetime record after a settled wager on `day`. */
export function applyToLedger(
  ledger: StoredLedger,
  settled: StoredWager,
  day: number,
): StoredLedger {
  const won = settled.status === 'won'
  const t = ledger.totals
  const totals: WagerTotals = {
    points: t.points + (won ? settled.earned : 0),
    wagers: t.wagers + 1,
    won: t.won + (won ? 1 : 0),
    lost: t.lost + (won ? 0 : 1),
    bestWin: won ? Math.max(t.bestWin, settled.wager) : t.bestWin,
    streak: won ? t.streak + 1 : 0,
  }
  const entry: WagerRecentEntry = {
    day,
    wager: settled.wager,
    found: settled.found,
    won,
    points: settled.earned,
  }
  const recent = [entry, ...ledger.recent.filter(e => e.day !== day)].slice(
    0,
    WAGER_RECENT_MAX,
  )
  return {totals, recent}
}

/** Pure: the player-facing extras. */
export function toExtras(args: {
  rec: StoredWager | null
  board: StoredBoard
  view: Pick<GuessView, 'status' | 'tiles'> | null
  g: Pick<StoredGuess, 'found' | 'misses' | 'history' | 'status'> | null
  eligible: boolean
  totals: WagerTotals | null
}): DailyWagerExtras {
  const {rec, board, view, g, eligible, totals} = args
  const loggedIn = totals !== null
  const max = wagerMax(visibleCount(board))
  const playing = (view?.status ?? 'playing') === 'playing'
  const inWindow = loggedIn && eligible && playing && max > 0 && untouched(g)
  let status: WagerStatus
  if (rec && rec.status !== 'placed') status = rec.status
  else if (rec) status = 'placed'
  else status = inWindow ? 'open' : 'none'
  const found =
    rec && rec.status !== 'placed' ? rec.found : view ? foundCount(view) : 0
  return {
    loggedIn,
    status,
    wager: rec?.wager ?? null,
    min: WAGER_MIN,
    max,
    canChange: inWindow && (!rec || rec.status === 'placed'),
    eligible,
    playing,
    found,
    potential: rec ? laurelPoints(rec.wager) : 0,
    earned: rec?.status === 'won' ? rec.earned : 0,
    totals,
  }
}

// ------------------------------------------------------------------ redis helpers

function parseGuess(raw: string | undefined | null): StoredGuess | null {
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as StoredGuess
    return g &&
      typeof g === 'object' &&
      Array.isArray(g.found) &&
      Array.isArray(g.history) &&
      Array.isArray(g.misses)
      ? g
      : null
  } catch (err) {
    console.error('daily-wager: bad guess JSON in redis', err)
    return null
  }
}

async function expireSafe(...keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await redis.expire(key, userDataTtlSeconds)
    } catch (err) {
      console.error(`daily-wager: expire ${key} failed`, err)
    }
  }
}

type Write = {key: string; before: string | undefined | null; next: string}

/**
 * Compare-and-set of one or more keys in a single WATCH/MULTI/EXEC. With `guard`, the write also
 * aborts when that key (the stored guess) no longer holds the value the decision was based on.
 * Falls back to compare-then-set when no transaction slot is available.
 */
async function commit(
  writes: Write[],
  guard?: {key: string; value: string | undefined | null},
): Promise<boolean> {
  const same = (a: string | undefined | null, b: string | undefined | null) =>
    (a ?? undefined) === (b ?? undefined)
  const unchanged = async () => {
    for (const w of writes) {
      if (!same(await redis.get(w.key), w.before)) return false
    }
    return !guard || same(await redis.get(guard.key), guard.value)
  }
  const keys = writes.map(w => w.key)
  if (guard) keys.push(guard.key)
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(...keys)
  } catch (err) {
    console.error('daily-wager: watch failed; using compare-then-set', err)
    if (!(await unchanged())) return false
    for (const w of writes) await redis.set(w.key, w.next)
    await expireSafe(...writes.map(w => w.key))
    return true
  }
  try {
    if (!(await unchanged())) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    for (const w of writes) await tx.set(w.key, w.next)
    const out: unknown[] | null = await tx.exec()
    const ok = Array.isArray(out) && out.length > 0
    if (ok) await expireSafe(...writes.map(w => w.key))
    return ok
  } catch (err) {
    console.error('daily-wager: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('daily-wager: discard failed', discardErr)
    }
    return false
  }
}

async function readLedger(userId: string): Promise<StoredLedger> {
  return parseLedger(await redis.get(WK.ledger(userId)))
}

/**
 * Reads the per-game record and, if the game is over and the wager is still open, settles it
 * together with the lifetime record. Returns the up-to-date record and ledger. Idempotent: only
 * the call whose transaction lands pays out; everyone else re-reads the settled record.
 */
async function loadSettled(
  postDay: number,
  userId: string,
  view: Pick<GuessView, 'status' | 'tiles'> | null,
  now: number,
): Promise<{rec: StoredWager | null; ledger: StoredLedger}> {
  const key = WK.record(postDay, userId)
  const lkey = WK.ledger(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const [before, lbefore] = await Promise.all([
      redis.get(key),
      redis.get(lkey),
    ])
    const rec = parseWager(before)
    const ledger = parseLedger(lbefore)
    if (rec?.status !== 'placed' || !view || view.status === 'playing') {
      return {rec, ledger}
    }
    const done = settle(rec, foundCount(view), now)
    if (!done) return {rec, ledger}
    const nextLedger = applyToLedger(ledger, done, postDay)
    const ok = await commit([
      {key, before, next: JSON.stringify(done)},
      {key: lkey, before: lbefore, next: JSON.stringify(nextLedger)},
    ])
    if (ok) return {rec: done, ledger: nextLedger}
  }
  // Still contended: report what is stored; a later call settles it.
  return {
    rec: parseWager(await redis.get(key)),
    ledger: await readLedger(userId),
  }
}

async function rateLimited(
  kind: 'place' | 'read',
  userId: string,
  now: number,
): Promise<boolean> {
  const key = WK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > (kind === 'place' ? ACTIONS_PER_MINUTE : READS_PER_MINUTE)
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

/** Validates the POST body: a whole number in range, or null to withdraw. */
export function parseWagerInput(v: unknown, max: number): number | null {
  if (v === null) return null
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw new FeatureError(400, 'empty', 'Pick a whole number of answers.')
  }
  if (v < WAGER_MIN || v > max) {
    throw new FeatureError(
      400,
      'empty',
      `Wager between ${WAGER_MIN} and ${max} answers.`,
    )
  }
  return v
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/daily-wager/place', 'POST', async req => {
  const userId = requireUser(req, 'place a wager')
  if (!('wager' in req.body)) {
    throw new FeatureError(400, 'empty', 'Pick how many answers you will find.')
  }
  const now = Date.now()
  const board = await getBoard(req.postDay - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board to play yet.')
  }
  if (req.postDay !== req.currentDay) {
    throw new FeatureError(
      409,
      'closed',
      "Wagers are only taken on today's board.",
    )
  }
  const max = wagerMax(visibleCount(board))
  if (max === 0) {
    throw new FeatureError(409, 'closed', 'This board has no answers to find.')
  }
  const wager = parseWagerInput(req.body.wager, max)
  if (await rateLimited('place', userId, now)) throw tooMany()

  const guessKey = K.guess(req.postDay, userId)
  const key = WK.record(req.postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    // The commit WATCHes the stored guess as well: a first guess landing in another tab between
    // this read and the write aborts and retries, so a wager is never placed after a guess.
    const guessRaw = await redis.get(guessKey)
    const stored = parseGuess(guessRaw)
    const g = stored ? settleGuess(board, stored, now).g : null
    const before = await redis.get(key)
    const rec = parseWager(before)
    if (rec && rec.status !== 'placed') {
      throw new FeatureError(409, 'game_over', 'This wager is already settled.')
    }
    if (g && g.status !== 'playing') {
      throw new FeatureError(
        409,
        'game_over',
        'This game is over. Come back tomorrow for a new board.',
      )
    }
    if (!untouched(g)) {
      throw new FeatureError(
        409,
        'closed',
        'Wagers lock with your first guess.',
      )
    }
    const ledger = await readLedger(userId)
    const view = {status: 'playing' as const, tiles: []}
    if ((rec?.wager ?? null) === wager) {
      const rsp: WagerPlaceRsp = {
        extras: toExtras({
          rec,
          board,
          view,
          g,
          eligible: true,
          totals: ledger.totals,
        }),
      }
      return rsp
    }
    const next: StoredWager | null =
      wager === null
        ? null
        : {
            wager,
            status: 'placed',
            found: 0,
            earned: 0,
            at: now,
            settledAt: null,
          }
    // A withdrawal stores JSON null (reads as "no wager") so it goes through the same
    // compare-and-set as a placement and can never clobber a newer wager from another tab.
    const guard = {key: guessKey, value: guessRaw}
    const ok = await commit(
      [{key, before, next: next ? JSON.stringify(next) : 'null'}],
      guard,
    )
    if (!ok) continue
    const rsp: WagerPlaceRsp = {
      extras: toExtras({
        rec: next,
        board,
        view,
        g,
        eligible: true,
        totals: ledger.totals,
      }),
    }
    return rsp
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another action. Please try again.',
  )
})

registerRoute('api/f/daily-wager/record', 'GET', async req => {
  const userId = requireUser(req, 'place a wager')
  if (await rateLimited('read', userId, Date.now())) throw tooMany()
  const ledger = await readLedger(userId)
  const rsp: WagerRecordRsp = {totals: ledger.totals, recent: ledger.recent}
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  try {
    const {rec, ledger} = await loadSettled(
      c.postDay,
      c.userId,
      c.view,
      Date.now(),
    )
    return toExtras({
      rec,
      board: c.board,
      view: c.view,
      g: null,
      eligible: c.postDay === c.currentDay,
      totals: ledger.totals,
    })
  } catch (err) {
    console.error('daily-wager: finish failed', err)
    return undefined
  }
})

onGuessExtras(ID, async c => {
  try {
    const now = Date.now()
    const {rec, ledger} = await loadSettled(c.postDay, c.userId, c.view, now)
    return toExtras({
      rec,
      board: c.board,
      view: c.view,
      g: fromView(c.view),
      eligible: c.postDay === c.currentDay,
      totals: ledger.totals,
    })
  } catch (err) {
    console.error('daily-wager: guess extras failed', err)
    return undefined
  }
})

onStateExtras(ID, async c => {
  if (!c.board) return undefined
  try {
    const eligible = c.postDay === c.currentDay
    if (!c.userId) {
      return toExtras({
        rec: null,
        board: c.board,
        view: c.guess,
        g: null,
        eligible,
        totals: null,
      })
    }
    const {rec, ledger} = await loadSettled(
      c.postDay,
      c.userId,
      c.guess,
      Date.now(),
    )
    return toExtras({
      rec,
      board: c.board,
      view: c.guess,
      g: c.guess ? fromView(c.guess) : null,
      eligible,
      totals: ledger.totals,
    })
  } catch (err) {
    console.error('daily-wager: state extras failed', err)
    return undefined
  }
})

// Feature "hints": up to HINTS_MAX hints per game (first letter + letter count of the
// highest-ranked hidden tile, HINT_COST points each via onScoreAdjust) and "Reveal the board"
// (give up), which marks the stored guess lost and records it through the single finish path.
import {redis} from '@devvit/web/server'
import type {StoredTile} from '../../cluster/types.ts'
import type {GuessView} from '../../shared/api.ts'
import {
  type GiveUpRsp,
  HINT_COST,
  HINTS_MAX,
  type HintsExtras,
  type HintUseRsp,
  type HintView,
} from '../../shared/features/hints.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {finishGame} from '../finish.ts'
import {
  type StoredGuess,
  settleGuess,
  toGuessView,
  visibleTiles,
} from '../guess.ts'
import {
  FeatureError,
  onGuessExtras,
  onScoreAdjust,
  onStateExtras,
  registerRoute,
  runGuessConfig,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'hints'
/** Hint + give-up requests allowed per user per minute. */
const ACTIONS_PER_MINUTE = 12
const MAX_TX_ATTEMPTS = 3
/** Placeholder miss appended for each strike burned by giving up. */
const GIVE_UP_MISS = '—'

const HK = {
  /** string: JSON StoredHints for a player on the post of `postDay`. TTL userDataTtlSeconds. */
  record: (postDay: number, userId: string) =>
    `agora:f:hints:post:${postDay}:${userId}`,
  /** string counter with TTL: per-minute action bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:hints:rl:${userId}:${minute}`,
}

type StoredHint = {
  key: string
  first: string
  letters: number
  words: number[]
  at: number
}
type StoredHints = {hints: StoredHint[]; gaveUp: boolean}

// ------------------------------------------------------------------ helpers

function parseHints(raw: string | undefined | null): StoredHints {
  if (!raw) return {hints: [], gaveUp: false}
  try {
    const v = JSON.parse(raw) as Partial<StoredHints>
    const hints = Array.isArray(v.hints)
      ? v.hints.filter(
          (x): x is StoredHint =>
            !!x &&
            typeof x.key === 'string' &&
            typeof x.first === 'string' &&
            typeof x.letters === 'number' &&
            Array.isArray(x.words),
        )
      : []
    return {hints: hints.slice(0, HINTS_MAX), gaveUp: v.gaveUp === true}
  } catch (err) {
    console.error('hints: bad JSON in redis', err)
    return {hints: [], gaveUp: false}
  }
}

async function readHints(
  postDay: number,
  userId: string,
): Promise<StoredHints> {
  return parseHints(await redis.get(HK.record(postDay, userId)))
}

function parseGuess(raw: string | undefined | null): StoredGuess | null {
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as StoredGuess
    return g && typeof g === 'object' && Array.isArray(g.misses) ? g : null
  } catch (err) {
    console.error('hints: bad guess JSON in redis', err)
    return null
  }
}

function emptyGuess(): StoredGuess {
  return {
    found: [],
    misses: [],
    missKeys: [],
    history: [],
    status: 'playing',
    finishedAt: null,
  }
}

const LETTER = /[\p{L}\p{N}]/u

/** First letter/digit, total letters and per-word letter counts of a label. */
export function describeLabel(label: string): {
  first: string
  letters: number
  words: number[]
} {
  const chars = Array.from(label)
  const first = chars.find(c => LETTER.test(c)) ?? '?'
  const words = label
    .split(/\s+/)
    .map(w => Array.from(w).filter(c => LETTER.test(c)).length)
    .filter(n => n > 0)
  return {
    first: first.toLocaleUpperCase('en-US'),
    letters: words.reduce((a, b) => a + b, 0),
    words,
  }
}

/** Highest-ranked tile that is neither found nor already hinted. */
function nextHintTile(
  board: StoredBoard,
  found: ReadonlySet<string>,
  hints: StoredHints,
): StoredTile | null {
  const hinted = new Set(hints.hints.map(x => x.key))
  return (
    visibleTiles(board).find(t => !found.has(t.key) && !hinted.has(t.key)) ??
    null
  )
}

/** Keys of the tiles the view marks as found (view.tiles are the visible tiles, in order). */
function foundFromView(board: StoredBoard, view: GuessView): Set<string> {
  const tiles = visibleTiles(board)
  const out = new Set<string>()
  view.tiles.forEach((t, i) => {
    const key = tiles[i]?.key
    if (t.found && key) out.add(key)
  })
  return out
}

function toExtras(
  board: StoredBoard,
  view: GuessView,
  rec: StoredHints,
): HintsExtras {
  const tiles = visibleTiles(board)
  const found = foundFromView(board, view)
  const over = view.status !== 'playing'
  const hints: HintView[] = rec.hints.map(x => {
    const idx = tiles.findIndex(t => t.key === x.key)
    return {
      rank: idx >= 0 ? idx + 1 : null,
      first: x.first,
      letters: x.letters,
      words: x.words,
      found: found.has(x.key) || (over && idx >= 0),
    }
  })
  const used = rec.hints.length
  const canHint =
    !over && used < HINTS_MAX && nextHintTile(board, found, rec) !== null
  return {
    used,
    max: HINTS_MAX,
    cost: HINT_COST,
    penalty: used * HINT_COST,
    hints,
    gaveUp: rec.gaveUp,
    canHint,
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = HK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > ACTIONS_PER_MINUTE
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`hints: expire ${key} failed`, err)
  }
}

/**
 * Writes `next` only if `key` still holds `before` (WATCH/MULTI/EXEC, like guess.ts).
 * Falls back to compare-then-set when no transaction slot is available.
 */
/**
 * Compare-and-set of `key`. With `guard`, the write also aborts when that other key
 * (e.g. the stored guess) no longer holds the value the caller based its decision on.
 */
async function commit(
  key: string,
  before: string | undefined | null,
  next: string,
  guard?: {key: string; value: string | undefined | null},
): Promise<boolean> {
  const prev = before ?? undefined
  const guardOk = async () =>
    !guard ||
    ((await redis.get(guard.key)) ?? undefined) === (guard.value ?? undefined)
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = guard ? await redis.watch(key, guard.key) : await redis.watch(key)
  } catch (err) {
    console.error('hints: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    if (!(await guardOk())) return false
    await redis.set(key, next)
    await expireSafe(key)
    return true
  }
  try {
    const current = (await redis.get(key)) ?? undefined
    if (current !== prev || !(await guardOk())) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next)
    const out: unknown[] | null = await tx.exec()
    const ok = Array.isArray(out) && out.length > 0
    if (ok) await expireSafe(key)
    return ok
  } catch (err) {
    console.error('hints: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('hints: discard failed', discardErr)
    }
    return false
  }
}

async function requireBoard(postDay: number): Promise<StoredBoard> {
  const board = await getBoard(postDay - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board to play yet.')
  }
  return board
}

const gameOver = () =>
  new FeatureError(
    409,
    'game_over',
    'This game is over. Come back tomorrow for a new board.',
  )
const busy = () =>
  new FeatureError(
    429,
    'rate_limited',
    'That collided with another action. Please try again.',
  )

// ------------------------------------------------------------------ routes

registerRoute('api/f/hints/use', 'POST', async req => {
  const userId = requireUser(req, 'play')
  const now = Date.now()
  const board = await requireBoard(req.postDay)
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const guessKey = K.guess(req.postDay, userId)
  const key = HK.record(req.postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    // Re-read the guess every attempt; the commit below WATCHes it, so a guess that
    // finishes the game in another tab meanwhile aborts the hint (the finish path's
    // score adjustment and this hint can never disagree).
    const guessRaw = await redis.get(guessKey)
    const stored = parseGuess(guessRaw) ?? emptyGuess()
    const g = settleGuess(board, stored, now).g
    if (g.status !== 'playing') throw gameOver()
    const before = await redis.get(key)
    const rec = parseHints(before)
    if (rec.hints.length >= HINTS_MAX) {
      throw new FeatureError(
        409,
        'game_over',
        `You've used all ${HINTS_MAX} hints for this game.`,
      )
    }
    const tile = nextHintTile(board, new Set(g.found), rec)
    if (!tile) {
      throw new FeatureError(
        409,
        'game_over',
        'Every hidden answer already has a hint.',
      )
    }
    const hint: StoredHint = {
      key: tile.key,
      ...describeLabel(tile.label),
      at: now,
    }
    const next: StoredHints = {...rec, hints: [...rec.hints, hint]}
    const guard = {key: guessKey, value: guessRaw}
    if (!(await commit(key, before, JSON.stringify(next), guard))) continue
    const view = toGuessView(board, g)
    const extras = toExtras(board, view, next)
    const shown = extras.hints[extras.hints.length - 1]
    if (!shown) throw new FeatureError(500, 'server', 'Hint was not saved.')
    const rsp: HintUseRsp = {hint: shown, extras}
    return rsp
  }
  throw busy()
})

registerRoute('api/f/hints/give-up', 'POST', async req => {
  const userId = requireUser(req, 'play')
  if (req.body.confirm !== true) {
    throw new FeatureError(400, 'empty', 'Confirm to reveal the board.')
  }
  const now = Date.now()
  const board = await requireBoard(req.postDay)
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const key = K.guess(req.postDay, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const stored = parseGuess(before) ?? emptyGuess()
    if (stored.status !== 'playing') throw gameOver()
    const settled = settleGuess(board, stored, now)
    // A mod removed the last tile this player needed: the state route settles that win.
    if (settled.finishedNow || settled.g.status !== 'playing') throw gameOver()
    const g = settled.g
    const strikesMax =
      g.strikesMax ??
      (
        await runGuessConfig(
          {postDay: req.postDay, userId},
          {strikesMax: limits.strikes},
        )
      ).strikesMax
    const misses = [...g.misses]
    const missKeys = [...g.missKeys]
    while (misses.length < strikesMax) {
      misses.push(GIVE_UP_MISS)
      missKeys.push(`__giveup${misses.length}`)
    }
    // History is left alone: it records real guesses (share grid, stats accuracy).
    const next: StoredGuess = {
      ...g,
      strikesMax,
      misses,
      missKeys,
      status: 'lost',
      finishedAt: now,
    }
    if (!(await commit(key, before, JSON.stringify(next)))) continue

    // Mark the give-up before finishing so finish hooks / later states can see it.
    const hk = HK.record(req.postDay, userId)
    try {
      const rec = await readHints(req.postDay, userId)
      await redis.set(hk, JSON.stringify({...rec, gaveUp: true}))
      await expireSafe(hk)
    } catch (err) {
      console.error('hints: recording give-up failed', err)
    }

    const view = toGuessView(board, next)
    const finished = await finishGame(
      board,
      view,
      req.postDay,
      userId,
      req.currentDay,
    )
    const rsp: GiveUpRsp = {
      state: view,
      streak: finished.streak,
      finalScore: finished.score,
      extras: finished.extras,
    }
    return rsp
  }
  throw busy()
})

// ------------------------------------------------------------------ hooks

onScoreAdjust(ID, async c => {
  const rec = await readHints(c.postDay, c.userId)
  return -rec.hints.length * HINT_COST
})

onStateExtras(ID, async c => {
  if (!c.board || !c.guess) return undefined
  const rec = c.userId
    ? await readHints(c.postDay, c.userId)
    : {hints: [], gaveUp: false}
  return toExtras(c.board, c.guess, rec)
})

onGuessExtras(ID, async c => {
  const rec = await readHints(c.postDay, c.userId)
  return toExtras(c.board, c.view, rec)
})

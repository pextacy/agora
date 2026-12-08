// Feature "ghost-replay": records the timing of each counted guess (own guess hook), and when a
// game finishes snapshots the player's ordered run (hit tile key or miss + relative timing)
// from the stored guess. After finishing, a player can replay the day's top scorer's run
// (leaderboard order, earliest finisher on ties) on a ghost board.
// No user-written text is stored: misses are recorded as outcomes only, never as typed.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  GHOST_MAX_STEPS,
  type GhostReplayExtras,
  type GhostReplayRsp,
  type GhostRun,
  type GhostStep,
} from '../../shared/features/ghost-replay.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {type StoredGuess, settleGuess, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  onFinish,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'ghost-replay'
/** Replay requests allowed per user per minute. */
export const REPLAYS_PER_MINUTE = 30
/** Leaderboard entries checked for a recorded run (a top player may predate this feature). */
export const TOP_CANDIDATES = 5

export const GK = {
  /** hash: step number (1-based) -> epoch ms of that counted guess. TTL userDataTtlSeconds. */
  times: (postDay: number, userId: string) =>
    `agora:f:ghost-replay:times:${postDay}:${userId}`,
  /** hash: userId -> JSON StoredRun, written once per finished game. TTL userDataTtlSeconds. */
  runs: (postDay: number) => `agora:f:ghost-replay:runs:${postDay}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:ghost-replay:rl:${userId}:${minute}`,
}

/** One step as stored: tile key for a hit ('' if unknown), null for a miss; t = ms offset. */
export type StoredStep = {k: string | null; t: number | null}
export type StoredRun = {
  v: 1
  username: string | null
  score: number
  status: 'won' | 'lost'
  strikesMax: number
  finishedAt: number
  steps: StoredStep[]
}

// ------------------------------------------------------------------ pure helpers

const finiteOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

/**
 * Pure: the ordered run of a stored guess. Hits consume `found` (tile keys in the order found),
 * misses become null; `times` maps 1-based step numbers to epoch ms (from the guess hook).
 * Offsets are relative to the earliest recorded step and never decrease.
 */
export function buildSteps(
  g: Pick<StoredGuess, 'found' | 'history'>,
  times: Record<string, string>,
): StoredStep[] {
  const history = Array.isArray(g.history) ? g.history : []
  const found = Array.isArray(g.found) ? g.found : []
  const abs: (number | null)[] = history.map((_, i) => {
    const n = Number(times[String(i + 1)])
    return Number.isFinite(n) && n > 0 ? n : null
  })
  const known = abs.filter((n): n is number => n !== null)
  const base = known.length > 0 ? Math.min(...known) : 0
  let hit = 0
  let last = 0
  const out: StoredStep[] = []
  for (const [i, outcome] of history.entries()) {
    if (out.length >= GHOST_MAX_STEPS) break
    let k: string | null = null
    if (outcome === 'hit') {
      const key = found[hit++]
      k = typeof key === 'string' ? key : ''
    }
    const a = abs[i]
    let t: number | null = null
    if (a !== null && a !== undefined) {
      t = Math.max(last, a - base)
      last = t
    }
    out.push({k, t})
  }
  return out
}

/** Pure: parses a stored run; null for anything malformed. */
export function parseRun(raw: string | undefined | null): StoredRun | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredRun> | null
    if (!v || typeof v !== 'object' || !Array.isArray(v.steps)) return null
    const score = finiteOrNull(v.score)
    if (score === null || (v.status !== 'won' && v.status !== 'lost')) {
      return null
    }
    const steps: StoredStep[] = []
    for (const s of v.steps.slice(0, GHOST_MAX_STEPS)) {
      if (!s || typeof s !== 'object') return null
      const k = (s as StoredStep).k
      if (k !== null && typeof k !== 'string') return null
      steps.push({k, t: finiteOrNull((s as StoredStep).t)})
    }
    const strikes = finiteOrNull(v.strikesMax)
    return {
      v: 1,
      username:
        typeof v.username === 'string' && v.username ? v.username : null,
      score,
      status: v.status,
      strikesMax:
        strikes !== null && strikes >= 1
          ? Math.min(10, Math.round(strikes))
          : limits.strikes,
      finishedAt: finiteOrNull(v.finishedAt) ?? 0,
      steps,
    }
  } catch (err) {
    console.error('ghost-replay: bad run JSON in redis', err)
    return null
  }
}

/**
 * Pure: a stored run as the viewer sees it. Ranks are resolved against the board's current
 * visible tiles; a tile a mod removed since shows as a hit without rank or label.
 */
export function toRunView(
  board: StoredBoard,
  run: StoredRun,
  isYou: boolean,
): GhostRun {
  const tiles = visibleTiles(board)
  const byKey = new Map(tiles.map((t, i) => [t.key, {t, rank: i + 1}]))
  const steps: GhostStep[] = run.steps.map((s, i) => {
    const hit = s.k === null ? null : (byKey.get(s.k) ?? null)
    return {
      n: i + 1,
      outcome: s.k === null ? 'miss' : 'hit',
      rank: hit?.rank ?? null,
      label: hit?.t.label ?? null,
      share: hit?.t.share ?? null,
      t: s.t,
    }
  })
  const timed = steps.filter(s => s.t !== null)
  const lastT = timed[timed.length - 1]?.t ?? null
  return {
    username: run.username,
    isYou,
    score: run.score,
    status: run.status,
    strikesMax: run.strikesMax,
    durationMs: timed.length >= 2 ? lastT : null,
    steps,
  }
}

/**
 * Pure: the run to replay among leaderboard candidates (highest score first). The best score
 * wins; among equal scores the earliest finisher. Candidates without a recorded run are skipped.
 */
export function pickTop(
  candidates: readonly {userId: string; score: number; run: StoredRun | null}[],
): {userId: string; score: number; run: StoredRun} | null {
  let best: {userId: string; score: number; run: StoredRun} | null = null
  for (const c of candidates) {
    if (!c.run) continue
    if (
      !best ||
      c.score > best.score ||
      (c.score === best.score && c.run.finishedAt < best.run.finishedAt)
    ) {
      best = {userId: c.userId, score: c.score, run: c.run}
    }
  }
  return best
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`ghost-replay: expire ${key} failed`, err)
  }
}

function parseGuess(raw: string | undefined | null): StoredGuess | null {
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as StoredGuess
    return g && typeof g === 'object' && Array.isArray(g.history) ? g : null
  } catch (err) {
    console.error('ghost-replay: bad guess JSON in redis', err)
    return null
  }
}

/** Records when counted guess number `n` happened (first write wins). */
async function recordTime(
  postDay: number,
  userId: string,
  n: number,
  at: number,
): Promise<void> {
  if (!Number.isInteger(n) || n < 1 || n > GHOST_MAX_STEPS) return
  const key = GK.times(postDay, userId)
  const added = await redis.hSetNX(key, String(n), String(at))
  if (added) await expireSafe(key)
}

/** Top run of a post among the first TOP_CANDIDATES leaderboard entries. */
async function readTop(
  postDay: number,
): Promise<{userId: string; score: number; run: StoredRun} | null> {
  const top = await redis.zRange(
    K.leaderboard(postDay),
    0,
    TOP_CANDIDATES - 1,
    {
      by: 'rank',
      reverse: true,
    },
  )
  if (top.length === 0) return null
  const runsKey = GK.runs(postDay)
  const raws = await Promise.all(top.map(t => redis.hGet(runsKey, t.member)))
  return pickTop(
    top.map((t, i) => ({
      userId: t.member,
      score: t.score,
      run: parseRun(raws[i]),
    })),
  )
}

function toExtras(
  top: {userId: string; score: number; run: StoredRun} | null,
  userId: string,
): GhostReplayExtras {
  if (!top) {
    return {
      available: false,
      username: null,
      score: null,
      steps: 0,
      isYou: false,
    }
  }
  return {
    available: top.run.steps.length > 0,
    username: top.run.username,
    score: top.score,
    steps: top.run.steps.length,
    isYou: top.userId === userId,
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = GK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > REPLAYS_PER_MINUTE
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/ghost-replay/top', 'GET', async req => {
  const userId = requireUser(req, 'watch the ghost replay')
  const now = Date.now()
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const postDay = req.postDay
  const board = await getBoard(postDay - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', 'There is no board to replay yet.')
  }
  const stored = parseGuess(await redis.get(K.guess(postDay, userId)))
  const settled = stored ? settleGuess(board, stored, now).g : null
  // No spoilers: the replay names the tiles, so only finished players may watch it.
  if (!settled || settled.status === 'playing') {
    throw new FeatureError(
      409,
      'closed',
      'Finish the game to watch the top player’s replay.',
    )
  }
  const [top, mineRaw, myScore] = await Promise.all([
    readTop(postDay),
    redis.hGet(GK.runs(postDay), userId),
    redis.zScore(K.leaderboard(postDay), userId),
  ])
  const mine = parseRun(mineRaw)
  const rsp: GhostReplayRsp = {
    postDay,
    tiles: visibleTiles(board).map((t, i) => ({
      rank: i + 1,
      label: t.label,
      share: t.share,
    })),
    ghost: top ? toRunView(board, top.run, top.userId === userId) : null,
    you: mine
      ? toRunView(board, {...mine, score: myScore ?? mine.score}, true)
      : null,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  // Only counted guesses are steps; the finishing guess is stamped by the finish hook (it runs
  // first and snapshots the run).
  if (c.result !== 'hit' && c.result !== 'miss') return undefined
  if (c.finishedNow) return undefined
  try {
    await recordTime(c.postDay, c.userId, c.view.history.length, Date.now())
  } catch (err) {
    console.error('ghost-replay: recording guess time failed', err)
  }
  return undefined
})

onFinish(ID, async c => {
  const now = Date.now()
  const view: GuessView = c.view
  if (view.status === 'playing') return undefined
  try {
    const timesKey = GK.times(c.postDay, c.userId)
    const n = view.history.length
    if (n > 0) await recordTime(c.postDay, c.userId, n, now)
    const [guessRaw, times] = await Promise.all([
      redis.get(K.guess(c.postDay, c.userId)),
      redis.hGetAll(timesKey),
    ])
    const stored = parseGuess(guessRaw)
    // The stored guess has the hit order; fall back to the view's history (ranks unknown).
    const g = stored
      ? settleGuess(c.board, stored, now).g
      : {found: [] as string[], history: view.history}
    const run: StoredRun = {
      v: 1,
      username: c.username,
      score: c.score,
      status: view.status,
      strikesMax: view.strikesMax,
      finishedAt: now,
      steps: buildSteps(g, times ?? {}),
    }
    const runsKey = GK.runs(c.postDay)
    await redis.hSet(runsKey, {[c.userId]: JSON.stringify(run)})
    await expireSafe(runsKey)
    try {
      await redis.del(timesKey)
    } catch (err) {
      console.error('ghost-replay: clearing guess times failed', err)
    }
  } catch (err) {
    console.error('ghost-replay: recording run failed', err)
  }
  return toExtras(await readTop(c.postDay), c.userId)
})

onStateExtras(ID, async c => {
  if (!c.userId || !c.board || !c.guess || c.guess.status === 'playing') {
    return undefined
  }
  return toExtras(await readTop(c.postDay), c.userId)
})

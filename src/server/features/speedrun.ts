// Feature "speedrun": times each game from the player's first counted guess (hit or miss) to the
// finish using server clocks only (the start is stamped by our own guess hook, the end is the
// stored guess's finishedAt), then ranks the fastest PERFECT boards (every tile found) per post
// day. Players get their time + the day's top 10 on the results card and a personal best in the
// hub panel. Nothing the client sends affects a time.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  SPEEDRUN_RECENT_MAX,
  SPEEDRUN_TOP,
  type SpeedrunBest,
  type SpeedrunBoardRsp,
  type SpeedrunEntry,
  type SpeedrunExtras,
  type SpeedrunMeRsp,
  type SpeedrunRun,
} from '../../shared/features/speedrun.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type Json,
  onFinish,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'speedrun'
/** Read requests (board / me) allowed per user per minute. */
export const READS_PER_MINUTE = 30
const MAX_TX_ATTEMPTS = 3
/** Sanity cap on a stored time (a corrupt clock must not produce absurd values). */
export const MAX_RUN_MS = 30 * 24 * 60 * 60 * 1000

export const SK = {
  /** string: epoch ms of the player's first counted guess on the post of `postDay`. TTL userDataTtlSeconds. */
  start: (postDay: number, userId: string) =>
    `agora:f:speedrun:start:${postDay}:${userId}`,
  /** string: JSON StoredRun, written once when the game finishes. TTL userDataTtlSeconds. */
  run: (postDay: number, userId: string) =>
    `agora:f:speedrun:run:${postDay}:${userId}`,
  /** zset: userId -> elapsed ms of each perfect run on `postDay` (lowest first). TTL userDataTtlSeconds. */
  board: (postDay: number) => `agora:f:speedrun:lb:${postDay}`,
  /** hash: userId -> username for the leaderboard of `postDay`. Expires with it. */
  names: (postDay: number) => `agora:f:speedrun:names:${postDay}`,
  /** string: JSON StoredRecord (personal best + recent perfect runs). TTL userDataTtlSeconds. */
  record: (userId: string) => `agora:f:speedrun:me:${userId}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:speedrun:rl:${userId}:${minute}`,
}

export type StoredRun = {
  ms: number | null
  perfect: boolean
  at: number
  /** True when this run set a new personal best when it was recorded. */
  newBest: boolean
}

export type StoredRecord = {
  bestMs: number | null
  bestDay: number | null
  perfectRuns: number
  /** Newest first, at most SPEEDRUN_RECENT_MAX. */
  recent: SpeedrunBest[]
}

// ------------------------------------------------------------------ pure helpers

const isNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** True when the game ended as a win with every visible tile found. */
export function isPerfect(view: GuessView): boolean {
  return (
    view.status === 'won' &&
    view.tiles.length > 0 &&
    view.tiles.every(t => t.found)
  )
}

/**
 * Elapsed ms between the stored start and the finish, or null when there is no usable start.
 * A game finished by its very first counted guess (finish hooks run before the guess hook could
 * stamp the start) counts as 0 ms.
 */
export function elapsedMs(
  start: number | null,
  finishedAt: number,
  countedGuesses: number,
): number | null {
  if (start === null) return countedGuesses <= 1 ? 0 : null
  if (!Number.isFinite(finishedAt) || !Number.isFinite(start)) return null
  return Math.min(MAX_RUN_MS, Math.max(0, Math.round(finishedAt - start)))
}

export function parseStart(raw: string | null | undefined): number | null {
  if (!raw || !/^\d{1,16}$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

export function parseRun(raw: string | null | undefined): StoredRun | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredRun> | null
    if (!v || typeof v !== 'object' || typeof v.perfect !== 'boolean') {
      return null
    }
    return {
      ms: isNonNegInt(v.ms) ? Math.min(v.ms, MAX_RUN_MS) : null,
      perfect: v.perfect,
      at: isNonNegInt(v.at) ? v.at : 0,
      newBest: v.newBest === true,
    }
  } catch (err) {
    console.error('speedrun: bad run JSON in redis', err)
    return null
  }
}

export function emptyRecord(): StoredRecord {
  return {bestMs: null, bestDay: null, perfectRuns: 0, recent: []}
}

export function parseRecord(raw: string | null | undefined): StoredRecord {
  if (!raw) return emptyRecord()
  try {
    const v = JSON.parse(raw) as Partial<StoredRecord> | null
    if (!v || typeof v !== 'object') return emptyRecord()
    const hasBest = isNonNegInt(v.bestMs) && isNonNegInt(v.bestDay)
    const recent = Array.isArray(v.recent)
      ? v.recent
          .filter(
            (r): r is SpeedrunBest =>
              !!r &&
              typeof r === 'object' &&
              isNonNegInt((r as SpeedrunBest).ms) &&
              isNonNegInt((r as SpeedrunBest).day),
          )
          .map(r => ({ms: r.ms, day: r.day}))
          .slice(0, SPEEDRUN_RECENT_MAX)
      : []
    return {
      bestMs: hasBest ? (v.bestMs as number) : null,
      bestDay: hasBest ? (v.bestDay as number) : null,
      perfectRuns: isNonNegInt(v.perfectRuns) ? v.perfectRuns : recent.length,
      recent,
    }
  } catch (err) {
    console.error('speedrun: bad record JSON in redis', err)
    return emptyRecord()
  }
}

/**
 * Folds one perfect run into a player's record. A day already on the record is not counted
 * twice. Ties keep the earlier best.
 */
export function addRun(
  rec: StoredRecord,
  day: number,
  ms: number,
): {next: StoredRecord; newBest: boolean} {
  if (rec.recent.some(r => r.day === day)) return {next: rec, newBest: false}
  const newBest = rec.bestMs === null || ms < rec.bestMs
  return {
    next: {
      bestMs: newBest ? ms : rec.bestMs,
      bestDay: newBest ? day : rec.bestDay,
      perfectRuns: rec.perfectRuns + 1,
      recent: [{day, ms}, ...rec.recent].slice(0, SPEEDRUN_RECENT_MAX),
    },
    newBest,
  }
}

export function bestOf(rec: StoredRecord): SpeedrunBest | null {
  return rec.bestMs !== null && rec.bestDay !== null
    ? {ms: rec.bestMs, day: rec.bestDay}
    : null
}

/** Validates the optional `day` query: a whole post day in [1, currentDay]. */
export function parseDayQuery(
  raw: string | null,
  fallback: number,
  currentDay: number,
): number {
  if (raw === null || raw === '') return fallback
  if (!/^\d{1,9}$/.test(raw)) {
    throw new FeatureError(400, 'empty', 'Pick a valid day.')
  }
  const day = Number(raw)
  if (day < 1 || day > currentDay) {
    throw new FeatureError(404, 'not_found', 'There is no board for that day.')
  }
  return day
}

// ------------------------------------------------------------------ redis helpers

function ttlDate(now: number): Date {
  return new Date(now + userDataTtlSeconds * 1000)
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`speedrun: expire ${key} failed`, err)
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = SK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

/** Stamps the start of a game once (SET NX); later guesses never move it. */
async function stampStart(
  postDay: number,
  userId: string,
  now: number,
): Promise<void> {
  await redis.set(SK.start(postDay, userId), String(now), {
    nx: true,
    expiration: ttlDate(now),
  })
}

/** finishedAt of the stored guess (server clock of the finishing guess), if readable. */
async function storedFinishedAt(
  postDay: number,
  userId: string,
): Promise<number | null> {
  const raw = await redis.get(K.guess(postDay, userId))
  if (!raw) return null
  try {
    const g = JSON.parse(raw) as {finishedAt?: unknown}
    return isNonNegInt(g?.finishedAt) && g.finishedAt > 0 ? g.finishedAt : null
  } catch {
    return null
  }
}

/**
 * Compare-and-set of the player's record (WATCH/MULTI/EXEC like guess.ts), falling back to
 * compare-then-set when no transaction slot is available. Returns whether the run set a new
 * personal best (false if every attempt collided).
 */
async function updateRecord(
  userId: string,
  day: number,
  ms: number,
): Promise<boolean> {
  const key = SK.record(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = (await redis.get(key)) ?? undefined
    const {next, newBest} = addRun(parseRecord(before), day, ms)
    const json = JSON.stringify(next)
    let tx: Awaited<ReturnType<typeof redis.watch>>
    try {
      tx = await redis.watch(key)
    } catch (err) {
      console.error('speedrun: watch failed; using compare-then-set', err)
      if (((await redis.get(key)) ?? undefined) !== before) continue
      await redis.set(key, json)
      await expireSafe(key)
      return newBest
    }
    try {
      if (((await redis.get(key)) ?? undefined) !== before) {
        await tx.unwatch()
        continue
      }
      await tx.multi()
      await tx.set(key, json)
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) {
        await expireSafe(key)
        return newBest
      }
    } catch (err) {
      console.error('speedrun: record transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('speedrun: discard failed', discardErr)
      }
    }
  }
  console.error(`speedrun: record update for ${userId} gave up`)
  return false
}

/** Fastest `size` perfect runs of `postDay` plus the player count. */
async function readTop(
  postDay: number,
  userId: string | null,
  size: number,
): Promise<{players: number; entries: SpeedrunEntry[]}> {
  const key = SK.board(postDay)
  const players = await redis.zCard(key)
  if (players === 0 || size <= 0) return {players, entries: []}
  const top = await redis.zRange(key, 0, size - 1, {by: 'rank'})
  // hGet per row (top is small): hMGet is allowlisted and may be disabled for this app.
  const namesKey = SK.names(postDay)
  const names = await Promise.all(top.map(t => redis.hGet(namesKey, t.member)))
  const entries = top.map((t, i) => ({
    rank: i + 1,
    username: names[i] ?? '[deleted]',
    ms: t.score,
    me: t.member === userId,
  }))
  return {players, entries}
}

async function myRank(postDay: number, userId: string): Promise<number | null> {
  const r = await redis.zRank(SK.board(postDay), userId)
  return r === undefined || r === null ? null : r + 1
}

function toRunView(run: StoredRun, rank: number | null): SpeedrunRun {
  return {ms: run.ms, perfect: run.perfect, rank: run.perfect ? rank : null}
}

/** Full extras for a finished game (run, top 10, best). */
async function doneExtras(
  postDay: number,
  userId: string,
  run: StoredRun | null,
  rec: StoredRecord,
): Promise<SpeedrunExtras> {
  const [{players, entries}, rank] = await Promise.all([
    readTop(postDay, userId, SPEEDRUN_TOP),
    run?.perfect ? myRank(postDay, userId) : Promise.resolve(null),
  ])
  return {
    day: postDay,
    status: 'done',
    run: run ? toRunView(run, rank) : null,
    newBest: run?.newBest === true,
    top: entries,
    players,
    best: bestOf(rec),
  }
}

/** Records a finished game once; returns the stored run (existing one on a duplicate). */
async function recordRun(c: {
  postDay: number
  userId: string
  username: string | null
  view: GuessView
}): Promise<StoredRun> {
  const now = Date.now()
  const {postDay, userId} = c
  const runKey = SK.run(postDay, userId)
  const [startRaw, finishedAt] = await Promise.all([
    redis.get(SK.start(postDay, userId)),
    storedFinishedAt(postDay, userId),
  ])
  const perfect = isPerfect(c.view)
  const ms = elapsedMs(
    parseStart(startRaw),
    finishedAt ?? now,
    c.view.history.length,
  )
  const run: StoredRun = {ms, perfect, at: now, newBest: false}
  const claimed = await redis.set(runKey, JSON.stringify(run), {
    nx: true,
    expiration: ttlDate(now),
  })
  if (!claimed) {
    // Another finish already recorded this game (double submit): report that one.
    return parseRun(await redis.get(runKey)) ?? run
  }
  if (!perfect || ms === null) return run

  const boardKey = SK.board(postDay)
  const added = await redis.zAdd(boardKey, {member: userId, score: ms})
  await expireSafe(boardKey)
  if (c.username) {
    const namesKey = SK.names(postDay)
    await redis.hSet(namesKey, {[userId]: c.username})
    await expireSafe(namesKey)
  }
  if (added === 0) return run
  const newBest = await updateRecord(userId, postDay, ms)
  if (newBest) {
    const withBest: StoredRun = {...run, newBest: true}
    try {
      await redis.set(runKey, JSON.stringify(withBest), {
        expiration: ttlDate(now),
      })
    } catch (err) {
      console.error('speedrun: saving best flag failed', err)
    }
    return withBest
  }
  return run
}

async function limitReads(userId: string | null): Promise<void> {
  if (userId && (await rateLimited(userId, Date.now()))) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/speedrun/board', 'GET', async req => {
  const day = parseDayQuery(req.query.get('day'), req.postDay, req.currentDay)
  await limitReads(req.userId)
  const {players, entries} = await readTop(day, req.userId, SPEEDRUN_TOP)
  let me: SpeedrunBoardRsp['me'] = null
  if (req.userId && players > 0) {
    const [ms, rank] = await Promise.all([
      redis.zScore(SK.board(day), req.userId),
      myRank(day, req.userId),
    ])
    if (ms !== undefined && ms !== null && rank !== null) me = {rank, ms}
  }
  const rsp: SpeedrunBoardRsp = {day, players, entries, me}
  return rsp
})

registerRoute('api/f/speedrun/me', 'GET', async req => {
  const userId = requireUser(req, 'see your times')
  await limitReads(userId)
  const rec = parseRecord(await redis.get(SK.record(userId)))
  const rsp: SpeedrunMeRsp = {
    best: bestOf(rec),
    perfectRuns: rec.perfectRuns,
    recent: rec.recent,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  // Only counted guesses start the clock (an invalid or repeated guess does not).
  if (
    (c.result === 'hit' || c.result === 'miss') &&
    c.view.status === 'playing'
  ) {
    await stampStart(c.postDay, c.userId, Date.now())
    return undefined
  }
  if (c.view.status === 'playing') return undefined
  // Finished: the finish hook's payload normally wins; this covers a duplicate finish.
  const [runRaw, recRaw] = await Promise.all([
    redis.get(SK.run(c.postDay, c.userId)),
    redis.get(SK.record(c.userId)),
  ])
  return (await doneExtras(
    c.postDay,
    c.userId,
    parseRun(runRaw),
    parseRecord(recRaw),
  )) as unknown as Json
})

onFinish(ID, async c => {
  const run = await recordRun(c)
  const rec = parseRecord(await redis.get(SK.record(c.userId)))
  return (await doneExtras(c.postDay, c.userId, run, rec)) as unknown as Json
})

onStateExtras(ID, async c => {
  if (!c.userId || !c.board || !c.guess) return undefined
  const userId = c.userId
  if (c.guess.status === 'playing') {
    const [startRaw, recRaw] = await Promise.all([
      redis.get(SK.start(c.postDay, userId)),
      redis.get(SK.record(userId)),
    ])
    const out: SpeedrunExtras = {
      day: c.postDay,
      status: parseStart(startRaw) === null ? 'idle' : 'running',
      run: null,
      newBest: false,
      top: [],
      players: 0,
      best: bestOf(parseRecord(recRaw)),
    }
    return out as unknown as Json
  }
  const [runRaw, recRaw] = await Promise.all([
    redis.get(SK.run(c.postDay, userId)),
    redis.get(SK.record(userId)),
  ])
  return (await doneExtras(
    c.postDay,
    userId,
    parseRun(runRaw),
    parseRecord(recRaw),
  )) as unknown as Json
})

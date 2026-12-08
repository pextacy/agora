// Feature "hall-of-fame": subreddit all-time records — highest single score, longest streak, most
// perfect boards, most games played and fastest perfect board (timed here from the player's first
// counted guess). The finish hook bumps the player's own counters atomically (HINCRBY), then
// updates every record it beat in one WATCH/MULTI compare-and-set of the records document, and
// returns the records it set so the client can toast "New record!". Moderators may reset a record
// (e.g. after a cheater is found). Records keep the holder's username and the post day.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  FAME_CATEGORIES,
  FAME_META,
  type FameCategory,
  type FameMeView,
  type FameNewRecord,
  type FameRecordsRsp,
  type FameRecordView,
  formatFameValue,
  HALL_OF_FAME_ID,
  type HallOfFameFinishExtras,
  isFameCategory,
} from '../../shared/features/hall-of-fame.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onGuessExtras,
  registerRoute,
} from '../hooks.ts'
import {isModerator} from '../perm.ts'

const ID = HALL_OF_FAME_ID
/** Read requests per user per minute. */
export const READS_PER_MINUTE = 30
/** Moderator resets per user per minute. */
export const RESETS_PER_MINUTE = 10
const MAX_TX_ATTEMPTS = 4
/** A perfect board faster than this is treated as a clock glitch, never a record. */
export const MIN_FAST_MS = 1_000
/** Sanity cap on a timed run (a corrupt clock must not produce absurd values). */
export const MAX_FAST_MS = 7 * 24 * 60 * 60 * 1000
/** Upper bound on any stored record value (corrupt data guard). */
const MAX_VALUE = 1e12

export const FK = {
  /** string: JSON StoredRecords, the subreddit's all-time records (no TTL: they are the feature). */
  records: 'agora:f:hall-of-fame:records',
  /** hash: games, perfect (counters) for a player. TTL userDataTtlSeconds, refreshed every finish. */
  user: (userId: string) => `agora:f:hall-of-fame:user:${userId}`,
  /** string: epoch ms of the player's first counted guess on the post of `postDay`. TTL userDataTtlSeconds. */
  start: (postDay: number, userId: string) =>
    `agora:f:hall-of-fame:start:${postDay}:${userId}`,
  /** string: set NX once a finish was counted for the post of `postDay`. TTL userDataTtlSeconds. */
  counted: (postDay: number, userId: string) =>
    `agora:f:hall-of-fame:counted:${postDay}:${userId}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'read' | 'reset', userId: string, minute: number) =>
    `agora:f:hall-of-fame:rl:${kind}:${userId}:${minute}`,
} as const

export type StoredRecord = {
  value: number
  userId: string
  username: string | null
  day: number
  at: number
}
export type StoredRecords = Partial<Record<FameCategory, StoredRecord>>

/** Values a finished game puts forward, per category (absent = not eligible). */
export type Candidates = Partial<Record<FameCategory, number>>

export type RecordChange = {
  category: FameCategory
  next: StoredRecord
  previous: StoredRecord | null
  /** True when announced to the player (took the record, or beat their own score/time). */
  announce: boolean
}

// ------------------------------------------------------------------ pure helpers

const isNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function parseOne(v: unknown): StoredRecord | null {
  if (!v || typeof v !== 'object') return null
  const r = v as Partial<StoredRecord>
  if (
    typeof r.value !== 'number' ||
    !Number.isFinite(r.value) ||
    r.value < 0 ||
    r.value > MAX_VALUE ||
    typeof r.userId !== 'string' ||
    r.userId.length === 0 ||
    !isNonNegInt(r.day) ||
    !isNonNegInt(r.at)
  ) {
    return null
  }
  return {
    value: r.value,
    userId: r.userId,
    username:
      typeof r.username === 'string' && r.username.length > 0
        ? r.username.slice(0, 64)
        : null,
    day: r.day,
    at: r.at,
  }
}

/** Parses the records document; unknown categories and malformed entries are dropped. */
export function parseRecords(raw: string | null | undefined): StoredRecords {
  if (!raw) return {}
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch (err) {
    console.error('hall-of-fame: bad records JSON in redis', err)
    return {}
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const out: StoredRecords = {}
  for (const cat of FAME_CATEGORIES) {
    const r = parseOne((v as Record<string, unknown>)[cat])
    if (r) out[cat] = r
  }
  return out
}

/** True when `value` strictly beats `current` for the category (ties keep the earlier holder). */
export function beats(
  category: FameCategory,
  value: number,
  current: number | null,
): boolean {
  if (!Number.isFinite(value) || value < 0) return false
  if (current === null) return true
  return FAME_META[category].lowerIsBetter ? value < current : value > current
}

/** Keeps only finite, in-range candidates that can be a record (counts > 0, valid times). */
export function cleanCandidates(c: Candidates): Candidates {
  const out: Candidates = {}
  for (const cat of FAME_CATEGORIES) {
    const v = c[cat]
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    if (cat === 'fastest') {
      if (v >= MIN_FAST_MS && v <= MAX_FAST_MS) out[cat] = Math.round(v)
    } else if (v > 0 && v <= MAX_VALUE) {
      out[cat] = Math.round(v)
    }
  }
  return out
}

/**
 * Pure: applies a finished game's candidates to the records. Returns the next document and one
 * change per record beaten. A holder extending their own counter record (streak, perfect boards,
 * games played) is updated silently; beating your own score or time is still announced.
 */
export function applyCandidates(
  records: StoredRecords,
  candidates: Candidates,
  who: {userId: string; username: string | null; day: number; now: number},
): {next: StoredRecords; changes: RecordChange[]} {
  const next: StoredRecords = {...records}
  const changes: RecordChange[] = []
  const clean = cleanCandidates(candidates)
  for (const cat of FAME_CATEGORIES) {
    const value = clean[cat]
    if (value === undefined) continue
    const prev = records[cat] ?? null
    if (!beats(cat, value, prev?.value ?? null)) continue
    const rec: StoredRecord = {
      value,
      userId: who.userId,
      // Keep the holder's known name if this request lacks one (never borrow another's).
      username:
        who.username ?? (prev?.userId === who.userId ? prev.username : null),
      day: who.day,
      at: who.now,
    }
    next[cat] = rec
    const ownCounter =
      prev?.userId === who.userId &&
      (cat === 'streak' || cat === 'perfect' || cat === 'games')
    changes.push({
      category: cat,
      next: rec,
      previous: prev,
      announce: !ownCounter,
    })
  }
  return {next, changes}
}

/** Elapsed ms from the stamped start to `finishedAt`, or null when unusable. */
export function elapsedMs(
  start: number | null,
  finishedAt: number,
): number | null {
  if (start === null || !Number.isFinite(finishedAt)) return null
  const ms = Math.round(finishedAt - start)
  return ms >= MIN_FAST_MS && ms <= MAX_FAST_MS ? ms : null
}

export function parseStart(raw: string | null | undefined): number | null {
  if (!raw || !/^\d{1,16}$/.test(raw)) return null
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

/** True when the game ended as a win with every visible tile found. */
export function isPerfect(view: GuessView): boolean {
  return (
    view.status === 'won' &&
    view.tiles.length > 0 &&
    view.tiles.every(t => t.found)
  )
}

function toView(
  cat: FameCategory,
  rec: StoredRecord | undefined,
  userId: string | null,
): FameRecordView {
  if (!rec) {
    return {
      category: cat,
      value: null,
      display: 'None',
      holder: null,
      day: null,
      at: null,
      mine: false,
    }
  }
  return {
    category: cat,
    value: rec.value,
    display: formatFameValue(cat, rec.value),
    holder: rec.username,
    day: rec.day,
    at: rec.at,
    mine: userId !== null && rec.userId === userId,
  }
}

/** Pure: the public view of the records (never exposes user ids). */
export function toRecordViews(
  records: StoredRecords,
  userId: string | null,
): FameRecordView[] {
  return FAME_CATEGORIES.map(cat => toView(cat, records[cat], userId))
}

function toNewRecord(c: RecordChange): FameNewRecord {
  return {
    category: c.category,
    value: c.next.value,
    display: formatFameValue(c.category, c.next.value),
    previous: c.previous
      ? {
          value: c.previous.value,
          display: formatFameValue(c.category, c.previous.value),
          holder: c.previous.username,
        }
      : null,
  }
}

function counter(raw: string | undefined | null): number {
  const n = Number(raw ?? 0)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

// ------------------------------------------------------------------ redis helpers

const ttlDate = (now: number) => new Date(now + userDataTtlSeconds * 1000)

async function rateLimited(
  kind: 'read' | 'reset',
  userId: string,
  max: number,
  now: number,
): Promise<boolean> {
  const key = FK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

async function limit(
  kind: 'read' | 'reset',
  userId: string | null,
  max: number,
): Promise<void> {
  if (userId && (await rateLimited(kind, userId, max, Date.now()))) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

/**
 * Optimistic update of the records document: WATCH, read, compute, MULTI/SET/EXEC; retried on
 * conflicts. `update` returns null to leave the document as it is.
 */
async function updateRecords<T>(
  update: (cur: StoredRecords) => {next: StoredRecords; result: T} | null,
): Promise<T | null> {
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const tx = await redis.watch(FK.records)
    try {
      const cur = parseRecords(await redis.get(FK.records))
      const out = update(cur)
      if (!out) {
        await tx.unwatch()
        return null
      }
      await tx.multi()
      await tx.set(FK.records, JSON.stringify(out.next))
      const done: unknown[] | null = await tx.exec()
      if (Array.isArray(done) && done.length > 0) return out.result
    } catch (err) {
      console.error('hall-of-fame: records transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('hall-of-fame: discard failed', discardErr)
      }
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'The Hall of Fame is busy. Please try again.',
  )
}

async function readMe(
  userId: string,
  records: StoredRecords,
): Promise<FameMeView> {
  const stats = await redis.hGetAll(FK.user(userId))
  return {
    games: counter(stats?.games),
    perfect: counter(stats?.perfect),
    held: FAME_CATEGORIES.filter(c => records[c]?.userId === userId),
  }
}

async function recordsRsp(req: FeatureReq): Promise<FameRecordsRsp> {
  const records = parseRecords(await redis.get(FK.records))
  const [me, canModerate] = await Promise.all([
    req.userId ? readMe(req.userId, records) : Promise.resolve(null),
    req.userId && req.username
      ? isModerator(req.username)
      : Promise.resolve(false),
  ])
  return {
    records: toRecordViews(records, req.userId),
    me,
    canModerate,
  }
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/hall-of-fame/records', 'GET', async req => {
  await limit('read', req.userId, READS_PER_MINUTE)
  return recordsRsp(req)
})

registerRoute('api/f/hall-of-fame/reset', 'POST', async req => {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  const category = req.body.category
  if (!isFameCategory(category)) {
    throw new FeatureError(400, 'empty', 'Choose a record to reset.')
  }
  if (req.body.confirm !== true) {
    throw new FeatureError(400, 'empty', 'Confirm to reset this record.')
  }
  await limit('reset', req.userId, RESETS_PER_MINUTE)
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can reset Hall of Fame records.',
    )
  }
  const removed = await updateRecords(cur => {
    const prev = cur[category]
    if (!prev) return null
    const next = {...cur}
    delete next[category]
    return {next, result: prev}
  })
  if (removed) {
    console.log(
      `hall-of-fame: u/${req.username} reset ${category} (was ${removed.value} by ${removed.username ?? removed.userId} on day ${removed.day})`,
    )
  }
  return recordsRsp(req)
})

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  // Only counted guesses start this feature's own clock; the first one wins (NX).
  if (
    (c.result === 'hit' || c.result === 'miss') &&
    c.view.status === 'playing'
  ) {
    const now = Date.now()
    await redis.set(FK.start(c.postDay, c.userId), String(now), {
      nx: true,
      expiration: ttlDate(now),
    })
  }
  return undefined
})

onFinish(ID, async c => {
  const now = Date.now()
  // Count each post once per player even if a finish were ever replayed.
  const first = await redis.set(FK.counted(c.postDay, c.userId), '1', {
    nx: true,
    expiration: ttlDate(now),
  })
  if (first !== 'OK') return undefined

  const perfect = isPerfect(c.view)
  const userKey = FK.user(c.userId)
  const games = await redis.hIncrBy(userKey, 'games', 1)
  const perfectCount = perfect
    ? await redis.hIncrBy(userKey, 'perfect', 1)
    : counter(await redis.hGet(userKey, 'perfect'))
  try {
    await redis.expire(userKey, userDataTtlSeconds)
  } catch (err) {
    console.error('hall-of-fame: expire user stats failed', err)
  }

  const fastest = perfect
    ? elapsedMs(parseStart(await redis.get(FK.start(c.postDay, c.userId))), now)
    : null
  const candidates: Candidates = {
    score: c.score,
    streak: c.streak.current,
    perfect: perfect ? perfectCount : undefined,
    games,
    fastest: fastest ?? undefined,
  }
  const who = {
    userId: c.userId,
    username: c.username,
    day: c.postDay,
    now,
  }
  const changes = await updateRecords(cur => {
    const out = applyCandidates(cur, candidates, who)
    return out.changes.length > 0 ? {next: out.next, result: out.changes} : null
  })
  const announced = (changes ?? []).filter(x => x.announce)
  if (announced.length === 0) return undefined
  const extras: HallOfFameFinishExtras = {
    newRecords: announced.map(toNewRecord),
  }
  return extras
})

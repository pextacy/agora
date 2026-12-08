// Feature "duels": challenge another player (by username) on today's board. A duel is a record
// {challenger, opponent, day}; accepting is implicit (the opponent just plays today). Scores come
// from this feature's own finish hook, which stores every player's final score for games finished
// on the live day (so a result can never change after the day rolls over). The hub panel lists
// open/finished duels with the winner and a W-L-D record; up to DUELS_PER_DAY outgoing per day.
import {randomUUID} from 'node:crypto'
import {reddit, redis} from '@devvit/web/server'
import {
  DUEL_ID_RE,
  DUELS_ID,
  DUELS_INCOMING_PER_DAY,
  DUELS_PER_DAY,
  type DuelChallengeRsp,
  type DuelsExtras,
  type DuelsListRsp,
  type DuelView,
  type DuelWithdrawRsp,
  duelRecord,
  normaliseUsername,
  resolveDuel,
} from '../../shared/features/duels.ts'
import {getBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type Json,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {requireNamedUser} from './util.ts'

const ID = DUELS_ID
/** Duel writes (challenge + withdraw) allowed per user per minute. */
const WRITES_PER_MINUTE = 10
/** Duels kept in a player's index (oldest are dropped). */
const INDEX_MAX = 60
/** Most past duels returned by the list route. */
const LIST_PAST_MAX = 40
/** Per-day counters / pair locks outlive the day by a margin, then expire. */
const DAY_KEY_TTL_SECONDS = 3 * 24 * 60 * 60
/** Budget for the Reddit username lookup before we stop waiting. */
const USER_LOOKUP_MS = 2500
const MAX_TX_ATTEMPTS = 3

export const DK = {
  /** hash: lower-case username -> final score for games finished on live day `day`. TTL userDataTtlSeconds. */
  scores: (day: number) => `agora:f:duels:scores:${day}`,
  /** string: JSON StoredDuel. TTL userDataTtlSeconds. */
  duel: (id: string) => `agora:f:duels:duel:${id}`,
  /** zset: duel id -> createdAt, every duel a player (lower-case name) is part of. TTL userDataTtlSeconds. */
  index: (lowerName: string) => `agora:f:duels:user:${lowerName}`,
  /** hash: "<a>|<b>" (sorted lower-case names) -> duel id; one duel per pair per day. */
  pairs: (day: number) => `agora:f:duels:pairs:${day}`,
  /** string counter: challenges sent by userId on `day`. */
  outgoing: (day: number, userId: string) =>
    `agora:f:duels:out:${day}:${userId}`,
  /** string counter: challenges received by a lower-case name on `day`. */
  incoming: (day: number, lowerName: string) =>
    `agora:f:duels:in:${day}:${lowerName}`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:duels:rl:${userId}:${minute}`,
} as const

export type StoredDuel = {
  id: string
  day: number
  /** Challenger display name and id. */
  from: string
  fromId: string
  /** Opponent display name (canonical when Reddit confirmed it). */
  to: string
  createdAt: number
  /** Lower-case name of the player who withdrew, if any. */
  withdrawnBy: string | null
}

// ------------------------------------------------------------------ helpers

const lower = (s: string) => s.toLowerCase()

export function pairKey(a: string, b: string): string {
  const [x, y] = [lower(a), lower(b)].sort()
  return `${x}|${y}`
}

export function parseDuel(raw: string | null | undefined): StoredDuel | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredDuel>
    if (
      !v ||
      typeof v.id !== 'string' ||
      typeof v.day !== 'number' ||
      typeof v.from !== 'string' ||
      typeof v.fromId !== 'string' ||
      typeof v.to !== 'string' ||
      typeof v.createdAt !== 'number'
    ) {
      return null
    }
    return {
      id: v.id,
      day: v.day,
      from: v.from,
      fromId: v.fromId,
      to: v.to,
      createdAt: v.createdAt,
      withdrawnBy: typeof v.withdrawnBy === 'string' ? v.withdrawnBy : null,
    }
  } catch (err) {
    console.error('duels: bad duel JSON in redis', err)
    return null
  }
}

function parseScore(v: string | null | undefined): number | null {
  if (v === undefined || v === null) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** The duel as seen by `viewer` (lower-case name compare). */
export function toView(
  d: StoredDuel,
  viewer: string,
  scores: {from: number | null; to: number | null},
  currentDay: number,
): DuelView {
  const outgoing = lower(d.from) === lower(viewer)
  const myScore = outgoing ? scores.from : scores.to
  const theirScore = outgoing ? scores.to : scores.from
  const opponent = outgoing ? d.to : d.from
  const r = resolveDuel({
    myScore,
    theirScore,
    dayOver: d.day < currentDay,
    withdrawn: d.withdrawnBy !== null,
  })
  const winner =
    r.status !== 'finished' || r.outcome === 'draw'
      ? null
      : r.outcome === 'won'
        ? viewer
        : opponent
  return {
    id: d.id,
    day: d.day,
    opponent,
    outgoing,
    createdAt: d.createdAt,
    myScore,
    theirScore,
    status: r.status,
    outcome: r.outcome,
    winner,
    forfeit: r.forfeit,
    canWithdraw: r.status === 'open' && myScore === null && theirScore === null,
  }
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`duels: expire ${key} failed`, err)
  }
}

async function readScores(
  d: StoredDuel,
): Promise<{from: number | null; to: number | null}> {
  const key = DK.scores(d.day)
  const [from, to] = await Promise.all([
    redis.hGet(key, lower(d.from)),
    redis.hGet(key, lower(d.to)),
  ])
  return {from: parseScore(from), to: parseScore(to)}
}

/** Duel ids in a player's index, newest first; `day` keeps only that day's (id prefix). */
async function indexIds(name: string, day?: number): Promise<string[]> {
  const rows = await redis.zRange(DK.index(lower(name)), 0, INDEX_MAX - 1, {
    by: 'rank',
    reverse: true,
  })
  const ids = rows.map(r => r.member).filter(id => DUEL_ID_RE.test(id))
  return day === undefined ? ids : ids.filter(id => id.startsWith(`${day}-`))
}

async function loadViews(
  ids: readonly string[],
  viewer: string,
  currentDay: number,
): Promise<DuelView[]> {
  const views = await Promise.all(
    ids.map(async id => {
      const d = parseDuel(await redis.get(DK.duel(id)))
      if (!d) return null
      const me = lower(viewer)
      if (lower(d.from) !== me && lower(d.to) !== me) return null
      return toView(d, viewer, await readScores(d), currentDay)
    }),
  )
  return views
    .filter((v): v is DuelView => v !== null)
    .sort((a, b) => b.createdAt - a.createdAt)
}

async function readCount(key: string): Promise<number> {
  const n = Number.parseInt((await redis.get(key)) ?? '0', 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}

async function todayExtras(
  userId: string | null,
  username: string | null,
  currentDay: number,
): Promise<DuelsExtras> {
  const base: DuelsExtras = {
    loggedIn: false,
    day: currentDay,
    today: [],
    outgoingToday: 0,
    limit: DUELS_PER_DAY,
    played: false,
  }
  if (!userId || !username) return base
  const [ids, outgoingToday, mine] = await Promise.all([
    indexIds(username, currentDay),
    readCount(DK.outgoing(currentDay, userId)),
    redis.hGet(DK.scores(currentDay), lower(username)),
  ])
  return {
    ...base,
    loggedIn: true,
    today: await loadViews(ids, username, currentDay),
    outgoingToday,
    played: parseScore(mine) !== null,
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = DK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  return n > WRITES_PER_MINUTE
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(`timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Canonical username if Reddit knows the account; null if it does not exist (or is suspended).
 * A failing lookup falls back to the typed name: duels must not break when Reddit is slow.
 */
async function lookupUser(name: string): Promise<string | null> {
  try {
    const user = await withTimeout(
      reddit.getUserByUsername(name),
      USER_LOOKUP_MS,
    )
    if (!user) return null
    return typeof user.username === 'string' && user.username
      ? user.username
      : name
  } catch (err) {
    console.error(`duels: lookup of u/${name} failed; using typed name`, err)
    return name
  }
}

/** Adds `id` to a player's index, refreshes its TTL and drops the oldest past INDEX_MAX. */
async function indexAdd(name: string, id: string, at: number): Promise<void> {
  const key = DK.index(lower(name))
  await redis.zAdd(key, {member: id, score: at})
  await expireSafe(key, userDataTtlSeconds)
  try {
    const n = await redis.zCard(key)
    if (n > INDEX_MAX) {
      const old = await redis.zRange(key, 0, n - INDEX_MAX - 1, {by: 'rank'})
      if (old.length > 0) {
        await redis.zRem(
          key,
          old.map(o => o.member),
        )
      }
    }
  } catch (err) {
    console.error(`duels: trimming ${key} failed`, err)
  }
}

/** Compare-and-set of a string key (WATCH/MULTI/EXEC); false when it changed meanwhile. */
async function casSet(
  key: string,
  before: string,
  next: string,
): Promise<boolean> {
  const tx = await redis.watch(key)
  try {
    if ((await redis.get(key)) !== before) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next)
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('duels: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('duels: discard failed', discardErr)
    }
    return false
  }
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

// ------------------------------------------------------------------ routes

registerRoute('api/f/duels/list', 'GET', async req => {
  const {userId, username} = requireNamedUser(req, 'duel')
  const extras = await todayExtras(userId, username, req.currentDay)
  const pastIds = (await indexIds(username))
    .filter(id => !id.startsWith(`${req.currentDay}-`))
    .slice(0, LIST_PAST_MAX)
  const past = await loadViews(pastIds, username, req.currentDay)
  const rsp: DuelsListRsp = {
    ...extras,
    past,
    record: duelRecord([...extras.today, ...past]),
  }
  return rsp
})

registerRoute('api/f/duels/challenge', 'POST', async req => {
  const {userId, username} = requireNamedUser(req, 'duel')
  const day = req.currentDay
  const now = Date.now()
  if (await rateLimited(userId, now)) throw tooMany()

  const typed = normaliseUsername(req.body.opponent)
  if (typeof req.body.opponent !== 'string' || !req.body.opponent.trim()) {
    throw new FeatureError(400, 'empty', 'Type a username to challenge.')
  }
  if (!typed) {
    throw new FeatureError(
      400,
      'blocked',
      'That is not a valid Reddit username (3-20 letters, digits, _ or -).',
    )
  }
  if (lower(typed) === lower(username)) {
    throw new FeatureError(400, 'blocked', 'You cannot duel yourself.')
  }
  if (req.postDay !== day) {
    throw new FeatureError(
      409,
      'closed',
      "Duels are played on today's board. Open today's post to challenge someone.",
    )
  }
  if (!(await getBoard(day - 1))) {
    throw new FeatureError(404, 'no_board', 'There is no board to play yet.')
  }
  const outKey = DK.outgoing(day, userId)
  if ((await readCount(outKey)) >= DUELS_PER_DAY) {
    throw new FeatureError(
      429,
      'rate_limited',
      `You've sent all ${DUELS_PER_DAY} challenges for today. Come back tomorrow.`,
    )
  }

  const opponent = await lookupUser(typed)
  if (!opponent) {
    throw new FeatureError(404, 'not_found', `u/${typed} was not found.`)
  }
  if (lower(opponent) === lower(username)) {
    throw new FeatureError(400, 'blocked', 'You cannot duel yourself.')
  }

  // One duel per pair per day (either direction); hSetNX makes racing challenges safe.
  const id = `${day}-${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pairsKey = DK.pairs(day)
  const pk = pairKey(username, opponent)
  if ((await redis.hSetNX(pairsKey, pk, id)) === 0) {
    throw new FeatureError(
      409,
      'already_answered',
      `You already have a duel with u/${opponent} today.`,
    )
  }
  await expireSafe(pairsKey, DAY_KEY_TTL_SECONDS)
  const releasePair = async () => {
    try {
      await redis.hDel(pairsKey, [pk])
    } catch (err) {
      console.error('duels: releasing pair failed', err)
    }
  }

  // Atomic counters: increment, then roll back when over the cap.
  const sent = await redis.incrBy(outKey, 1)
  if (sent === 1) await expireSafe(outKey, DAY_KEY_TTL_SECONDS)
  if (sent > DUELS_PER_DAY) {
    await redis.incrBy(outKey, -1)
    await releasePair()
    throw new FeatureError(
      429,
      'rate_limited',
      `You've sent all ${DUELS_PER_DAY} challenges for today. Come back tomorrow.`,
    )
  }
  const inKey = DK.incoming(day, lower(opponent))
  const received = await redis.incrBy(inKey, 1)
  if (received === 1) await expireSafe(inKey, DAY_KEY_TTL_SECONDS)
  if (received > DUELS_INCOMING_PER_DAY) {
    await redis.incrBy(inKey, -1)
    await redis.incrBy(outKey, -1)
    await releasePair()
    throw new FeatureError(
      429,
      'rate_limited',
      `u/${opponent} has been challenged too often today. Try someone else.`,
    )
  }

  const duel: StoredDuel = {
    id,
    day,
    from: username,
    fromId: userId,
    to: opponent,
    createdAt: now,
    withdrawnBy: null,
  }
  await redis.set(DK.duel(id), JSON.stringify(duel))
  await expireSafe(DK.duel(id), userDataTtlSeconds)
  await indexAdd(username, id, now)
  await indexAdd(opponent, id, now)

  const rsp: DuelChallengeRsp = {
    duel: toView(duel, username, await readScores(duel), day),
    outgoingToday: Math.min(sent, DUELS_PER_DAY),
    limit: DUELS_PER_DAY,
  }
  return rsp
})

registerRoute('api/f/duels/withdraw', 'POST', async req => {
  const {userId, username} = requireNamedUser(req, 'duel')
  if (await rateLimited(userId, Date.now())) throw tooMany()
  const id = req.body.id
  if (typeof id !== 'string' || !DUEL_ID_RE.test(id)) {
    throw new FeatureError(400, 'empty', 'Pick a duel to withdraw.')
  }
  const key = DK.duel(id)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const d = parseDuel(before)
    const me = lower(username)
    if (!before || !d || (lower(d.from) !== me && lower(d.to) !== me)) {
      throw new FeatureError(404, 'not_found', 'That duel was not found.')
    }
    const view = toView(d, username, await readScores(d), req.currentDay)
    if (view.status === 'withdrawn') return {duel: view} as DuelWithdrawRsp
    if (!view.canWithdraw) {
      throw new FeatureError(
        409,
        'game_over',
        'A duel can only be withdrawn before either of you plays.',
      )
    }
    const next: StoredDuel = {...d, withdrawnBy: me}
    if (!(await casSet(key, before, JSON.stringify(next)))) continue
    await expireSafe(key, userDataTtlSeconds)
    const rsp: DuelWithdrawRsp = {
      duel: toView(next, username, await readScores(next), req.currentDay),
    }
    return rsp
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another action. Please try again.',
  )
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  try {
    return (await todayExtras(
      c.userId,
      c.username,
      c.currentDay,
    )) as unknown as Json
  } catch (err) {
    console.error('duels: state extras failed', err)
    return undefined
  }
})

/**
 * Records the final score once (hSetNX) for games finished on the live day only, so a duel result
 * is settled when the day rolls over. Returns today's duels so the results card updates at once.
 */
onFinish(ID, async c => {
  if (!c.username) return undefined
  try {
    if (c.postDay === c.currentDay && Number.isFinite(c.score)) {
      const key = DK.scores(c.postDay)
      await redis.hSetNX(key, lower(c.username), String(Math.round(c.score)))
      await expireSafe(key, userDataTtlSeconds)
    }
    return (await todayExtras(
      c.userId,
      c.username,
      c.currentDay,
    )) as unknown as Json
  } catch (err) {
    console.error('duels: finish hook failed', err)
    return undefined
  }
})

// Feature "friends": follow other players by username (up to FRIENDS_MAX) and compare scores on
// the same post. The core leaderboard is keyed by user id, so this feature keeps its own per-post
// zset of finishers keyed by lower-cased username (written by the finish hook) and looks each
// followed name up in it. Follow lists are a small JSON record per user, updated with
// WATCH/MULTI compare-and-set. All per-user / per-day keys carry userDataTtlSeconds.
import {reddit, redis} from '@devvit/web/server'
import {
  FRIENDS_ID,
  FRIENDS_MAX,
  type FriendsExtras,
  type FriendsListRsp,
  type FriendsToday,
  type FriendsTodayEntry,
  type FriendView,
  parseUsername,
} from '../../shared/features/friends.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {requireUser} from './util.ts'

const ID = FRIENDS_ID
/** Follow + unfollow requests allowed per user per minute. */
const WRITES_PER_MINUTE = 20
const MAX_TX_ATTEMPTS = 3
/** Budget for the Reddit user lookup on follow; past it the name is accepted as typed. */
const LOOKUP_TIMEOUT_MS = 2000

export const FK = {
  /** string: JSON StoredFollows of `userId`. TTL userDataTtlSeconds, renewed on use. */
  follows: (userId: string) => `agora:f:friends:follows:${userId}`,
  /** zset: lower-cased username -> final score on the post of `postDay`. TTL userDataTtlSeconds. */
  scores: (postDay: number) => `agora:f:friends:scores:${postDay}`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:friends:rl:${userId}:${minute}`,
}

export type StoredFollow = {name: string; at: number}
export type StoredFollows = {list: StoredFollow[]}

// ------------------------------------------------------------------ pure helpers

/** Parses a stored follow record, dropping malformed / duplicate entries; never throws. */
export function parseFollows(raw: string | null | undefined): StoredFollows {
  if (!raw) return {list: []}
  try {
    const v = JSON.parse(raw) as Partial<StoredFollows>
    if (!v || !Array.isArray(v.list)) return {list: []}
    const seen = new Set<string>()
    const list: StoredFollow[] = []
    for (const x of v.list) {
      if (
        !x ||
        typeof x !== 'object' ||
        typeof x.name !== 'string' ||
        parseUsername(x.name) !== x.name
      ) {
        continue
      }
      const lower = x.name.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      list.push({
        name: x.name,
        at: typeof x.at === 'number' && Number.isFinite(x.at) ? x.at : 0,
      })
    }
    return {list: list.slice(0, FRIENDS_MAX)}
  } catch (err) {
    console.error('friends: bad follow JSON in redis', err)
    return {list: []}
  }
}

/** Most recently followed first (stable by name on ties). */
export function sortFollows(list: readonly StoredFollow[]): StoredFollow[] {
  return [...list].sort((a, b) =>
    b.at !== a.at
      ? b.at - a.at
      : a.name.toLowerCase().localeCompare(b.name.toLowerCase()),
  )
}

/**
 * Builds the mini leaderboard: highest score first, ties share a rank (1, 2, 2, 4) and list you
 * first, then by name.
 */
export function rankToday(
  rows: readonly {username: string; score: number; isYou: boolean}[],
): FriendsTodayEntry[] {
  const sorted = [...rows].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.isYou !== b.isYou) return a.isYou ? -1 : 1
    return a.username.toLowerCase().localeCompare(b.username.toLowerCase())
  })
  let rank = 0
  let prev: number | null = null
  return sorted.map((r, i) => {
    if (prev === null || r.score !== prev) rank = i + 1
    prev = r.score
    return {rank, username: r.username, score: r.score, isYou: r.isYou}
  })
}

/**
 * True when a username contains a slur / blocked term (core moderation filter). Separators
 * become spaces and digits are dropped first, so ordinary names ("user_12345678") never trip
 * the phone-number or handle checks meant for free text.
 */
export function usernameBlocked(name: string): boolean {
  const words = name
    .replace(/[_-]+/g, ' ')
    .replace(/[0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!words) return false
  const variants = new Set([words, words.replace(/ /g, '')])
  for (const v of variants) {
    const r = filterAnswer(v, 40)
    if (!r.ok && r.code === 'blocked') return true
  }
  return false
}

// ------------------------------------------------------------------ redis helpers

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`friends: expire ${key} failed`, err)
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = FK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > WRITES_PER_MINUTE
}

async function readFollows(userId: string): Promise<StoredFollows> {
  return parseFollows(await redis.get(FK.follows(userId)))
}

/** Compare-and-set of `key` (WATCH/MULTI/EXEC); compare-then-set if WATCH is unavailable. */
async function commit(
  key: string,
  before: string | null | undefined,
  next: string,
): Promise<boolean> {
  const prev = before ?? undefined
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('friends: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    await redis.set(key, next)
    await expireSafe(key)
    return true
  }
  try {
    if (((await redis.get(key)) ?? undefined) !== prev) {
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
    console.error('friends: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('friends: discard failed', discardErr)
    }
    return false
  }
}

/** Records a finisher's score under their username (idempotent; first score wins). */
async function recordScore(
  postDay: number,
  username: string,
  score: number,
): Promise<void> {
  const key = FK.scores(postDay)
  const member = username.toLowerCase()
  if ((await redis.zScore(key, member)) !== undefined) return
  await redis.zAdd(key, {member, score: Math.max(0, Math.round(score))})
  await expireSafe(key)
}

/**
 * Today's mini leaderboard for `userId` on `postDay`, or null while they have not finished.
 * The player's own score comes from the core leaderboard (authoritative); a finish this feature
 * missed (recorded before it was installed) is backfilled so friends can see it.
 */
async function buildToday(
  postDay: number,
  userId: string,
  username: string | null,
  follows: StoredFollows,
): Promise<{today: FriendsToday | null; scores: (number | null)[]}> {
  const key = FK.scores(postDay)
  const [mine, friendScores] = await Promise.all([
    redis.zScore(K.leaderboard(postDay), userId),
    Promise.all(follows.list.map(f => redis.zScore(key, f.name.toLowerCase()))),
  ])
  const scores = friendScores.map(s => (s === undefined ? null : s))
  if (mine === undefined) return {today: null, scores}
  if (username) {
    try {
      await recordScore(postDay, username, mine)
    } catch (err) {
      console.error('friends: backfill failed', err)
    }
  }
  const rows: {username: string; score: number; isYou: boolean}[] = [
    {username: username ?? 'You', score: mine, isYou: true},
  ]
  let waiting = 0
  follows.list.forEach((f, i) => {
    const s = scores[i]
    if (s === null || s === undefined) waiting++
    else rows.push({username: f.name, score: s, isYou: false})
  })
  return {today: {postDay, entries: rankToday(rows), waiting}, scores}
}

async function buildList(
  req: FeatureReq,
  userId: string,
  follows: StoredFollows,
): Promise<FriendsListRsp> {
  const sorted = sortFollows(follows.list)
  const {today, scores} = await buildToday(req.postDay, userId, req.username, {
    list: sorted,
  })
  const following: FriendView[] = sorted.map((f, i) => ({
    username: f.name,
    followedAt: f.at,
    score: scores[i] ?? null,
  }))
  const extras: FriendsExtras = {
    following: sorted.length,
    max: FRIENDS_MAX,
    today,
  }
  return {following, max: FRIENDS_MAX, extras}
}

/** Canonical username + existence check; a failed or slow lookup accepts the name as typed. */
async function resolveUser(name: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const user = await Promise.race([
      reddit.getUserByUsername(name),
      new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), LOOKUP_TIMEOUT_MS)
      }),
    ])
    if (user === 'timeout') {
      console.error(`friends: lookup for ${name} timed out`)
      return name
    }
    if (!user) {
      throw new FeatureError(404, 'not_found', `No Reddit user u/${name}.`)
    }
    const canonical = typeof user.username === 'string' ? user.username : ''
    return parseUsername(canonical) === canonical &&
      canonical.toLowerCase() === name.toLowerCase()
      ? canonical
      : name
  } catch (err) {
    if (err instanceof FeatureError) throw err
    console.error(`friends: lookup for ${name} failed`, err)
    return name
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ------------------------------------------------------------------ route helpers

function requireName(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new FeatureError(400, 'empty', 'Type a username first.')
  }
  const name = parseUsername(raw)
  if (!name) {
    throw new FeatureError(
      400,
      raw.trim().length > 40 ? 'too_long' : 'empty',
      'That is not a Reddit username (3 to 20 letters, digits, _ or -).',
    )
  }
  return name
}

async function guardRate(userId: string): Promise<void> {
  if (await rateLimited(userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many changes. Try again in a minute.',
    )
  }
}

const busy = () =>
  new FeatureError(
    429,
    'rate_limited',
    'That collided with another change. Please try again.',
  )

// ------------------------------------------------------------------ routes

registerRoute('api/f/friends/list', 'GET', async req => {
  const userId = requireUser(req, 'follow players')
  const follows = await readFollows(userId)
  if (follows.list.length > 0) await expireSafe(FK.follows(userId))
  return buildList(req, userId, follows)
})

registerRoute('api/f/friends/follow', 'POST', async req => {
  const userId = requireUser(req, 'follow players')
  const typed = requireName(req.body.username)
  if (req.username && typed.toLowerCase() === req.username.toLowerCase()) {
    throw new FeatureError(400, 'blocked', "You can't follow yourself.")
  }
  if (usernameBlocked(typed)) {
    throw new FeatureError(400, 'blocked', "That username can't be followed.")
  }
  await guardRate(userId)
  const key = FK.follows(userId)
  const lower = typed.toLowerCase()

  // Cheap checks before the Reddit lookup.
  const first = await readFollows(userId)
  const existing = first.list.find(f => f.name.toLowerCase() === lower)
  if (existing) {
    return {...(await buildList(req, userId, first)), changed: existing.name}
  }
  if (first.list.length >= FRIENDS_MAX) {
    throw new FeatureError(
      409,
      'blocked',
      `You can follow up to ${FRIENDS_MAX} players. Unfollow someone first.`,
    )
  }
  const name = await resolveUser(typed)

  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const rec = parseFollows(before)
    const dup = rec.list.find(f => f.name.toLowerCase() === lower)
    if (dup) return {...(await buildList(req, userId, rec)), changed: dup.name}
    if (rec.list.length >= FRIENDS_MAX) {
      throw new FeatureError(
        409,
        'blocked',
        `You can follow up to ${FRIENDS_MAX} players. Unfollow someone first.`,
      )
    }
    const next: StoredFollows = {
      list: [...rec.list, {name, at: Date.now()}],
    }
    if (!(await commit(key, before, JSON.stringify(next)))) continue
    return {...(await buildList(req, userId, next)), changed: name}
  }
  throw busy()
})

registerRoute('api/f/friends/unfollow', 'POST', async req => {
  const userId = requireUser(req, 'follow players')
  const typed = requireName(req.body.username)
  await guardRate(userId)
  const key = FK.follows(userId)
  const lower = typed.toLowerCase()
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const rec = parseFollows(before)
    const hit = rec.list.find(f => f.name.toLowerCase() === lower)
    // Unfollowing someone you do not follow is a no-op (double clicks, stale tabs).
    if (!hit) return {...(await buildList(req, userId, rec)), changed: typed}
    const next: StoredFollows = {
      list: rec.list.filter(f => f.name.toLowerCase() !== lower),
    }
    if (!(await commit(key, before, JSON.stringify(next)))) continue
    return {...(await buildList(req, userId, next)), changed: hit.name}
  }
  throw busy()
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  // buildToday records the finisher's score (from the core leaderboard) under their name.
  const follows = await readFollows(c.userId)
  if (follows.list.length > 0) await expireSafe(FK.follows(c.userId))
  const sorted = {list: sortFollows(follows.list)}
  const {today} = await buildToday(c.postDay, c.userId, c.username, sorted)
  const extras: FriendsExtras = {
    following: sorted.list.length,
    max: FRIENDS_MAX,
    today,
  }
  return extras
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const follows = await readFollows(c.userId)
  const sorted = {list: sortFollows(follows.list)}
  const finished = c.guess !== null && c.guess.status !== 'playing'
  const today = finished
    ? (await buildToday(c.postDay, c.userId, c.username, sorted)).today
    : null
  const extras: FriendsExtras = {
    following: sorted.list.length,
    max: FRIENDS_MAX,
    today,
  }
  return extras
})

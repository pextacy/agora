// Feature "realtime": live presence + finisher feed over one Devvit realtime channel per post.
//
// - onAnswerAccepted: records the answer time and publishes {t:'answer', counts} (coalesced to
//   at most one message per post every few seconds; clients resync via the heartbeat).
// - onFinish: records the finish time and publishes {t:'finish', who, found/tiles, counts}.
//   The username is left out when the player opted out of the feed or has none. The message
//   never carries a user id: only an opaque random per-day token (`self`), which the server
//   also hands the viewer in stateExtras so a client can skip its own finish.
// - stateExtras: channel name + current counts (read-only: rendering the state, e.g. from the
//   inline splash, never counts as presence); POST ping = heartbeat ("here now") + counts;
//   POST privacy = hide/show your name in the feed.
//
// Windowed counts use zsets (member userId, score epoch ms) pruned with zRemRangeByScore and read
// with zCard, so every read is bounded and every number is a real, deduplicated player count.
import {realtime, redis} from '@devvit/web/server'
import {
  isCounts,
  REALTIME_PING_MIN_SECONDS,
  REALTIME_PRESENCE_MS,
  REALTIME_WINDOW_MS,
  type RealtimeAnswerMsg,
  type RealtimeCounts,
  RealtimeEndpoint,
  type RealtimeFinishMsg,
  type RealtimePingRsp,
  type RealtimePrivacyRsp,
  type RealtimeState,
  realtimeChannel,
} from '../../shared/features/realtime.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  type FinishCtx,
  onAnswerAccepted,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = 'realtime'

/** Windowed zsets live a little longer than the window they count. */
const WINDOW_TTL_SECONDS = Math.ceil(REALTIME_WINDOW_MS / 1000) + 15 * 60
const PRESENCE_TTL_SECONDS = Math.ceil(REALTIME_PRESENCE_MS / 1000) + 5 * 60
/** At most one "answer" broadcast per post per this many ms. */
const ANSWER_COALESCE_MS = 3_000
/** Privacy toggles allowed per user per hour. */
const PRIVACY_PER_HOUR = 20

const RK = {
  /** zset: userId -> epoch ms of their latest answer to that day's prompt (pruned to the window). */
  answers: (day: number) => `agora:f:realtime:day:${day}:ans`,
  /** zset: userId -> epoch ms they finished that post's guess game (pruned to the window). */
  finishes: (day: number) => `agora:f:realtime:day:${day}:fin`,
  /** zset: userId -> epoch ms of their latest heartbeat on that post (pruned to presence window). */
  here: (day: number) => `agora:f:realtime:day:${day}:here`,
  /** string with short expiry: an answer broadcast for that post went out recently. */
  answerBroadcast: (day: number) => `agora:f:realtime:day:${day}:ansb`,
  /** string '1' with userDataTtlSeconds: the user hides their name in the finisher feed. */
  hidden: (userId: string) => `agora:f:realtime:hidden:${userId}`,
  /** string with expiry: heartbeat rate limit. */
  pingRl: (userId: string) => `agora:f:realtime:rl:ping:${userId}`,
  /** string: opaque random token for (day, user); identifies your own finish to your client only. */
  selfTok: (day: number, userId: string) =>
    `agora:f:realtime:day:${day}:tok:${userId}`,
  /** string with short expiry: JSON counts served to logged-out pings (no writes per request). */
  countsCache: (day: number) => `agora:f:realtime:day:${day}:cnt`,
  /** string counter with TTL: privacy toggle rate limit bucket. */
  privacyRl: (userId: string, hour: number) =>
    `agora:f:realtime:rl:priv:${userId}:${hour}`,
}

async function touch(
  key: string,
  member: string,
  now: number,
  ttl: number,
): Promise<void> {
  await redis.zAdd(key, {member, score: now})
  await redis.expire(key, ttl)
}

/** Drops entries older than `sinceMs` and returns how many remain. */
async function windowCount(key: string, sinceMs: number): Promise<number> {
  await redis.zRemRangeByScore(key, 0, sinceMs - 1)
  return await redis.zCard(key)
}

async function readCounts(
  postDay: number,
  live: boolean,
  now: number,
): Promise<RealtimeCounts> {
  const [answersLastHour, finishes, finishesLastHour, here] = await Promise.all(
    [
      live
        ? windowCount(RK.answers(postDay), now - REALTIME_WINDOW_MS)
        : Promise.resolve(null),
      redis.zCard(K.leaderboard(postDay)),
      windowCount(RK.finishes(postDay), now - REALTIME_WINDOW_MS),
      windowCount(RK.here(postDay), now - REALTIME_PRESENCE_MS).catch(
        (err: unknown) => {
          console.error('realtime: presence count failed', err)
          return null
        },
      ),
    ],
  )
  return {answersLastHour, finishes, finishesLastHour, here, at: now}
}

/** Logged-out pings share one cached read per post for this long. */
const COUNTS_CACHE_MS = 5_000

function randomToken(): string {
  let out = ''
  for (let i = 0; i < 4; i++) {
    out += Math.floor(Math.random() * 0x100000000)
      .toString(16)
      .padStart(8, '0')
  }
  return out
}

/** The viewer's opaque per-day token (created on first use). Never derived from the user id. */
async function selfToken(day: number, userId: string): Promise<string> {
  const key = RK.selfTok(day, userId)
  const existing = await redis.get(key)
  if (existing) return existing
  const tok = randomToken()
  const set = await redis.set(key, tok, {
    nx: true,
    expiration: new Date(Date.now() + userDataTtlSeconds * 1000),
  })
  if (set) return tok
  return (await redis.get(key)) ?? tok
}

/** Counts for logged-out callers: cached per post, so they cannot drive Redis writes. */
async function cachedCounts(
  postDay: number,
  live: boolean,
  now: number,
): Promise<RealtimeCounts> {
  const key = RK.countsCache(postDay)
  const raw = await redis.get(key)
  if (raw) {
    try {
      const v: unknown = JSON.parse(raw)
      if (isCounts(v)) return v
    } catch {
      // recompute
    }
  }
  const counts = await readCounts(postDay, live, now)
  await redis.set(key, JSON.stringify(counts), {
    expiration: new Date(now + COUNTS_CACHE_MS),
  })
  return counts
}

async function isHidden(userId: string): Promise<boolean> {
  return (await redis.get(RK.hidden(userId))) === '1'
}

async function publish(
  postDay: number,
  msg: RealtimeAnswerMsg | RealtimeFinishMsg,
): Promise<void> {
  try {
    await realtime.send(realtimeChannel(postDay), msg)
  } catch (err) {
    // Realtime is best-effort: clients resync from the heartbeat.
    console.error(`realtime: send on day ${postDay} failed`, err)
  }
}

// ------------------------------------------------------------------ hooks

onAnswerAccepted(ID, async c => {
  const now = Date.now()
  await touch(RK.answers(c.postDay), c.userId, now, WINDOW_TTL_SECONDS)
  // Coalesce bursts: the first answer in each window broadcasts; later ones ride the next message.
  const claimed = await redis.set(RK.answerBroadcast(c.postDay), '1', {
    nx: true,
    expiration: new Date(now + ANSWER_COALESCE_MS),
  })
  if (!claimed) return
  const counts = await readCounts(c.postDay, true, now)
  await publish(c.postDay, {t: 'answer', postDay: c.postDay, counts})
})

onFinish(ID, async (c: FinishCtx) => {
  const now = Date.now()
  await touch(RK.finishes(c.postDay), c.userId, now, WINDOW_TTL_SECONDS)
  const live = c.postDay === c.currentDay
  const [hidden, self, counts] = await Promise.all([
    isHidden(c.userId),
    selfToken(c.postDay, c.userId),
    readCounts(c.postDay, live, now),
  ])
  const msg: RealtimeFinishMsg = {
    t: 'finish',
    postDay: c.postDay,
    self,
    who: hidden ? null : (c.username ?? null),
    status: c.view.status === 'won' ? 'won' : 'lost',
    found: c.view.tiles.filter(t => t.found).length,
    tiles: c.view.tiles.length,
    seeded: c.view.seeded,
    counts,
  }
  await publish(c.postDay, msg)
  return undefined
})

onStateExtras(ID, async c => {
  const now = Date.now()
  const live = c.postDay === c.currentDay
  // Read-only: presence ("here now") is recorded only by the game view's heartbeat, so a
  // state load from the feed splash never counts someone as having the post open.
  const [counts, hidden, me] = await Promise.all([
    readCounts(c.postDay, live, now),
    c.userId ? isHidden(c.userId) : Promise.resolve(false),
    c.userId ? selfToken(c.postDay, c.userId) : Promise.resolve(null),
  ])
  const out: RealtimeState = {
    channel: realtimeChannel(c.postDay),
    postDay: c.postDay,
    live,
    hidden,
    signedIn: c.userId !== null,
    me,
    counts,
  }
  return out
})

// ------------------------------------------------------------------ routes

registerRoute(
  RealtimeEndpoint.Ping,
  'POST',
  async (req: FeatureReq): Promise<RealtimePingRsp> => {
    const now = Date.now()
    const live = req.postDay === req.currentDay
    if (req.userId) {
      const ok = await redis.set(RK.pingRl(req.userId), '1', {
        nx: true,
        expiration: new Date(now + REALTIME_PING_MIN_SECONDS * 1000),
      })
      if (!ok) {
        throw new FeatureError(
          429,
          'rate_limited',
          'Too many updates. Slow down a little.',
        )
      }
      await touch(RK.here(req.postDay), req.userId, now, PRESENCE_TTL_SECONDS)
      return {counts: await readCounts(req.postDay, live, now)}
    }
    return {counts: await cachedCounts(req.postDay, live, now)}
  },
)

registerRoute(
  RealtimeEndpoint.Privacy,
  'POST',
  async (req: FeatureReq): Promise<RealtimePrivacyRsp> => {
    if (!req.userId) {
      throw new FeatureError(
        401,
        'login_required',
        'Log in to change how you appear in the live feed.',
      )
    }
    const hidden = req.body.hidden
    if (typeof hidden !== 'boolean') {
      throw new FeatureError(400, 'empty', 'Expected hidden: true or false.')
    }
    const hour = Math.floor(Date.now() / 3_600_000)
    const rlKey = RK.privacyRl(req.userId, hour)
    const n = await redis.incrBy(rlKey, 1)
    await redis.expire(rlKey, 3600)
    if (n > PRIVACY_PER_HOUR) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many changes. Try again later.',
      )
    }
    const key = RK.hidden(req.userId)
    if (hidden) {
      await redis.set(key, '1')
      await redis.expire(key, userDataTtlSeconds)
    } else {
      await redis.del(key)
    }
    return {hidden}
  },
)

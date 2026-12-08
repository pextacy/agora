// Feature "cheers": live emoji cheers (👏 🔥 🏛️ 🫒) for everyone viewing a post.
//
// - POST send {kind, from?}: logged-in only; one cheer per user per CHEER_COOLDOWN_SECONDS
//   (atomic SET NX with expiry) and at most CHEERS_PER_DAY_MAX per user per post day. The cheer
//   is counted per post day (HINCRBY, atomic) and broadcast on the post's own realtime channel
//   (agora_cheers_<postDay>). The message never carries a user id or name: only the kind, the
//   fresh counts and the sender's random per-tab nonce (so their own tab can skip the echo).
// - GET counts: today's counts for the post (fallback while the socket is down).
// - stateExtras: channel, counts, the viewer's own cheers today and their remaining cooldown.
//
// Day counts are aggregate (no user data) and expire after COUNTS_TTL_SECONDS; per-user counts
// and rate-limit keys expire within userDataTtlSeconds. A failing broadcast is logged and the
// cheer still counts, so realtime trouble never breaks the game.
import {realtime, redis} from '@devvit/web/server'
import {
  CHEER_COOLDOWN_SECONDS,
  CHEER_KINDS,
  CHEERS_PER_DAY_MAX,
  type CheerCounts,
  type CheerKind,
  type CheerMsg,
  type CheerSendRsp,
  type CheersCountsRsp,
  CheersEndpoint,
  type CheersState,
  cheersChannel,
  emptyCheerCounts,
  isCheerKind,
  isCheerNonce,
} from '../../shared/features/cheers.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = 'cheers'
const COOLDOWN_MS = CHEER_COOLDOWN_SECONDS * 1000
/** Aggregate day counts are kept this long (a month of archive browsing). */
export const COUNTS_TTL_SECONDS = 30 * 24 * 60 * 60

export const CK = {
  /** hash kind -> count: cheers sent on that post day. */
  counts: (day: number) => `agora:f:cheers:day:${day}:n`,
  /** hash userId -> count: cheers each user sent on that post day (userDataTtlSeconds). */
  users: (day: number) => `agora:f:cheers:day:${day}:u`,
  /** string epoch ms of the user's last cheer, expiring after the cooldown. */
  cooldown: (userId: string) => `agora:f:cheers:rl:${userId}`,
}

// ------------------------------------------------------------------ pure helpers

/** Counts from a raw hash; unknown fields and garbage are ignored. */
export function parseCounts(
  raw: Record<string, string> | null | undefined,
): CheerCounts {
  const out = emptyCheerCounts()
  for (const k of CHEER_KINDS) {
    out[k] = toPosInt(raw?.[k])
    out.total += out[k]
  }
  return out
}

/** Milliseconds left on a cooldown started at `startedRaw` (epoch ms string), clamped. */
export function cooldownLeft(
  startedRaw: string | null | undefined,
  now: number,
): number {
  if (!startedRaw) return 0
  const started = Number(startedRaw)
  // Unknown value but the key exists: assume a full cooldown (never less than the truth).
  if (!Number.isFinite(started)) return COOLDOWN_MS
  return Math.max(0, Math.min(COOLDOWN_MS, started + COOLDOWN_MS - now))
}

/** Validates a send body; throws FeatureError(400) on a bad kind. */
export function parseSendBody(body: Record<string, unknown>): {
  kind: CheerKind
  from: string
} {
  const kind = body.kind
  if (!isCheerKind(kind)) {
    throw new FeatureError(
      400,
      'empty',
      `Pick a cheer: ${CHEER_KINDS.join(', ')}.`,
    )
  }
  // The nonce is optional and only echoed back; anything malformed is dropped, never stored.
  const from = isCheerNonce(body.from) ? body.from : ''
  return {kind, from}
}

/** A post day that can take cheers: a real day no later than today. */
export function cheerableDay(postDay: number, currentDay: number): boolean {
  return Number.isInteger(postDay) && postDay >= 1 && postDay <= currentDay
}

// ------------------------------------------------------------------ redis

async function readCounts(day: number): Promise<CheerCounts> {
  return parseCounts(await redis.hGetAll(CK.counts(day)))
}

async function readMine(day: number, userId: string): Promise<number> {
  return toPosInt(await redis.hGet(CK.users(day), userId))
}

async function readCooldown(userId: string, now: number): Promise<number> {
  return cooldownLeft(await redis.get(CK.cooldown(userId)), now)
}

async function broadcast(day: number, msg: CheerMsg): Promise<boolean> {
  try {
    await realtime.send(cheersChannel(day), msg)
    return true
  } catch (err) {
    // Best-effort: other viewers resync counts from state / the counts endpoint.
    console.error(`cheers: send on day ${day} failed`, err)
    return false
  }
}

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  const now = Date.now()
  const [counts, mine, cooldownMs] = await Promise.all([
    readCounts(c.postDay),
    c.userId ? readMine(c.postDay, c.userId) : Promise.resolve(0),
    c.userId ? readCooldown(c.userId, now) : Promise.resolve(0),
  ])
  const out: CheersState = {
    channel: cheersChannel(c.postDay),
    postDay: c.postDay,
    counts,
    signedIn: c.userId !== null,
    mine,
    cooldownMs,
  }
  return out
})

// ------------------------------------------------------------------ routes

registerRoute(
  CheersEndpoint.Send,
  'POST',
  async (req: FeatureReq): Promise<CheerSendRsp> => {
    const userId = req.userId
    if (!userId) {
      throw new FeatureError(401, 'login_required', 'Log in to send cheers.')
    }
    const {kind, from} = parseSendBody(req.body)
    const day = req.postDay
    if (!cheerableDay(day, req.currentDay)) {
      throw new FeatureError(404, 'not_found', 'This post cannot take cheers.')
    }
    const now = Date.now()
    // Atomic per-user rate limit: only one SET NX wins per cooldown window.
    const claimed = await redis.set(CK.cooldown(userId), String(now), {
      nx: true,
      expiration: new Date(now + COOLDOWN_MS),
    })
    if (!claimed) {
      const left = await readCooldown(userId, now)
      const secs = Math.max(1, Math.ceil(left / 1000))
      throw new FeatureError(
        429,
        'rate_limited',
        `Easy there, one cheer every ${CHEER_COOLDOWN_SECONDS} seconds (${secs}s left).`,
      )
    }
    // Serialised per user by the cooldown above, so read-then-increment cannot overshoot.
    if ((await readMine(day, userId)) >= CHEERS_PER_DAY_MAX) {
      throw new FeatureError(
        429,
        'rate_limited',
        'You have cheered plenty today. Come back tomorrow.',
      )
    }
    const usersKey = CK.users(day)
    const countsKey = CK.counts(day)
    const [mine] = await Promise.all([
      redis.hIncrBy(usersKey, userId, 1),
      redis.hIncrBy(countsKey, kind, 1),
    ])
    await Promise.all([
      redis.expire(usersKey, userDataTtlSeconds),
      redis.expire(countsKey, COUNTS_TTL_SECONDS),
    ])
    const counts = await readCounts(day)
    const delivered = await broadcast(day, {
      t: 'cheer',
      postDay: day,
      kind,
      from,
      counts,
      at: now,
    })
    return {
      kind,
      counts,
      mine,
      cooldownMs: COOLDOWN_MS,
      delivered,
    }
  },
)

registerRoute(
  CheersEndpoint.Counts,
  'GET',
  async (req: FeatureReq): Promise<CheersCountsRsp> => {
    // Read-only and cheap (one HGETALL of four fields): open to logged-out viewers.
    return {postDay: req.postDay, counts: await readCounts(req.postDay)}
  },
)

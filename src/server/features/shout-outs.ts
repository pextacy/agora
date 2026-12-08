// Feature "shout-outs": preset kudos sent to a player on today's leaderboard. The recipient is
// resolved server-side from the leaderboard's own name map (so only players who finished today's
// board can be picked and hidden players never can), each sender may shout once per recipient
// per day and SHOUTS_PER_DAY in total. Recipients get an inbox item and a daily tally.
// Also exports findOnBoard(), reused by rival-target.
import {redis} from '@devvit/web/server'
import {parseUsername} from '../../shared/features/friends.ts'
import {
  emptyTally,
  isShoutKind,
  SHOUT_BOARD_SIZE,
  SHOUT_KINDS,
  SHOUT_LABEL,
  SHOUT_OUTS_ID,
  SHOUTS_PER_DAY,
  type ShoutBoardRsp,
  type ShoutKind,
  ShoutOutsEndpoint,
  type ShoutOutsExtras,
  type ShoutSendRsp,
  type ShoutTally,
} from '../../shared/features/shout-outs.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
  runLeaderboardHide,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {getLeaderboard} from '../scores.ts'
import {pushInbox} from './inbox.ts'

const ID = SHOUT_OUTS_ID
/** Sends per user per minute. */
const SENDS_PER_MINUTE = 10
/** Board reads per user per minute. */
const READS_PER_MINUTE = 30
/** Inbox items one recipient gets from shout-outs per day (the tally still counts the rest). */
const INBOX_PER_DAY = 30
/** Per-day keys outlive the day by a margin, then expire. */
const DAY_KEY_TTL_SECONDS = 3 * 24 * 60 * 60

export const SK = {
  /** hash: lower-case recipient name -> kind, what `userId` sent on `day`. */
  sent: (day: number, userId: string) =>
    `agora:f:shout-outs:sent:${day}:${userId}`,
  /** hash: kind -> count and 'total', what `userId` received on `day`. */
  recv: (day: number, userId: string) =>
    `agora:f:shout-outs:recv:${day}:${userId}`,
  rate: (kind: 'send' | 'read', userId: string, minute: number) =>
    `agora:f:shout-outs:rl:${kind}:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ helpers

export function parseTally(
  raw: Record<string, string> | undefined,
): ShoutTally {
  const t = emptyTally()
  for (const k of SHOUT_KINDS) {
    const n = Number.parseInt(raw?.[k] ?? '0', 10)
    t[k] = Number.isFinite(n) && n > 0 ? n : 0
  }
  t.total = SHOUT_KINDS.reduce((s, k) => s + t[k], 0)
  return t
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`shout-outs: expire ${key} failed`, err)
  }
}

/**
 * The player called `name` (any case) on the leaderboard of `postDay`, or null when they did not
 * finish that board or are hidden from it. The name comes back as stored by the core.
 */
export async function findOnBoard(
  postDay: number,
  name: string,
): Promise<{userId: string; username: string; score: number} | null> {
  const want = name.toLowerCase()
  const names = (await redis.hGetAll(K.lbNames(postDay))) ?? {}
  let hit: [string, string] | null = null
  for (const [uid, n] of Object.entries(names)) {
    if (typeof n === 'string' && n.toLowerCase() === want) {
      hit = [uid, n]
      break
    }
  }
  if (!hit) return null
  const [userId, username] = hit
  const score = await redis.zScore(K.leaderboard(postDay), userId)
  if (score === undefined || score === null) return null
  if ((await runLeaderboardHide([userId])).has(userId)) return null
  return {userId, username, score}
}

/** Like findOnBoard for many names with one read of the post's name map. */
export async function findManyOnBoard(
  postDay: number,
  names: readonly string[],
): Promise<{userId: string; username: string; score: number}[]> {
  const want = new Set(names.map(n => n.toLowerCase()))
  if (want.size === 0) return []
  const all = (await redis.hGetAll(K.lbNames(postDay))) ?? {}
  const hits = Object.entries(all).filter(
    ([, n]) => typeof n === 'string' && want.has(n.toLowerCase()),
  )
  if (hits.length === 0) return []
  const [scores, hidden] = await Promise.all([
    Promise.all(hits.map(([uid]) => redis.zScore(K.leaderboard(postDay), uid))),
    runLeaderboardHide(hits.map(([uid]) => uid)),
  ])
  const out: {userId: string; username: string; score: number}[] = []
  hits.forEach(([userId, username], i) => {
    const score = scores[i]
    if (score === undefined || score === null || hidden.has(userId)) return
    out.push({userId, username, score})
  })
  return out
}

async function rateLimited(
  kind: 'send' | 'read',
  userId: string,
): Promise<boolean> {
  const key = SK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  return n > (kind === 'send' ? SENDS_PER_MINUTE : READS_PER_MINUTE)
}

async function guard(req: FeatureReq, kind: 'send' | 'read'): Promise<string> {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', 'Log in to send shout-outs.')
  }
  if (await rateLimited(kind, req.userId)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  return req.userId
}

async function receivedOn(day: number, userId: string): Promise<ShoutTally> {
  return parseTally(await redis.hGetAll(SK.recv(day, userId)))
}

// ------------------------------------------------------------------ routes

registerRoute(ShoutOutsEndpoint.Board, 'GET', async req => {
  const userId = await guard(req, 'read')
  const day = req.currentDay
  const [lb, sent, received] = await Promise.all([
    getLeaderboard(day, userId, SHOUT_BOARD_SIZE),
    redis.hGetAll(SK.sent(day, userId)),
    receivedOn(day, userId),
  ])
  const sentMap = sent ?? {}
  const me = req.username?.toLowerCase() ?? null
  const rsp: ShoutBoardRsp = {
    day,
    players: lb.entries.map(e => {
      const s = sentMap[e.username.toLowerCase()]
      return {
        rank: e.rank,
        username: e.username,
        score: e.score,
        you: me !== null && e.username.toLowerCase() === me,
        sent: isShoutKind(s) ? s : null,
      }
    }),
    sentToday: Object.keys(sentMap).length,
    limit: SHOUTS_PER_DAY,
    received,
  }
  return rsp
})

registerRoute(ShoutOutsEndpoint.Send, 'POST', async req => {
  const userId = await guard(req, 'send')
  const kind = req.body.kind
  if (!isShoutKind(kind)) {
    throw new FeatureError(400, 'empty', 'Pick a shout-out to send.')
  }
  const to = parseUsername(req.body.to)
  if (!to) {
    throw new FeatureError(400, 'empty', 'Pick a player to send it to.')
  }
  const day = req.currentDay
  const target = await findOnBoard(day, to)
  if (!target) {
    throw new FeatureError(
      404,
      'not_found',
      `u/${to} is not on today’s leaderboard.`,
    )
  }
  if (target.userId === userId) {
    throw new FeatureError(
      400,
      'blocked',
      'You cannot send a shout-out to yourself.',
    )
  }
  const sentKey = SK.sent(day, userId)
  if ((await redis.hLen(sentKey)) >= SHOUTS_PER_DAY) {
    throw new FeatureError(
      429,
      'rate_limited',
      `You have sent all ${SHOUTS_PER_DAY} shout-outs for today.`,
    )
  }
  const lower = target.username.toLowerCase()
  if ((await redis.hSetNX(sentKey, lower, kind)) !== 1) {
    throw new FeatureError(
      409,
      'already_answered',
      `You already sent u/${target.username} a shout-out today.`,
    )
  }
  await expireSafe(sentKey, DAY_KEY_TTL_SECONDS)
  const sentToday = await redis.hLen(sentKey)
  if (sentToday > SHOUTS_PER_DAY) {
    // Lost a race with another send: give the slot back.
    await redis.hDel(sentKey, [lower])
    throw new FeatureError(
      429,
      'rate_limited',
      `You have sent all ${SHOUTS_PER_DAY} shout-outs for today.`,
    )
  }
  const recvKey = SK.recv(day, target.userId)
  await redis.hIncrBy(recvKey, kind, 1)
  const total = await redis.hIncrBy(recvKey, 'total', 1)
  await expireSafe(recvKey, DAY_KEY_TTL_SECONDS)
  if (total <= INBOX_PER_DAY) {
    await pushInbox(target.userId, {
      kind: 'shout-out',
      from: req.username,
      text: SHOUT_LABEL[kind as ShoutKind],
      n: null,
    })
  }
  const rsp: ShoutSendRsp = {to: target.username, kind, sentToday}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) {
    const out: ShoutOutsExtras = {loggedIn: false, received: emptyTally()}
    return out
  }
  const out: ShoutOutsExtras = {
    loggedIn: true,
    received: await receivedOn(c.currentDay, c.userId),
  }
  return out
})

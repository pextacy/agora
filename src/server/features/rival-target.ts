// Feature "rival-target": a player picks someone who already finished the viewed board as a
// target. Only that player's final leaderboard score is ever returned (it is public anyway);
// the pick is stored per player per post day. Friends come from the friends feature's own
// follow list and are offered only when they are on this board's leaderboard.
import {redis} from '@devvit/web/server'
import {parseUsername} from '../../shared/features/friends.ts'
import {
  RIVAL_OPTIONS_MAX,
  RIVAL_TARGET_ID,
  type RivalOption,
  type RivalOptionsRsp,
  RivalTargetEndpoint,
  type RivalTargetExtras,
  type RivalTargetRsp,
  type RivalView,
} from '../../shared/features/rival-target.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
  runLeaderboardHide,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {getLeaderboard} from '../scores.ts'
import {FK as FRIENDS_KEYS, parseFollows} from './friends.ts'
import {findManyOnBoard, findOnBoard} from './shout-outs.ts'

const ID = RIVAL_TARGET_ID
const REQS_PER_MINUTE = 20
/** A pick is only useful while the board is played; keep it a couple of days. */
const PICK_TTL_SECONDS = 3 * 24 * 60 * 60

export const RK = {
  /** string: JSON StoredPick of `userId` for the board of `postDay`. */
  pick: (postDay: number, userId: string) =>
    `agora:f:rival-target:pick:${postDay}:${userId}`,
  rate: (userId: string, minute: number) =>
    `agora:f:rival-target:rl:${userId}:${minute}`,
} as const

/** Target as stored: their user id (server only) and display name. */
export type StoredPick = {u: string; n: string}

export function parsePick(raw: string | null | undefined): StoredPick | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredPick> | null
    if (!v || typeof v.u !== 'string' || !v.u || typeof v.n !== 'string') {
      return null
    }
    return {u: v.u, n: v.n}
  } catch {
    return null
  }
}

/** Current target view: null when the pick is gone, or its player is no longer listed. */
async function readTarget(
  postDay: number,
  userId: string,
): Promise<RivalView | null> {
  const pick = parsePick(await redis.get(RK.pick(postDay, userId)))
  if (!pick) return null
  const score = await redis.zScore(K.leaderboard(postDay), pick.u)
  if (score === undefined || score === null) return null
  if ((await runLeaderboardHide([pick.u])).has(pick.u)) return null
  return {username: pick.n, score}
}

async function guard(req: FeatureReq): Promise<string> {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', 'Log in to pick a rival.')
  }
  const key = RK.rate(req.userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > REQS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  return req.userId
}

/** Friends of `userId` who finished the board of `postDay`, with their scores. */
async function friendOptions(
  postDay: number,
  userId: string,
): Promise<RivalView[]> {
  try {
    const follows = parseFollows(
      await redis.get(FRIENDS_KEYS.follows(userId)),
    ).list
    if (follows.length === 0) return []
    const found = await findManyOnBoard(
      postDay,
      follows.map(f => f.name),
    )
    return found
      .filter(f => f.userId !== userId)
      .map(f => ({username: f.username, score: f.score}))
  } catch (err) {
    console.error('rival-target: reading friends failed', err)
    return []
  }
}

// ------------------------------------------------------------------ routes

registerRoute(RivalTargetEndpoint.Options, 'GET', async req => {
  const userId = await guard(req)
  const [lb, friends, target] = await Promise.all([
    getLeaderboard(req.postDay, userId, RIVAL_OPTIONS_MAX + 1),
    friendOptions(req.postDay, userId),
    readTarget(req.postDay, userId),
  ])
  const me = req.username?.toLowerCase() ?? null
  const friendNames = new Set(friends.map(f => f.username.toLowerCase()))
  const seen = new Set<string>()
  const options: RivalOption[] = []
  for (const f of friends) {
    seen.add(f.username.toLowerCase())
    options.push({...f, friend: true})
  }
  for (const e of lb.entries) {
    const lower = e.username.toLowerCase()
    if (lower === me || seen.has(lower) || e.username === '[deleted]') continue
    seen.add(lower)
    options.push({
      username: e.username,
      score: e.score,
      friend: friendNames.has(lower),
    })
  }
  const rsp: RivalOptionsRsp = {
    day: req.postDay,
    options: options.slice(0, RIVAL_OPTIONS_MAX + friends.length),
    target,
  }
  return rsp
})

registerRoute(RivalTargetEndpoint.Set, 'POST', async req => {
  const userId = await guard(req)
  const name = parseUsername(req.body.username)
  if (!name) throw new FeatureError(400, 'empty', 'Pick a player first.')
  const found = await findOnBoard(req.postDay, name)
  if (!found) {
    throw new FeatureError(
      404,
      'not_found',
      `u/${name} has not finished this board yet.`,
    )
  }
  if (found.userId === userId) {
    throw new FeatureError(400, 'blocked', 'Pick someone other than yourself.')
  }
  const pick: StoredPick = {u: found.userId, n: found.username}
  await redis.set(RK.pick(req.postDay, userId), JSON.stringify(pick))
  await redis.expire(RK.pick(req.postDay, userId), PICK_TTL_SECONDS)
  const rsp: RivalTargetRsp = {
    target: {username: found.username, score: found.score},
  }
  return rsp
})

registerRoute(RivalTargetEndpoint.Clear, 'POST', async req => {
  const userId = await guard(req)
  await redis.del(RK.pick(req.postDay, userId))
  const rsp: RivalTargetRsp = {target: null}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId || !c.board) return undefined
  const out: RivalTargetExtras = {target: await readTarget(c.postDay, c.userId)}
  return out
})

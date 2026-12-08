// Feature "player-lookup": moderators look up a player by username and get their game record for
// the last LOOKUP_WINDOW_DAYS days: finished games and scores (core leaderboards), streak, how
// many tiles they reported (reports feature), anti-cheat flags and both kinds of ban. Raw answers
// are never read. Usernames map to user ids through a small index this feature keeps from its own
// finish/answer hooks (user data, TTL userDataTtlSeconds), with Reddit's user API as a fallback.
// Mods only, rate-limited.
import {reddit, redis} from '@devvit/web/server'
import {
  LOOKUP_INPUT_MAX,
  LOOKUP_RECENT_MAX,
  LOOKUP_WINDOW_DAYS,
  type LookupBan,
  type LookupFlag,
  type LookupGame,
  PLAYER_LOOKUP_ID,
  PlayerLookupEndpoint,
  type PlayerLookupExtras,
  type PlayerLookupRsp,
  parseLookupName,
} from '../../shared/features/player-lookup.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onAnswerAccepted,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {isModerator} from '../perm.ts'
import {getStreak} from '../scores.ts'
import {ACK, toFlagView} from './anti-cheat.ts'
import {isAnswerBanned, MK} from './mod-dashboard.ts'
import {RK} from './reports.ts'

const P = `agora:f:${PLAYER_LOOKUP_ID}`
/** Lookups per moderator per minute. */
export const LOOKUPS_PER_MINUTE = 20
const USER_ID_RE = /^t2_[a-z0-9]{1,24}$/i

export const PLK = {
  /** string: lowercase username -> user id. TTL userDataTtlSeconds, refreshed on play. */
  id: (lower: string) => `${P}:id:${lower}`,
  /** string counter with TTL: per-minute bucket. */
  rate: (userId: string, minute: number) => `${P}:rl:${userId}:${minute}`,
} as const

// Keys owned by other features, read-only here.
/** Hash with `${userId}|#` -> tiles that user reported on that board. */
export const reportsByKey = RK.by
/** JSON ban record, expires with the ban. */
export const answerBanKey = MK.banByName

// ------------------------------------------------------------------ pure helpers

/** Post days in the window, newest first. */
export function windowDays(currentDay: number): number[] {
  const out: number[] = []
  for (let d = currentDay; d >= 1 && d > currentDay - LOOKUP_WINDOW_DAYS; d--)
    out.push(d)
  return out
}

/** A stored ban record (either feature's shape) -> view, null if malformed or lapsed. */
export function parseBan(
  raw: string | null | undefined,
  now: number,
): LookupBan | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null
    if (!v || typeof v.until !== 'number' || v.until <= now) return null
    return {
      until: v.until,
      reason: typeof v.reason === 'string' ? v.reason.slice(0, 200) : '',
      by: typeof v.by === 'string' ? v.by.slice(0, 32) : '',
    }
  } catch {
    return null
  }
}

/** Builds the game part of the record from per-day leaderboard scores (null = not played). */
export function summariseGames(
  days: readonly number[],
  scores: readonly (number | null | undefined)[],
): {daysPlayed: number; recent: LookupGame[]; bestScore: number | null} {
  const games: LookupGame[] = []
  days.forEach((postDay, i) => {
    const s = scores[i]
    if (typeof s === 'number' && Number.isFinite(s))
      games.push({postDay, score: s})
  })
  return {
    daysPlayed: games.length,
    recent: games.slice(0, LOOKUP_RECENT_MAX),
    bestScore: games.length ? Math.max(...games.map(g => g.score)) : null,
  }
}

// ------------------------------------------------------------------ redis helpers

async function remember(
  userId: string,
  username: string | null,
): Promise<void> {
  const name = parseLookupName(username)
  if (!name || !USER_ID_RE.test(userId)) return
  const key = PLK.id(name.toLowerCase())
  await redis.set(key, userId)
  await redis.expire(key, userDataTtlSeconds)
}

/** User id for a username: own index first, then Reddit. null when unknown. */
export async function resolveUserId(name: string): Promise<string | null> {
  const known = await redis.get(PLK.id(name.toLowerCase()))
  if (known && USER_ID_RE.test(known)) return known
  try {
    const user = await reddit.getUserByUsername(name)
    return user?.id && USER_ID_RE.test(user.id) ? user.id : null
  } catch (err) {
    console.error('player-lookup: user lookup failed', err)
    return null
  }
}

export async function buildRecord(
  name: string,
  userId: string | null,
  currentDay: number,
  now: number,
): Promise<PlayerLookupRsp> {
  const days = windowDays(currentDay)
  const lower = name.toLowerCase()
  const [
    scores,
    reportCounts,
    flagHashes,
    streak,
    banned,
    answerBanRaw,
    lbBanRaw,
  ] = await Promise.all([
    userId
      ? Promise.all(days.map(d => redis.zScore(K.leaderboard(d), userId)))
      : Promise.resolve([]),
    userId
      ? Promise.all(
          days.map(d => redis.hGet(reportsByKey(d - 1), `${userId}|#`)),
        )
      : Promise.resolve([]),
    userId
      ? Promise.all(days.map(d => redis.hGetAll(ACK.flag(d, userId))))
      : Promise.resolve([]),
    userId ? getStreak(userId, currentDay) : Promise.resolve(null),
    isAnswerBanned(userId, name),
    redis.get(answerBanKey(lower)),
    userId ? redis.get(ACK.ban(userId)) : Promise.resolve(undefined),
  ])
  const games = summariseGames(days, scores)
  let tiles = 0
  let boards = 0
  for (const raw of reportCounts) {
    const n = Number.parseInt(raw ?? '', 10)
    if (Number.isFinite(n) && n > 0) {
      tiles += n
      boards++
    }
  }
  const flags: LookupFlag[] = []
  days.forEach((d, i) => {
    const h = flagHashes[i]
    if (!userId || !h || Object.keys(h).length === 0) return
    const v = toFlagView(d, userId, h, false)
    if (v)
      flags.push({
        postDay: d,
        status: v.status,
        reasons: v.reasons.map(r => r.detail),
      })
  })
  // Banned by id under another record shape: still report the ban, without details.
  const answerBan =
    parseBan(answerBanRaw, now) ??
    (banned ? {until: 0, reason: '', by: ''} : null)
  return {
    username: name,
    windowDays: LOOKUP_WINDOW_DAYS,
    ...games,
    streak:
      streak && (streak.best > 0 || streak.current > 0)
        ? {current: streak.current, best: streak.best}
        : null,
    reports: {tiles, boards},
    flags,
    answerBan,
    leaderboardBan: parseBan(lbBanRaw, now),
  }
}

// ------------------------------------------------------------------ routes

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username)
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can look up players.',
    )
  const key = PLK.rate(req.userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > LOOKUPS_PER_MINUTE)
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many lookups. Try again in a minute.',
    )
  return req.userId
}

registerRoute(PlayerLookupEndpoint.Lookup, 'GET', async req => {
  await requireMod(req)
  const raw = req.query.get('username') ?? ''
  if (!raw.trim())
    throw new FeatureError(400, 'empty', 'Type a username first.')
  if (raw.length > LOOKUP_INPUT_MAX)
    throw new FeatureError(400, 'too_long', 'That username is too long.')
  const name = parseLookupName(raw)
  if (!name)
    throw new FeatureError(
      400,
      'empty',
      'That is not a Reddit username (3 to 20 letters, digits, _ or -).',
    )
  const userId = await resolveUserId(name)
  const rec = await buildRecord(name, userId, req.currentDay, Date.now())
  const empty =
    rec.daysPlayed === 0 &&
    !rec.streak &&
    rec.reports.tiles === 0 &&
    rec.flags.length === 0 &&
    !rec.answerBan &&
    !rec.leaderboardBan
  if (empty)
    throw new FeatureError(
      404,
      'not_found',
      `No Agora record for u/${name} in the last ${LOOKUP_WINDOW_DAYS} days.`,
    )
  return rec
})

// ------------------------------------------------------------------ hooks

onFinish(PLAYER_LOOKUP_ID, async c => {
  await remember(c.userId, c.username)
  return undefined
})

onAnswerAccepted(PLAYER_LOOKUP_ID, async c => {
  await remember(c.userId, c.username)
})

onStateExtras(PLAYER_LOOKUP_ID, async c => {
  if (!c.userId || !(await c.isMod())) return undefined
  const out: PlayerLookupExtras = {isMod: true}
  return out
})

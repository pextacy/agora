// Feature "teams": four Greek tribes (Athena, Ares, Apollo, Poseidon). Every player is assigned a
// tribe per ISO week by a deterministic hash of their user id (shared/features/teams.ts), so no
// assignment is stored. Each finished game (today's or yesterday's post, once per post) adds its
// final, server-computed score to the tribe's weekly total. StateRsp.extras.teams carries the
// player's tribe, this week's standings and last week's winner; GET api/f/teams/standings adds
// each tribe's top contributors for the hub panel.
import {redis} from '@devvit/web/server'
import {
  isoWeekId,
  isoWeekStart,
  rankStandings,
  TEAM_IDS,
  type TeamContributor,
  type TeamId,
  type TeamStanding,
  TeamsEndpoint,
  type TeamsExtras,
  type TeamsFinishExtras,
  type TeamsLastWeek,
  type TeamsStandingsRsp,
  type TeamsYou,
  teamFor,
  WEEK_MS,
  weekLabel,
} from '../../shared/features/teams.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  type FinishCtx,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = 'teams'
/** Days after a post's day during which finishing it still counts for the tribe (straddling the rollover). */
export const CREDIT_GRACE_DAYS = 1
/** Upper bound on the points one game can add (defence against a bad score adjuster). */
export const MAX_POINTS_PER_GAME = 1000
/** Contributors listed per tribe in the standings panel. */
export const TOP_PER_TEAM = 3
/** Standings reads allowed per user per minute. */
const READS_PER_MINUTE = 30
/** Team totals are aggregate (no user data): keep 8 weeks so "last week" always resolves. */
const TEAM_TOTALS_TTL_SECONDS = 8 * 7 * 24 * 60 * 60
/** Per-user weekly data: never longer than the user-data limit, and never shorter than two weeks. */
const USER_WEEK_TTL_SECONDS = Math.min(userDataTtlSeconds, 15 * 24 * 60 * 60)
/** Once-per-post credit marker: long enough to outlive the credit window. */
const CREDIT_MARK_TTL_SECONDS = 4 * 24 * 60 * 60

export const TK = {
  /** zset: team -> points this ISO week. TTL TEAM_TOTALS_TTL_SECONDS. */
  points: (week: string) => `agora:f:teams:wk:${week}:pts`,
  /** zset: team -> distinct players who finished a game this week. TTL TEAM_TOTALS_TTL_SECONDS. */
  players: (week: string) => `agora:f:teams:wk:${week}:players`,
  /** zset: userId -> points the player added to `team` this week. TTL USER_WEEK_TTL_SECONDS. */
  top: (week: string, team: TeamId) => `agora:f:teams:wk:${week}:top:${team}`,
  /** hash: userId -> games credited this week. TTL USER_WEEK_TTL_SECONDS. */
  games: (week: string) => `agora:f:teams:wk:${week}:games`,
  /** hash: userId -> username for this week's contributors. TTL USER_WEEK_TTL_SECONDS. */
  names: (week: string) => `agora:f:teams:wk:${week}:names`,
  /** string: set NX when the finish on `postDay` by `userId` was credited (idempotency). */
  credited: (postDay: number, userId: string) =>
    `agora:f:teams:done:${postDay}:${userId}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:teams:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ helpers

/** Points a finished game adds: the final score, made a whole number in [0, MAX_POINTS_PER_GAME]. */
export function pointsForScore(score: number): number {
  if (!Number.isFinite(score)) return 0
  return Math.max(0, Math.min(MAX_POINTS_PER_GAME, Math.round(score)))
}

/** True while a finish on the post of `postDay` still counts for the tribes. */
export function isCreditable(postDay: number, currentDay: number): boolean {
  return (
    Number.isInteger(postDay) &&
    Number.isInteger(currentDay) &&
    postDay >= currentDay - CREDIT_GRACE_DAYS &&
    postDay <= currentDay
  )
}

function toNum(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`teams: expire ${key} failed`, err)
  }
}

/** Score of each tribe in a team-keyed zset (0 for tribes not present). */
async function teamScores(key: string): Promise<Record<TeamId, number>> {
  const out = {athena: 0, ares: 0, apollo: 0, poseidon: 0}
  const rows = await redis.zRange(key, 0, -1, {by: 'rank'})
  for (const r of rows) {
    if ((TEAM_IDS as readonly string[]).includes(r.member)) {
      out[r.member as TeamId] = Math.max(0, toNum(r.score))
    }
  }
  return out
}

/** All four tribes' standings for `week`, best first. */
export async function readStandings(week: string): Promise<TeamStanding[]> {
  const [points, players] = await Promise.all([
    teamScores(TK.points(week)),
    teamScores(TK.players(week)),
  ])
  return rankStandings(
    TEAM_IDS.map(team => ({
      team,
      points: points[team],
      players: players[team],
    })),
  )
}

/** Winner(s) of the ISO week before the one containing `now`; null when nobody scored. */
export async function readLastWeek(now: number): Promise<TeamsLastWeek | null> {
  const prev = isoWeekStart(now) - WEEK_MS
  const week = isoWeekId(prev)
  const standings = await readStandings(week)
  const best = standings[0]?.points ?? 0
  if (best <= 0 && standings.every(s => s.players === 0)) return null
  return {
    week,
    label: weekLabel(prev),
    winners:
      best > 0 ? standings.filter(s => s.rank === 1).map(s => s.team) : [],
    points: best,
  }
}

async function readYou(userId: string, week: string): Promise<TeamsYou> {
  const team = teamFor(userId, week)
  const [points, games] = await Promise.all([
    redis.zScore(TK.top(week, team), userId),
    redis.hGet(TK.games(week), userId),
  ])
  return {team, points: toNum(points), games: toNum(games)}
}

/** The StateRsp.extras.teams payload for `userId` (null = logged out) at `now`. */
export async function buildExtras(
  userId: string | null,
  now: number,
): Promise<TeamsExtras> {
  const week = isoWeekId(now)
  const [standings, lastWeek, you] = await Promise.all([
    readStandings(week),
    readLastWeek(now),
    userId ? readYou(userId, week) : Promise.resolve(null),
  ])
  return {
    week,
    label: weekLabel(now),
    endsAt: isoWeekStart(now) + WEEK_MS,
    you,
    standings,
    lastWeek,
  }
}

async function topContributors(
  week: string,
  team: TeamId,
): Promise<TeamContributor[]> {
  const rows = await redis.zRange(TK.top(week, team), 0, TOP_PER_TEAM - 1, {
    by: 'rank',
    reverse: true,
  })
  const out: TeamContributor[] = []
  for (const r of rows) {
    const points = toNum(r.score)
    if (points <= 0) continue
    const name = await redis.hGet(TK.names(week), r.member)
    out.push({username: name || 'a player', points})
  }
  return out
}

/**
 * Credits one finished game to the player's tribe for the week containing `now`. Idempotent
 * per (post, player) via a SET NX marker; totals use atomic increments, so concurrent finishes
 * from many players never lose points.
 */
export async function creditFinish(
  c: Pick<
    FinishCtx,
    'postDay' | 'currentDay' | 'userId' | 'username' | 'score'
  >,
  now: number,
): Promise<TeamsFinishExtras> {
  const week = isoWeekId(now)
  const team = teamFor(c.userId, week)
  const result = async (
    added: number,
    skipped: TeamsFinishExtras['skipped'],
  ): Promise<TeamsFinishExtras> => {
    const [totals, you] = await Promise.all([
      teamScores(TK.points(week)),
      readYou(c.userId, week),
    ])
    return {
      team,
      week,
      added,
      skipped,
      teamPoints: totals[team],
      yourPoints: you.points,
    }
  }
  if (!isCreditable(c.postDay, c.currentDay)) return result(0, 'old_post')
  const fresh = await redis.set(TK.credited(c.postDay, c.userId), week, {
    nx: true,
    expiration: new Date(now + CREDIT_MARK_TTL_SECONDS * 1000),
  })
  if (!fresh) return result(0, 'duplicate')

  const added = pointsForScore(c.score)
  const ptsKey = TK.points(week)
  const playersKey = TK.players(week)
  const topKey = TK.top(week, team)
  const gamesKey = TK.games(week)
  const namesKey = TK.names(week)
  const [teamPoints, yourPoints, games] = await Promise.all([
    redis.zIncrBy(ptsKey, team, added),
    redis.zIncrBy(topKey, c.userId, added),
    redis.hIncrBy(gamesKey, c.userId, 1),
  ])
  // First credited game this week: one more player for the tribe.
  if (games === 1) await redis.zIncrBy(playersKey, team, 1)
  if (c.username) await redis.hSet(namesKey, {[c.userId]: c.username})
  await Promise.all([
    expireSafe(ptsKey, TEAM_TOTALS_TTL_SECONDS),
    expireSafe(playersKey, TEAM_TOTALS_TTL_SECONDS),
    expireSafe(topKey, USER_WEEK_TTL_SECONDS),
    expireSafe(gamesKey, USER_WEEK_TTL_SECONDS),
    expireSafe(namesKey, USER_WEEK_TTL_SECONDS),
  ])
  return {
    team,
    week,
    added,
    skipped: null,
    teamPoints: toNum(teamPoints),
    yourPoints: toNum(yourPoints),
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  return n > READS_PER_MINUTE
}

// ------------------------------------------------------------------ routes

registerRoute(TeamsEndpoint.Standings, 'GET', async (req: FeatureReq) => {
  const now = Date.now()
  // Standings are public; logged-out viewers simply have no tribe.
  if (req.userId && (await rateLimited(req.userId, now))) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const extras = await buildExtras(req.userId, now)
  const tops = await Promise.all(
    TEAM_IDS.map(team => topContributors(extras.week, team)),
  )
  const top = Object.fromEntries(
    TEAM_IDS.map((team, i) => [team, tops[i] ?? []]),
  ) as Record<TeamId, TeamContributor[]>
  const rsp: TeamsStandingsRsp = {...extras, top}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  try {
    return await buildExtras(c.userId, Date.now())
  } catch (err) {
    console.error('teams: state extras failed', err)
    return undefined
  }
})

onFinish(ID, async c => {
  try {
    return await creditFinish(c, Date.now())
  } catch (err) {
    console.error(
      `teams: crediting ${c.userId} on day ${c.postDay} failed`,
      err,
    )
    return undefined
  }
})

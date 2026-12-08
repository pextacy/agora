// Feature "leaderboards": weekly (ISO week of the finish, UTC) and all-time leaderboards,
// credited once per finished game on today's/yesterday's post (onFinish). Names live in
// per-user hashes that expire with user data; lapsed players are pruned from all-time, plus GET api/f/leaderboards/board which also
// returns the caller's neighbours for the rivalry line ("3 pts behind u/x").
// The 'today' scope reads the core per-post leaderboard so all three tabs share one shape.
import {redis} from '@devvit/web/server'
import {
  isCreditablePostDay,
  isLbScope,
  isoWeekId,
  isoWeekLabel,
  isoWeekStart,
  type LbBoardRsp,
  type LbEntry,
  type LbFinishExtras,
  type LbRival,
  type LbScope,
} from '../../shared/features/leaderboards.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FinishCtx,
  onFinish,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = 'leaderboards'
const weekMs = 7 * 24 * 60 * 60 * 1000
/** Rows shown per board (same as the core daily leaderboard, capped). */
const SIZE = Math.max(3, Math.min(25, limits.leaderboardSize))
/** While the new week is younger than this, the week tab also shows last week's podium. */
const PREVIOUS_FOR_MS = 3 * 24 * 60 * 60 * 1000

const ttlMs = userDataTtlSeconds * 1000
/** Lapsed players removed from the all-time board per prune pass (bounded work). */
const PRUNE_BATCH = 50
/** A week's zsets live until this long after the week ends ('previous' podium + margin). */
const WEEK_KEEP_MS = 8 * 24 * 60 * 60 * 1000

const LK = {
  /** zset: userId -> total score of games finished in ISO week `week` (UTC). */
  week: (week: string) => `agora:f:leaderboards:week:${week}`,
  /** zset: userId -> games counted in ISO week `week`. */
  weekGames: (week: string) => `agora:f:leaderboards:week:${week}:games`,
  /** zset: userId -> all-time total score (members pruned once their user record lapses). */
  all: 'agora:f:leaderboards:v2:all',
  /** zset: userId -> all-time games counted. */
  allGames: 'agora:f:leaderboards:v2:all:games',
  /** zset: userId -> epoch ms of the last credited finish (drives pruning of lapsed players). */
  seen: 'agora:f:leaderboards:v2:seen',
  /** hash per user {name, lastAt}, expiring userDataTtlSeconds after their last credited finish. */
  user: (userId: string) => `agora:f:leaderboards:v2:user:${userId}`,
  /** hash: userId -> week id credited, for the post of `postDay` (once-per-game guard). */
  credited: (postDay: number) => `agora:f:leaderboards:credited:${postDay}`,
}

async function expire(
  key: string,
  seconds = userDataTtlSeconds,
): Promise<void> {
  try {
    await redis.expire(key, Math.max(1, Math.ceil(seconds)))
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

/**
 * Removes players whose per-user record lapsed (no credited finish for userDataTtlSeconds)
 * from the all-time zsets, so ids and names of players who left (or deleted their
 * account) disappear with their data. Bounded: one range read + 3 zRem per batch.
 */
async function pruneLapsed(now: number): Promise<void> {
  try {
    const stale = await redis.zRange(LK.seen, 0, now - ttlMs, {
      by: 'score',
      limit: {offset: 0, count: PRUNE_BATCH},
    })
    if (stale.length === 0) return
    const ids = stale.map(t => t.member)
    await Promise.all([
      redis.zRem(LK.all, ids),
      redis.zRem(LK.allGames, ids),
      redis.zRem(LK.seen, ids),
    ])
  } catch (err) {
    console.error(`${ID}: prune failed`, err)
  }
}

// ------------------------------------------------------------------ finish -> credit

const none: LbFinishExtras = {credited: false, weekScore: null, allScore: null}

async function credit(c: FinishCtx): Promise<LbFinishExtras> {
  // Old posts stay playable, and their boards are open to archive practice, so only
  // games on today's (or, across the rollover, yesterday's) post earn credit here.
  if (!isCreditablePostDay(c.postDay, c.currentDay)) return none
  // Only games on the core daily leaderboard count (first finish per post), with the
  // exact score stored there so every tab agrees.
  const core = await redis.zScore(K.leaderboard(c.postDay), c.userId)
  if (core === undefined || !Number.isFinite(core)) return none
  const score = Math.max(0, Math.round(core))

  // Credited to the week of the finish, i.e. the week the Week tab is showing.
  const now = Date.now()
  const week = isoWeekId(now)
  const guard = LK.credited(c.postDay)
  const fresh = await redis.hSetNX(guard, c.userId, week)
  await expire(guard)
  if (!fresh) return none

  const userKey = LK.user(c.userId)
  const [weekScore, , allScore] = await Promise.all([
    redis.zIncrBy(LK.week(week), c.userId, score),
    redis.zIncrBy(LK.weekGames(week), c.userId, 1),
    redis.zIncrBy(LK.all, c.userId, score),
    redis.zIncrBy(LK.allGames, c.userId, 1),
    redis.zAdd(LK.seen, {member: c.userId, score: now}),
    redis.hSet(userKey, {
      ...(c.username ? {name: c.username} : {}),
      lastAt: String(now),
    }),
  ])
  // Week keys expire on a fixed horizon (not sliding with other players' finishes).
  const weekTtl = (isoWeekStart(now) + weekMs + WEEK_KEEP_MS - now) / 1000
  await Promise.all([
    expire(LK.week(week), weekTtl),
    expire(LK.weekGames(week), weekTtl),
    expire(userKey),
    // Shared all-time keys: members are pruned individually; the key TTL is only a
    // backstop for an app that stops being played entirely.
    expire(LK.all),
    expire(LK.allGames),
    expire(LK.seen),
  ])
  await pruneLapsed(now)
  return {credited: true, weekScore, allScore}
}

onFinish(ID, async c => credit(c))

// ------------------------------------------------------------------ reads

type Source = {
  scores: string
  /** zset of games per player, or null when every entry is one game. */
  games: string | null
  /** Name hashes (field = userId) tried in order; null = the per-user records. */
  names: string[] | null
}

async function nameOf(src: Source, userId: string): Promise<string> {
  if (!src.names)
    return (await redis.hGet(LK.user(userId), 'name')) || '[deleted]'
  for (const key of src.names) {
    const n = await redis.hGet(key, userId)
    if (n) return n
  }
  return '[deleted]'
}

async function gamesOf(src: Source, userId: string): Promise<number> {
  if (!src.games) return 1
  const g = await redis.zScore(src.games, userId)
  return g === undefined ? 1 : Math.max(1, Math.round(g))
}

/** Top `size` (desc) as entries with names + games. Bounded: `size` hGet/zScore calls. */
async function topEntries(src: Source, size: number): Promise<LbEntry[]> {
  const top = await redis.zRange(src.scores, 0, size - 1, {
    by: 'rank',
    reverse: true,
  })
  return Promise.all(
    top.map(async (t, i) => ({
      rank: i + 1,
      username: await nameOf(src, t.member),
      score: Math.round(t.score),
      games: await gamesOf(src, t.member),
    })),
  )
}

async function readBoard(
  src: Source,
  userId: string | null,
): Promise<Pick<LbBoardRsp, 'players' | 'entries' | 'me' | 'rivals'>> {
  const players = await redis.zCard(src.scores)
  const none = {above: null, below: null}
  if (players === 0) return {players, entries: [], me: null, rivals: none}
  const entries = await topEntries(src, SIZE)
  if (!userId) return {players, entries, me: null, rivals: none}

  const [score, ascRank] = await Promise.all([
    redis.zScore(src.scores, userId),
    redis.zRank(src.scores, userId),
  ])
  if (score === undefined || ascRank === undefined)
    return {players, entries, me: null, rivals: none}

  const idx = players - 1 - ascRank // 0-based position, best first
  const myScore = Math.round(score)
  const me = {rank: idx + 1, score: myScore, games: await gamesOf(src, userId)}

  // Neighbours: one bounded range read of up to 3 members around the player.
  const from = Math.max(0, idx - 1)
  const around = await redis.zRange(src.scores, from, idx + 1, {
    by: 'rank',
    reverse: true,
  })
  const rival = async (pos: number): Promise<LbRival | null> => {
    const t = around[pos - from]
    if (!t || pos === idx || t.member === userId) return null
    const s = Math.round(t.score)
    return {
      rank: pos + 1,
      username: await nameOf(src, t.member),
      score: s,
      gap: Math.abs(s - myScore),
    }
  }
  const [above, below] = await Promise.all([
    idx > 0 ? rival(idx - 1) : Promise.resolve(null),
    rival(idx + 1),
  ])
  return {players, entries, me, rivals: {above, below}}
}

async function board(
  scope: LbScope,
  postDay: number,
  userId: string | null,
  now: number,
): Promise<LbBoardRsp> {
  const loggedIn = userId !== null
  if (scope === 'today') {
    const src: Source = {
      scores: K.leaderboard(postDay),
      games: null,
      names: [K.lbNames(postDay), K.usernames],
    }
    return {
      scope,
      label: `Day ${postDay}`,
      period: String(postDay),
      ...(await readBoard(src, userId)),
      loggedIn,
      resetsAt: null,
      previous: null,
    }
  }
  if (scope === 'week') {
    const week = isoWeekId(now)
    const src: Source = {
      scores: LK.week(week),
      games: LK.weekGames(week),
      names: null,
    }
    const start = isoWeekStart(now)
    let previous: LbEntry[] | null = null
    if (now - start < PREVIOUS_FOR_MS) {
      const prevWeek = isoWeekId(start - 1)
      const prev = await topEntries(
        {
          scores: LK.week(prevWeek),
          games: LK.weekGames(prevWeek),
          names: null,
        },
        3,
      )
      previous = prev.length > 0 ? prev : null
    }
    return {
      scope,
      label: isoWeekLabel(now),
      period: week,
      ...(await readBoard(src, userId)),
      loggedIn,
      resetsAt: start + weekMs,
      previous,
    }
  }
  await pruneLapsed(now)
  const src: Source = {scores: LK.all, games: LK.allGames, names: null}
  return {
    scope,
    label: 'All time',
    period: '',
    ...(await readBoard(src, userId)),
    loggedIn,
    resetsAt: null,
    previous: null,
  }
}

registerRoute(`api/f/${ID}/board`, 'GET', async req => {
  const raw = req.query.get('scope') ?? 'week'
  if (raw.length > 8 || !isLbScope(raw))
    throw new FeatureError(400, 'not_found', 'Unknown leaderboard.')
  return board(raw, req.postDay, req.userId, Date.now())
})

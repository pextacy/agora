// Feature "seasons": monthly seasons (UTC calendar month). Every game finished on today's (or,
// across the rollover, yesterday's) post adds its final score, exactly as stored on the core
// daily leaderboard, to the season of the finish time. GET api/f/seasons/board returns the top
// SEASON_TOP, the caller's rank and the archive of past champions. The champion of a season is
// crowned by the first rollover that sees a new month (onRollover), idempotently.
//
// User data: a season's zsets expire SEASON_KEEP_MS after the month ends, and players whose last
// credited finish is older than userDataTtlSeconds are pruned from the live season (bounded
// batches), so ids and names of lapsed players disappear with the rest of their data. The
// champion archive keeps public usernames only (no ids), capped at SEASON_ARCHIVE_MAX seasons.
import {redis} from '@devvit/web/server'
import {
  isSeasonId,
  prevSeasonId,
  SEASON_ARCHIVE_MAX,
  SEASON_PODIUM,
  SEASON_TOP,
  type SeasonBoardRsp,
  type SeasonChampion,
  type SeasonEntry,
  type SeasonFinishExtras,
  type SeasonMe,
  type SeasonPodiumEntry,
  type SeasonStateExtras,
  SeasonsEndpoint,
  seasonEnd,
  seasonIdOf,
  seasonInfo,
  seasonLabel,
} from '../../shared/features/seasons.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FinishCtx,
  onFinish,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'

const ID = 'seasons'
/** Posts older than currentDay - this earn no season points (archive practice). */
export const CREDIT_GRACE_DAYS = 1
/** A season's keys live this long past the end of the month (crowning + retry margin). */
export const SEASON_KEEP_MS = 3 * 24 * 60 * 60 * 1000
/** Lapsed players pruned per pass (bounded work). */
const PRUNE_BATCH = 50
/** The archive is public history: keep it a year past the last crowning. */
const ARCHIVE_TTL_SECONDS = 400 * 24 * 60 * 60
/** Once-per-post credit guard lifetime (only today's/yesterday's posts are creditable). */
const CREDITED_TTL_SECONDS = 4 * 24 * 60 * 60
const ttlMs = userDataTtlSeconds * 1000

export const SK = {
  /** zset: userId -> season points (sum of final scores) in season `id`. */
  points: (id: string) => `agora:f:seasons:${id}:points`,
  /** zset: userId -> games credited in season `id`. */
  games: (id: string) => `agora:f:seasons:${id}:games`,
  /** zset: userId -> epoch ms of the last credited finish in season `id` (drives pruning). */
  seen: (id: string) => `agora:f:seasons:${id}:seen`,
  /** hash: userId -> username for season `id`. */
  names: (id: string) => `agora:f:seasons:${id}:names`,
  /** hash: userId -> season id credited, for the post of `postDay` (once-per-game guard). */
  credited: (postDay: number) => `agora:f:seasons:credited:${postDay}`,
  /** hash: season id -> JSON SeasonChampion. */
  archive: 'agora:f:seasons:archive',
  /** string: season id the last rollover ran in. */
  lastSeen: 'agora:f:seasons:last-seen',
} as const

// ------------------------------------------------------------------ helpers

async function expire(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, Math.max(1, Math.ceil(seconds)))
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

/** Seconds until a season's keys should expire, counted from `now`. */
export function seasonTtlSeconds(id: string, now: number): number {
  return Math.max(60, (seasonEnd(id) + SEASON_KEEP_MS - now) / 1000)
}

const clean = (n: number | undefined): number =>
  n === undefined || !Number.isFinite(n) ? 0 : Math.max(0, Math.round(n))

/** Parses an archived champion; null for anything malformed. */
export function parseChampion(
  raw: string | undefined | null,
): SeasonChampion | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<SeasonChampion>
    if (!v || typeof v !== 'object') return null
    if (!isSeasonId(v.season) || typeof v.username !== 'string') return null
    const runnersUp: SeasonPodiumEntry[] = Array.isArray(v.runnersUp)
      ? v.runnersUp
          .filter(
            (r): r is SeasonPodiumEntry =>
              !!r &&
              typeof r.username === 'string' &&
              typeof r.points === 'number',
          )
          .slice(0, SEASON_PODIUM - 1)
          .map(r => ({username: r.username, points: clean(r.points)}))
      : []
    return {
      season: v.season,
      label: seasonLabel(v.season),
      username: v.username,
      points: clean(v.points),
      games: clean(v.games),
      players: clean(v.players),
      runnersUp,
      crownedAt: clean(v.crownedAt),
    }
  } catch (err) {
    console.error(`${ID}: bad champion JSON`, err)
    return null
  }
}

/** Champions from the archive hash, newest season first, capped. */
export function sortChampions(
  hash: Record<string, string>,
  max = SEASON_ARCHIVE_MAX,
): SeasonChampion[] {
  return Object.entries(hash)
    .filter(([id]) => isSeasonId(id))
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([, raw]) => parseChampion(raw))
    .filter((c): c is SeasonChampion => c !== null)
    .slice(0, max)
}

async function nameOf(id: string, userId: string): Promise<string> {
  return (await redis.hGet(SK.names(id), userId)) || '[deleted]'
}

async function gamesOf(id: string, userId: string): Promise<number> {
  const g = await redis.zScore(SK.games(id), userId)
  return g === undefined ? 1 : Math.max(1, Math.round(g))
}

/**
 * Drops players whose last credited finish in season `id` is older than the user-data TTL.
 * Reads the oldest PRUNE_BATCH of `seen` (ascending by last finish) and removes the stale
 * ones from every season structure.
 */
export async function pruneLapsed(id: string, now: number): Promise<number> {
  try {
    const oldest = await redis.zRange(SK.seen(id), 0, PRUNE_BATCH - 1, {
      by: 'rank',
    })
    const ids = oldest.filter(t => t.score < now - ttlMs).map(t => t.member)
    if (ids.length === 0) return 0
    await Promise.all([
      redis.zRem(SK.points(id), ids),
      redis.zRem(SK.games(id), ids),
      redis.zRem(SK.seen(id), ids),
      redis.hDel(SK.names(id), ids),
    ])
    return ids.length
  } catch (err) {
    console.error(`${ID}: prune failed`, err)
    return 0
  }
}

/** Caller's standing in season `id`, or null when unranked. */
async function standing(
  id: string,
  userId: string,
): Promise<{me: SeasonMe | null; players: number}> {
  const [players, score, asc] = await Promise.all([
    redis.zCard(SK.points(id)),
    redis.zScore(SK.points(id), userId),
    redis.zRank(SK.points(id), userId),
  ])
  if (score === undefined || asc === undefined) return {me: null, players}
  return {
    me: {
      rank: players - asc,
      points: clean(score),
      games: await gamesOf(id, userId),
    },
    players,
  }
}

async function topEntries(id: string, size: number): Promise<SeasonEntry[]> {
  const top = await redis.zRange(SK.points(id), 0, size - 1, {
    by: 'rank',
    reverse: true,
  })
  return Promise.all(
    top.map(async (t, i) => ({
      rank: i + 1,
      username: await nameOf(id, t.member),
      points: clean(t.score),
      games: await gamesOf(id, t.member),
    })),
  )
}

async function readChampions(): Promise<SeasonChampion[]> {
  return sortChampions((await redis.hGetAll(SK.archive)) ?? {})
}

// ------------------------------------------------------------------ finish -> credit

const notCredited = (season: string): SeasonFinishExtras => ({
  credited: false,
  season,
  gained: 0,
  me: null,
  players: 0,
})

export async function creditSeason(
  c: Pick<FinishCtx, 'postDay' | 'currentDay' | 'userId' | 'username'>,
  now: number,
): Promise<SeasonFinishExtras> {
  const id = seasonIdOf(now)
  if (
    !Number.isInteger(c.postDay) ||
    c.postDay < c.currentDay - CREDIT_GRACE_DAYS
  )
    return notCredited(id)
  // Never trust a client score: credit exactly what the core daily leaderboard stored (the
  // final score after every feature adjustment, first finish per post only).
  const core = await redis.zScore(K.leaderboard(c.postDay), c.userId)
  if (core === undefined || !Number.isFinite(core)) return notCredited(id)
  const score = clean(core)

  const guard = SK.credited(c.postDay)
  const fresh = await redis.hSetNX(guard, c.userId, id)
  await expire(guard, CREDITED_TTL_SECONDS)
  if (!fresh) return notCredited(id)

  await Promise.all([
    redis.zIncrBy(SK.points(id), c.userId, score),
    redis.zIncrBy(SK.games(id), c.userId, 1),
    redis.zAdd(SK.seen(id), {member: c.userId, score: now}),
    c.username
      ? redis.hSet(SK.names(id), {[c.userId]: c.username})
      : Promise.resolve(0),
  ])
  // Fixed horizon (end of month + margin), not sliding with each finish.
  const ttl = seasonTtlSeconds(id, now)
  await Promise.all([
    expire(SK.points(id), ttl),
    expire(SK.games(id), ttl),
    expire(SK.seen(id), ttl),
    expire(SK.names(id), ttl),
  ])
  await pruneLapsed(id, now)
  const {me, players} = await standing(id, c.userId)
  return {credited: true, season: id, gained: score, me, players}
}

onFinish(ID, async c => creditSeason(c, Date.now()))

// ------------------------------------------------------------------ crowning

/**
 * Archives the champion (and runners-up) of season `id` once. Returns the champion, or null
 * when the season had no players or was already archived.
 */
export async function crownSeason(
  id: string,
  now: number,
): Promise<SeasonChampion | null> {
  if (!isSeasonId(id)) return null
  if ((await redis.hGet(SK.archive, id)) !== undefined) return null
  await pruneLapsed(id, now)
  const [podium, players] = await Promise.all([
    topEntries(id, SEASON_PODIUM),
    redis.zCard(SK.points(id)),
  ])
  const first = podium[0]
  if (!first) return null
  const champ: SeasonChampion = {
    season: id,
    label: seasonLabel(id),
    username: first.username,
    points: first.points,
    games: first.games,
    players,
    runnersUp: podium
      .slice(1)
      .map(e => ({username: e.username, points: e.points})),
    crownedAt: now,
  }
  const fresh = await redis.hSetNX(SK.archive, id, JSON.stringify(champ))
  await expire(SK.archive, ARCHIVE_TTL_SECONDS)
  if (!fresh) return null
  await trimArchive()
  return champ
}

async function trimArchive(): Promise<void> {
  try {
    const all = Object.keys((await redis.hGetAll(SK.archive)) ?? {})
    const keep = new Set(
      all.filter(isSeasonId).sort().reverse().slice(0, SEASON_ARCHIVE_MAX),
    )
    const drop = all.filter(k => !keep.has(k))
    if (drop.length > 0) await redis.hDel(SK.archive, drop)
  } catch (err) {
    console.error(`${ID}: archive trim failed`, err)
  }
}

/**
 * Runs at each rollover. When the month changed since the last rollover, crowns the season(s)
 * that ended: the last season seen plus the month before `now` (covers a missed record).
 * Idempotent: already-archived seasons are skipped, so retries are harmless.
 */
export async function seasonRollover(now: number): Promise<SeasonChampion[]> {
  const current = seasonIdOf(now)
  const last = await redis.get(SK.lastSeen)
  const crowned: SeasonChampion[] = []
  if (last !== current) {
    const candidates = new Set<string>([prevSeasonId(current)])
    if (isSeasonId(last) && last < current) candidates.add(last)
    for (const id of [...candidates].sort()) {
      const champ = await crownSeason(id, now)
      if (champ) crowned.push(champ)
    }
    await redis.set(SK.lastSeen, current)
  }
  await expire(SK.lastSeen, ARCHIVE_TTL_SECONDS)
  await pruneLapsed(current, now)
  return crowned
}

onRollover(ID, async c => {
  const crowned = await seasonRollover(c.now)
  for (const ch of crowned) {
    console.log(
      `${ID}: crowned ${ch.label}: u/${ch.username} with ${ch.points} pts (${ch.players} players)`,
    )
  }
})

// ------------------------------------------------------------------ reads

export async function seasonBoard(
  userId: string | null,
  now: number,
): Promise<SeasonBoardRsp> {
  const season = seasonInfo(now)
  const id = season.id
  await pruneLapsed(id, now)
  const [players, entries, champions, mine] = await Promise.all([
    redis.zCard(SK.points(id)),
    topEntries(id, SEASON_TOP),
    readChampions(),
    userId ? standing(id, userId) : Promise.resolve(null),
  ])
  return {
    season,
    players,
    entries,
    me: mine?.me ?? null,
    loggedIn: userId !== null,
    champions,
    now,
  }
}

registerRoute(SeasonsEndpoint.Board, 'GET', async req => {
  const raw = req.query.get('season')
  // Only the live season is served; past seasons are summarised by the champion archive.
  if (raw !== null && raw !== '' && raw !== seasonIdOf(Date.now())) {
    throw new FeatureError(404, 'not_found', 'That season is not available.')
  }
  return seasonBoard(req.userId, Date.now())
})

onStateExtras(ID, async c => {
  const now = Date.now()
  const season = seasonInfo(now)
  if (!c.userId) {
    const players = await redis.zCard(SK.points(season.id))
    const out: SeasonStateExtras = {season, players, me: null, now}
    return out
  }
  const {me, players} = await standing(season.id, c.userId)
  const out: SeasonStateExtras = {season, players, me, now}
  return out
})

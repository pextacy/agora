// Achievements: badge rules evaluated on finish / guess / answer / rollover / state load.
// Per-user data lives in one small hash (≤ ~40 fields) on the user-data TTL:
//   b:<badge> = "<day>|<epochMs>"  earned badge
//   n:<badge> = "1"                earned but not yet celebrated by a client
//   games / answers                 counters (deduplicated per post / per day)
//   ansChk                          last answer-day evaluated for Trendsetter / Original
import {redis} from '@devvit/web/server'
import {
  type AchievementsExtras,
  BADGE_RULES,
  BADGES,
  type BadgeId,
  type BadgeUnlock,
  badgeDef,
  type CabinetBadge,
  type CabinetRsp,
  type SeenRsp,
} from '../../shared/features/achievements.ts'
import {toInt} from '../../shared/util.ts'
import {getBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FinishCtx,
  type Json,
  onAnswerAccepted,
  onFinish,
  onGuessExtras,
  onRollover,
  onStateExtras,
  registerRoute,
  type StateCtx,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {getStreak} from '../scores.ts'

const ID = 'achievements'
const P = `agora:f:${ID}`

const AK = {
  /** hash: per-user badges, unseen markers and counters (see header). */
  user: (userId: string) => `${P}:u:${userId}`,
  /** string NX: this user's finish of `postDay` was counted. */
  finished: (postDay: number, userId: string) =>
    `${P}:fin:${postDay}:${userId}`,
  /** string NX: this user's answer on `day` was counted. */
  answered: (day: number, userId: string) => `${P}:ans:${day}:${userId}`,
  /** hash: badgeId -> number of citizens who earned it (all-time, no user data). */
  holders: `${P}:holders`,
  /** hash: cluster key -> "1" for groups of exactly one answer on that day's real board. */
  singles: (day: number) => `${P}:day:${day}:singles`,
  /** string: "1" when the rollover data for `day` (singles) is complete. */
  dayReady: (day: number) => `${P}:day:${day}:ready`,
  /** string NX: podium badges for the leaderboard of `postDay` were handed out. */
  podiumDone: (postDay: number) => `${P}:podium:${postDay}`,
  /** counter with TTL: write rate limit. */
  rate: (userId: string, minute: number) => `${P}:rl:${userId}:${minute}`,
} as const

const BADGE_IDS = new Set<string>(BADGES.map(b => b.id))
const STREAK_BADGES: [number, BadgeId][] = [
  [3, 'streak-3'],
  [7, 'streak-7'],
  [30, 'streak-30'],
]
/** How many closed days back we look for Trendsetter / Original on a state load. */
const ANSWER_LOOKBACK_DAYS = 3
const HSET_CHUNK = 500
const SEEN_PER_MINUTE = 30

// ------------------------------------------------------------------ storage helpers

type UserHash = Record<string, string>

async function touch(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`achievements: expire ${key} failed`, err)
  }
}

function parseUnlock(id: BadgeId, raw: string | undefined): BadgeUnlock | null {
  if (!raw) return null
  const [d, t] = raw.split('|')
  return {id, day: toInt(d), at: toInt(t)}
}

function earnedOf(h: UserHash): Map<BadgeId, BadgeUnlock> {
  const out = new Map<BadgeId, BadgeUnlock>()
  for (const b of BADGES) {
    const u = parseUnlock(b.id, h[`b:${b.id}`])
    if (u) out.set(b.id, u)
  }
  return out
}

function unseenOf(h: UserHash): BadgeUnlock[] {
  const earned = earnedOf(h)
  const out: BadgeUnlock[] = []
  for (const b of BADGES) {
    if (h[`n:${b.id}`] === undefined) continue
    const u = earned.get(b.id)
    if (u) out.push(u)
  }
  return out.sort((a, b) => a.at - b.at)
}

function extrasOf(h: UserHash | null): AchievementsExtras {
  if (!h) return {loggedIn: false, earned: 0, total: BADGES.length, newly: []}
  return {
    loggedIn: true,
    earned: earnedOf(h).size,
    total: BADGES.length,
    newly: unseenOf(h),
  }
}

/** Awards badges not yet earned (hSetNX makes concurrent awards safe). Returns the newly earned ids. */
async function award(
  userId: string,
  ids: readonly BadgeId[],
  day: number,
  now: number,
): Promise<BadgeId[]> {
  if (ids.length === 0) return []
  const key = AK.user(userId)
  const won: BadgeId[] = []
  for (const id of new Set(ids)) {
    const added = await redis.hSetNX(key, `b:${id}`, `${day}|${now}`)
    if (added !== 1) continue
    won.push(id)
    await redis.hSet(key, {[`n:${id}`]: '1'})
    try {
      await redis.hIncrBy(AK.holders, id, 1)
    } catch (err) {
      console.error('achievements: holders counter failed', err)
    }
  }
  await touch(key)
  if (won.length > 0) console.log(`achievements: ${userId} earned ${won}`)
  return won
}

function has(h: UserHash, id: BadgeId): boolean {
  return h[`b:${id}`] !== undefined
}

function asJson(x: AchievementsExtras): Json {
  return x as unknown as Json
}

// ------------------------------------------------------------------ rules

function streakBadges(h: UserHash, streak: number): BadgeId[] {
  return STREAK_BADGES.filter(([n, id]) => streak >= n && !has(h, id)).map(
    ([, id]) => id,
  )
}

/** Pure: badges earned by one finished game. */
export function finishBadges(args: {
  c: Pick<FinishCtx, 'view' | 'score' | 'streak' | 'postDay' | 'currentDay'>
  games: number
  closesAt: number | null
  now: number
}): BadgeId[] {
  const {c, games, closesAt, now} = args
  const v = c.view
  const out: BadgeId[] = ['first-steps']
  const won = v.status === 'won'
  // A win means every (visible) tile was found: Full House is any cleared board,
  // Flawless (no strikes) is the stricter "perfect" counted by the stats feature.
  if (won) out.push('oracle')
  if (won && v.strikes === 0) out.push('flawless')
  if (won && v.strikesMax >= 2 && v.strikes === v.strikesMax - 1)
    out.push('clutch')
  if (c.score >= BADGE_RULES.mindReaderScore) out.push('mind-reader')
  if (games >= BADGE_RULES.regularGames) out.push('regular')
  if (games >= BADGE_RULES.centurionGames) out.push('centurion')
  if (c.postDay < c.currentDay) out.push('historian')
  if (
    c.postDay === c.currentDay &&
    closesAt !== null &&
    closesAt > now &&
    closesAt - now <= BADGE_RULES.nightOwlMinutes * 60_000
  ) {
    out.push('night-owl')
  }
  for (const [n, id] of STREAK_BADGES) {
    if (c.streak.current >= n) out.push(id)
  }
  return out
}

type StoredYourAnswerLike = {
  rank?: number | null
  status?: string
  key?: string
}

/** Trendsetter / Original for the answers the user gave on recently closed days. */
async function answerDayBadges(
  userId: string,
  h: UserHash,
  currentDay: number,
): Promise<{ids: BadgeId[]; checkedThrough: number | null}> {
  const lastClosed = currentDay - 1
  const from = Math.max(
    toInt(h.ansChk) + 1,
    lastClosed - ANSWER_LOOKBACK_DAYS + 1,
    1,
  )
  if (from > lastClosed) return {ids: [], checkedThrough: null}
  const ids: BadgeId[] = []
  let checkedThrough: number | null = null
  for (let d = from; d <= lastClosed; d++) {
    if (!(await redis.get(AK.dayReady(d)))) break
    checkedThrough = d
    const raw = await redis.hGet(K.yourAnswer(d), userId)
    if (!raw) continue
    let rec: StoredYourAnswerLike
    try {
      rec = JSON.parse(raw) as StoredYourAnswerLike
    } catch {
      continue
    }
    if (rec.status !== 'ranked' || !rec.key) continue
    if (rec.rank === 1 && !has(h, 'trendsetter')) {
      const board = await getBoard(d)
      if (board && !board.seeded && !board.removed.includes(rec.key))
        ids.push('trendsetter')
    }
    if (!has(h, 'original') && (await redis.hGet(AK.singles(d), rec.key)))
      ids.push('original')
  }
  return {ids, checkedThrough}
}

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async (c: StateCtx) => {
  if (!c.userId) return asJson(extrasOf(null))
  const key = AK.user(c.userId)
  let h = await redis.hGetAll(key)
  const now = Date.now()
  const pending: BadgeId[] = streakBadges(
    h,
    Math.max(c.streak.best, c.streak.current),
  )
  const ans = await answerDayBadges(c.userId, h, c.currentDay)
  pending.push(...ans.ids)
  if (ans.checkedThrough !== null) {
    await redis.hSet(key, {ansChk: String(ans.checkedThrough)})
    await touch(key)
  }
  if (pending.length > 0) {
    const won = await award(c.userId, pending, c.currentDay, now)
    if (won.length > 0) h = await redis.hGetAll(key)
  }
  return asJson(extrasOf(h))
})

onGuessExtras(ID, async c => {
  // Bullseye: the first counted guess hit the #1 tile. (A first guess can never finish a
  // board, so the finish extras never hide this result.)
  if (c.result !== 'hit' || c.tileIndex !== 0 || c.view.history.length !== 1) {
    return undefined
  }
  const won = await award(c.userId, ['bullseye'], c.currentDay, Date.now())
  if (won.length === 0) return undefined
  return asJson(extrasOf(await redis.hGetAll(AK.user(c.userId))))
})

onFinish(ID, async c => {
  const now = Date.now()
  const key = AK.user(c.userId)
  const first = await redis.set(AK.finished(c.postDay, c.userId), '1', {
    nx: true,
    expiration: new Date(now + userDataTtlSeconds * 1000),
  })
  const games = first
    ? await redis.hIncrBy(key, 'games', 1)
    : toInt(await redis.hGet(key, 'games'))
  const meta = c.postDay === c.currentDay ? await getDayMeta(c.postDay) : null
  const ids = finishBadges({
    c,
    games,
    closesAt: meta?.closesAt ?? null,
    now,
  })
  await award(c.userId, ids, c.currentDay, now)
  await touch(key)
  return asJson(extrasOf(await redis.hGetAll(key)))
})

onAnswerAccepted(ID, async c => {
  const now = Date.now()
  const first = await redis.set(AK.answered(c.postDay, c.userId), '1', {
    nx: true,
    expiration: new Date(now + userDataTtlSeconds * 1000),
  })
  if (!first) return
  const key = AK.user(c.userId)
  const answers = await redis.hIncrBy(key, 'answers', 1)
  const ids: BadgeId[] = []
  if (answers >= BADGE_RULES.voiceAnswers) ids.push('voice')
  if (c.answerCount > 0 && c.answerCount <= BADGE_RULES.earlyBirdRank)
    ids.push('early-bird')
  await award(c.userId, ids, c.postDay, now)
  await touch(key)
})

onRollover(ID, async c => {
  const day = c.fromDay
  // Original: remember which groups of the closed day had exactly one answer.
  if (!c.board.seeded) {
    const singles = c.ranked.filter(cl => cl.count === 1).map(cl => cl.key)
    for (let i = 0; i < singles.length; i += HSET_CHUNK) {
      const fields: Record<string, string> = {}
      for (const k of singles.slice(i, i + HSET_CHUNK)) fields[k] = '1'
      await redis.hSet(AK.singles(day), fields)
    }
    if (singles.length > 0) await touch(AK.singles(day))
  }
  await redis.set(AK.dayReady(day), '1', {
    expiration: new Date(c.now + userDataTtlSeconds * 1000),
  })

  // Podium: the top 3 of the closed day's leaderboard (post `day`), if enough people played.
  const claimed = await redis.set(AK.podiumDone(day), '1', {
    nx: true,
    expiration: new Date(c.now + userDataTtlSeconds * 1000),
  })
  if (!claimed) return
  const lb = K.leaderboard(day)
  const players = await redis.zCard(lb)
  if (players < BADGE_RULES.podiumMinPlayers) return
  const top = await redis.zRange(lb, 0, BADGE_RULES.podiumRank + 6, {
    by: 'rank',
    reverse: true,
  })
  const cutoff = top[BADGE_RULES.podiumRank - 1]?.score
  if (cutoff === undefined || cutoff <= 0) return
  // Ties with third place share the podium.
  for (const entry of top) {
    if (entry.score < cutoff) break
    await award(entry.member, ['podium'], c.toDay, c.now)
  }
})

// ------------------------------------------------------------------ routes

registerRoute(`api/f/${ID}/me`, 'GET', async req => {
  const holdersRaw = await redis.hGetAll(AK.holders)
  const holders = (id: string) => Math.max(0, toInt(holdersRaw[id]))
  const citizens = holders('first-steps')
  if (!req.userId) {
    const rsp: CabinetRsp = {
      loggedIn: false,
      badges: BADGES.map(b => ({
        id: b.id,
        earned: null,
        progress: b.goal ? 0 : null,
        holders: holders(b.id),
      })),
      counts: {games: 0, answers: 0, bestStreak: 0},
      citizens,
      newly: [],
    }
    return rsp
  }
  const [h, streak] = await Promise.all([
    redis.hGetAll(AK.user(req.userId)),
    getStreak(req.userId, req.currentDay),
  ])
  const earned = earnedOf(h)
  const counts = {
    games: toInt(h.games),
    answers: toInt(h.answers),
    bestStreak: Math.max(streak.best, streak.current),
  }
  const progressOf = (p: string | undefined): number | null => {
    if (p === 'games') return counts.games
    if (p === 'answers') return counts.answers
    if (p === 'streak') return streak.current
    return null
  }
  const badges: CabinetBadge[] = BADGES.map(b => {
    const p = progressOf(b.progress)
    return {
      id: b.id,
      earned: earned.get(b.id) ?? null,
      progress: p === null || !b.goal ? null : Math.min(b.goal, p),
      holders: holders(b.id),
    }
  })
  const rsp: CabinetRsp = {
    loggedIn: true,
    badges,
    counts,
    citizens,
    newly: unseenOf(h),
  }
  return rsp
})

registerRoute(`api/f/${ID}/seen`, 'POST', async req => {
  if (!req.userId)
    throw new FeatureError(401, 'login_required', 'Log in to keep badges.')
  const minute = Math.floor(Date.now() / 60_000)
  const rl = AK.rate(req.userId, minute)
  const count = await redis.incrBy(rl, 1)
  if (count === 1) await redis.expire(rl, 120)
  if (count > SEEN_PER_MINUTE)
    throw new FeatureError(429, 'rate_limited', 'Slow down a little.')
  const ids = req.body.ids
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > BADGES.length) {
    throw new FeatureError(400, 'empty', 'Expected a list of badge ids.')
  }
  const fields: string[] = []
  for (const id of ids) {
    if (typeof id !== 'string' || id.length > 40 || !BADGE_IDS.has(id)) {
      throw new FeatureError(400, 'empty', 'Unknown badge id.')
    }
    if (badgeDef(id)) fields.push(`n:${id}`)
  }
  const cleared = await redis.hDel(AK.user(req.userId), fields)
  const rsp: SeenRsp = {ok: true, cleared}
  return rsp
})

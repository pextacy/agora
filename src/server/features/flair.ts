// Feature "flair":
// #33 Streak flair rewards — when a player's streak reaches 3/7/14/30 days Agora sets their
//     subreddit user flair ("🔥 7-day Agora streak"), only when the subreddit setting
//     `flairRewards` is on, and never over a flair the player chose themselves (Agora tracks the
//     exact text it set per user; anything else on Reddit is treated as theirs).
// #34 Citizen of the Week — a weekly scheduler task (Sunday 00:30 UTC) sums the per-day
//     leaderboards of the last 7 game days, stores the top scorer (+ podium), and the client
//     shows a header banner. With flair rewards on, the citizen gets a flair for the week; the
//     previous citizen's flair goes back to their streak flair (or is cleared) if still ours.
import {context, reddit, redis, settings} from '@devvit/web/server'
import type {UiResponse} from '@devvit/web/shared'
import {
  CITIZEN_FLAIR_TEXT,
  type CitizenEntry,
  type CitizenHistoryRsp,
  type CitizenView,
  FLAIR_ID,
  FLAIR_SETTING,
  type FlairAward,
  type FlairMe,
  type FlairPrefsRsp,
  type FlairSkip,
  type FlairState,
  isCitizenFlairText,
  milestoneFor,
  nextMilestone,
  streakFlairText,
} from '../../shared/features/flair.ts'
import {toInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getCurrentDay, getDayMeta} from '../days.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'
import {isModerator} from '../perm.ts'
import {isAnswerBanned} from './mod-dashboard.ts'

const ID = FLAIR_ID

const FK = {
  /** hash: milestone, ourText (flair text Agora set and still owns), optOut '1', custom '1', username. */
  user: (userId: string) => `agora:f:${ID}:u:${userId}`,
  /** string: JSON StoredCitizen of the current pick. Expires after CITIZEN_TTL_SECONDS. */
  citizen: `agora:f:${ID}:citizen`,
  /** hash: week id -> JSON StoredCitizen (recent picks). */
  history: `agora:f:${ID}:citizens`,
  /** zset: week id -> pickedAt (index of `history`, capped). */
  historyIdx: `agora:f:${ID}:citizens:idx`,
  /**
   * zset: userId -> time Agora last set a flair on them. Index of every user who may still
   * wear an Agora flair, so the flairs can be taken back when the setting is turned off.
   */
  owned: `agora:f:${ID}:owned`,
  /** hash: UTC run date -> week id (scheduler idempotency). */
  runs: `agora:f:${ID}:runs`,
  /** string counter with TTL: write rate limit. */
  rate: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

/** The banner lives one week plus a day of slack if a weekly run is missed. */
const CITIZEN_TTL_SECONDS = 8 * 24 * 60 * 60
const HISTORY_MAX = 6
const WINDOW_DAYS = 7
const PODIUM = 3
const PREFS_PER_MINUTE = 6
/** Leaderboard entries read per day, growing until the weekly winner is proven. */
const PAGE_SIZES = [100, 400, 1600] as const
const flairTextMax = 64

type StoredCitizen = Omit<CitizenView, 'isYou'> & {
  userId: string
  flairApplied: boolean
}

type UserRec = {
  milestone: number
  ourText: string
  optOut: boolean
  custom: boolean
  username: string
}

// ------------------------------------------------------------------ helpers

async function touch(key: string, seconds = userDataTtlSeconds): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

async function flairEnabled(): Promise<boolean> {
  try {
    return (await settings.get<boolean>(FLAIR_SETTING)) === true
  } catch (err) {
    console.error(`${ID}: settings.get failed`, err)
    return false
  }
}

async function readUser(userId: string): Promise<UserRec> {
  const h = (await redis.hGetAll(FK.user(userId))) ?? {}
  return {
    milestone: toInt(h.milestone),
    ourText: h.ourText ?? '',
    optOut: h.optOut === '1',
    custom: h.custom === '1',
    username: h.username ?? '',
  }
}

async function writeUser(
  userId: string,
  patch: Partial<Record<keyof UserRec, string>>,
): Promise<void> {
  const key = FK.user(userId)
  const fields: Record<string, string> = {}
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) fields[k] = v
  if (Object.keys(fields).length > 0) await redis.hSet(key, fields)
  await touch(key)
  if (patch.ourText !== undefined) {
    if (patch.ourText === '') await redis.zRem(FK.owned, [userId])
    else {
      await redis.zAdd(FK.owned, {member: userId, score: Date.now()})
      await touch(FK.owned)
    }
  }
}

function isCitizen(citizen: StoredCitizen | null, userId: string): boolean {
  return citizen !== null && citizen.userId === userId
}

/** The flair Agora would like this player to wear right now (null = none). */
function desiredText(
  user: UserRec,
  citizen: StoredCitizen | null,
  userId: string,
): string | null {
  if (isCitizen(citizen, userId)) return CITIZEN_FLAIR_TEXT
  return user.milestone > 0 ? streakFlairText(user.milestone) : null
}

function toMe(user: UserRec, streakCurrent: number): FlairMe {
  const next = nextMilestone(streakCurrent)
  return {
    milestone: user.milestone,
    next,
    daysToNext: next === null ? null : Math.max(1, next - streakCurrent),
    ourFlair: user.ourText || null,
    optedOut: user.optOut,
    customFlair: user.custom,
  }
}

async function rateLimit(userId: string): Promise<void> {
  const key = FK.rate(userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > PREFS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Slow down a little and try again in a minute.',
    )
  }
}

// ------------------------------------------------------------------ Reddit flair

type CurrentFlair = {text: string; css: string}

/** The player's current user flair in this subreddit ({text:'', css:''} when none). */
async function currentFlair(username: string): Promise<CurrentFlair> {
  const sub = await reddit.getCurrentSubreddit()
  const rsp = await sub.getUserFlair({usernames: [username]})
  const lower = username.toLowerCase()
  const mine = rsp.users.find(u => (u.user ?? '').toLowerCase() === lower)
  return {text: mine?.flairText ?? '', css: mine?.flairCssClass ?? ''}
}

type WriteResult = {
  change: 'set' | 'removed' | 'none'
  skipped: FlairSkip | null
}

/**
 * Sets (text) or clears (null) a player's flair — only if their current flair is empty or is
 * exactly the text Agora set last time. A flair they picked themselves is never touched.
 */
async function writeFlair(
  userId: string,
  username: string,
  text: string | null,
  opts: {ignoreOptOut?: boolean} = {},
): Promise<WriteResult> {
  const user = await readUser(userId)
  if (user.optOut && !opts.ignoreOptOut) {
    return {change: 'none', skipped: 'opted-out'}
  }
  try {
    const cur = await currentFlair(username)
    const empty = cur.text === '' && cur.css === ''
    const ours =
      (user.ourText !== '' && cur.text === user.ourText) ||
      (text !== null && cur.text === text && cur.css === '')
    if (!empty && !ours) {
      await writeUser(userId, {custom: '1', ourText: '', username})
      return {change: 'none', skipped: 'custom'}
    }
    if (text === null) {
      if (!empty) {
        await reddit.removeUserFlair(context.subredditName, username)
      }
      await writeUser(userId, {ourText: '', custom: '0', username})
      return {change: empty ? 'none' : 'removed', skipped: null}
    }
    const clean = text.slice(0, flairTextMax)
    if (cur.text !== clean) {
      await reddit.setUserFlair({
        subredditName: context.subredditName,
        username,
        text: clean,
      })
    }
    await writeUser(userId, {ourText: clean, custom: '0', username})
    return {change: cur.text === clean ? 'none' : 'set', skipped: null}
  } catch (err) {
    console.error(
      `${ID}: flair update for ${username} failed; ${err instanceof Error ? err.message : err}`,
    )
    return {change: 'none', skipped: 'error'}
  }
}

// ------------------------------------------------------------------ citizen storage

function parseCitizen(raw: string | undefined | null): StoredCitizen | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as StoredCitizen
    return typeof v.userId === 'string' && typeof v.username === 'string'
      ? v
      : null
  } catch {
    return null
  }
}

async function readCitizen(): Promise<StoredCitizen | null> {
  return parseCitizen(await redis.get(FK.citizen))
}

function toView(c: StoredCitizen, userId: string | null): CitizenView {
  return {
    week: c.week,
    username: c.username,
    score: c.score,
    games: c.games,
    fromDay: c.fromDay,
    toDay: c.toDay,
    label: c.label,
    pickedAt: c.pickedAt,
    podium: c.podium,
    isYou: userId !== null && c.userId === userId,
  }
}

async function saveCitizen(c: StoredCitizen): Promise<void> {
  const json = JSON.stringify(c)
  await redis.set(FK.citizen, json)
  await touch(FK.citizen, CITIZEN_TTL_SECONDS)
  await redis.hSet(FK.history, {[c.week]: json})
  await redis.zAdd(FK.historyIdx, {member: c.week, score: c.pickedAt})
  // Keep the newest HISTORY_MAX picks no older than the user-data retention window.
  const cutoff = Date.now() - userDataTtlSeconds * 1000
  const all = await redis.zRange(FK.historyIdx, 0, -1, {by: 'rank'})
  const drop = all
    .filter((e, i) => e.score < cutoff || i < all.length - HISTORY_MAX)
    .map(e => e.member)
  if (drop.length > 0) {
    await redis.zRem(FK.historyIdx, drop)
    await redis.hDel(FK.history, drop)
  }
  await touch(FK.history)
  await touch(FK.historyIdx)
}

async function readHistory(): Promise<StoredCitizen[]> {
  const idx = await redis.zRange(FK.historyIdx, 0, HISTORY_MAX - 1, {
    by: 'rank',
    reverse: true,
  })
  const out: StoredCitizen[] = []
  for (const e of idx) {
    const c = parseCitizen(await redis.hGet(FK.history, e.member))
    if (c) out.push(c)
  }
  return out
}

// ------------------------------------------------------------------ weekly winner

type DaySrc = {
  day: number
  key: string
  /** Players read from the top (userId -> score). */
  read: Map<string, number>
  /** True when every player of that day was read. */
  complete: boolean
  /** Any unread player scored at most this much that day. */
  floor: number
}

type Ranked = {userId: string; username: string; score: number; games: number}

function better(a: Ranked, b: Ranked): number {
  return (
    b.score - a.score ||
    b.games - a.games ||
    (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0)
  )
}

async function loadDays(days: number[], n: number): Promise<DaySrc[]> {
  return Promise.all(
    days.map(async day => {
      const key = K.leaderboard(day)
      const total = await redis.zCard(key)
      const top =
        total > 0
          ? await redis.zRange(key, 0, n - 1, {by: 'rank', reverse: true})
          : []
      const read = new Map(top.map(t => [t.member, t.score]))
      const complete = read.size >= total
      const last = top[top.length - 1]
      return {
        day,
        key,
        read,
        complete,
        floor: complete ? 0 : (last?.score ?? 0),
      }
    }),
  )
}

async function nameOf(userId: string, days: number[]): Promise<string | null> {
  for (const day of days) {
    const n = await redis.hGet(K.lbNames(day), userId)
    if (n) return n
  }
  return (await redis.hGet(K.usernames, userId)) ?? null
}

/**
 * Top PODIUM players by total score over `days`, with bounded reads: reads the top n of each
 * day, computes exact totals (zScore) only for candidates whose upper bound can still make the
 * podium, and grows n until no unread player can beat the podium.
 */
async function weeklyPodium(days: number[]): Promise<Ranked[]> {
  let result: Ranked[] = []
  for (const [pass, n] of PAGE_SIZES.entries()) {
    const srcs = await loadDays(days, n)
    const partial = new Map<string, number>()
    for (const s of srcs) {
      for (const [u, sc] of s.read) partial.set(u, (partial.get(u) ?? 0) + sc)
    }
    const upper = (u: string): number => {
      let v = partial.get(u) ?? 0
      for (const s of srcs) if (!s.complete && !s.read.has(u)) v += s.floor
      return v
    }
    const cands = [...partial.keys()]
      .map(u => ({u, up: upper(u)}))
      .sort((a, b) => b.up - a.up)

    const exact: Ranked[] = []
    for (const {u, up} of cands) {
      const kth = exact[PODIUM - 1]
      if (kth && up < kth.score) break
      let score = 0
      const played: number[] = []
      for (const s of srcs) {
        const known = s.read.get(u)
        const sc =
          known !== undefined
            ? known
            : s.complete
              ? undefined
              : await redis.zScore(s.key, u)
        if (sc !== undefined) {
          score += sc
          played.push(s.day)
        }
      }
      if (score <= 0) continue
      const username = await nameOf(u, played)
      if (!username) continue
      // A player banned from answering is not celebrated community-wide.
      if (await isAnswerBanned(u, username)) continue
      exact.push({userId: u, username, score, games: played.length})
      exact.sort(better)
    }

    result = exact.slice(0, PODIUM)
    const outsider = srcs.reduce((a, s) => a + (s.complete ? 0 : s.floor), 0)
    const kth = result[Math.min(PODIUM, result.length) - 1]
    if (srcs.every(s => s.complete) || (kth && outsider < kth.score)) break
    if (pass === PAGE_SIZES.length - 1) {
      console.warn(
        `${ID}: weekly podium not fully proven (outsider bound ${outsider}); using best effort`,
      )
    }
  }
  return result
}

const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

function shortDate(ms: number): string {
  const d = new Date(ms)
  return `${months[d.getUTCMonth()] ?? ''} ${d.getUTCDate()}`
}

async function windowLabel(fromDay: number, toDay: number): Promise<string> {
  const [a, b] = await Promise.all([getDayMeta(fromDay), getDayMeta(toDay)])
  if (!a?.startedAt || !b?.startedAt) return ''
  const from = shortDate(a.startedAt)
  const to = shortDate(b.startedAt)
  return from === to ? from : `${from} to ${to}`
}

function runDateKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10)
}

type PickResult =
  | {status: 'picked'; citizen: StoredCitizen}
  | {status: 'already' | 'too-early' | 'no-players'}

/** Picks the Citizen of the Week for the last WINDOW_DAYS finished game days. */
async function pickCitizen(force: boolean): Promise<PickResult> {
  const now = Date.now()
  const currentDay = await getCurrentDay()
  const toDay = currentDay - 1
  if (toDay < 1) return {status: 'too-early'}
  const fromDay = Math.max(1, toDay - WINDOW_DAYS + 1)
  const week = `d${fromDay}-${toDay}`

  const prev = await readCitizen()
  if (!force) {
    if (prev?.week === week) return {status: 'already'}
    const fresh = await redis.hSetNX(FK.runs, runDateKey(now), week)
    await touch(FK.runs, 14 * 24 * 60 * 60)
    if (!fresh) return {status: 'already'}
  }

  const days: number[] = []
  for (let d = toDay; d >= fromDay; d--) days.push(d)
  const podium = await weeklyPodium(days)
  const winner = podium[0]
  const enabled = await flairEnabled()

  if (!winner) {
    await redis.del(FK.citizen)
    // Take the old citizen flair back whatever the setting says now.
    if (prev?.flairApplied) await revertCitizenFlair(prev, enabled)
    if (!enabled) await sweepOwnedFlairs(SWEEP_BATCH)
    return {status: 'no-players'}
  }

  const citizen: StoredCitizen = {
    week,
    userId: winner.userId,
    username: winner.username,
    score: Math.round(winner.score),
    games: winner.games,
    fromDay,
    toDay,
    label: await windowLabel(fromDay, toDay),
    pickedAt: now,
    podium: podium.map(
      (p): CitizenEntry => ({
        username: p.username,
        score: Math.round(p.score),
        games: p.games,
      }),
    ),
    flairApplied: false,
  }

  // The previous citizen's flair is taken back regardless of the setting (only the new
  // award depends on it): a flair claiming "Citizen of the Week" must not outlive the week.
  if (prev?.flairApplied && (!enabled || prev.userId !== citizen.userId)) {
    await revertCitizenFlair(prev, enabled)
  }
  if (!enabled) await sweepOwnedFlairs(SWEEP_BATCH)
  if (enabled) {
    const r = await writeFlair(
      citizen.userId,
      citizen.username,
      CITIZEN_FLAIR_TEXT,
    )
    citizen.flairApplied = r.skipped === null
  }
  await saveCitizen(citizen)
  console.log(
    `${ID}: citizen of the week ${week} = u/${citizen.username} (${citizen.score} pts, ${citizen.games} games, flair ${citizen.flairApplied})`,
  )
  return {status: 'picked', citizen}
}

/**
 * The previous citizen goes back to their streak flair (or none) — only if the flair is still
 * ours. `ignoreOptOut` only lets Agora take its own flair back: with flair rewards off or the
 * player opted out, the flair is cleared, never replaced by a new one.
 */
async function revertCitizenFlair(
  prev: StoredCitizen,
  enabled: boolean,
): Promise<void> {
  const user = await readUser(prev.userId)
  if (!isCitizenFlairText(user.ourText)) return
  const back =
    enabled && !user.optOut && user.milestone > 0
      ? streakFlairText(user.milestone)
      : null
  await writeFlair(prev.userId, user.username || prev.username, back, {
    ignoreOptOut: back === null,
  })
}

/** Players whose Agora flair is taken back per scheduler run / mod menu press. */
const SWEEP_BATCH = 100

/**
 * Removes Agora's flairs (only where the player still wears exactly the text Agora set) from
 * up to `limit` players of the owned index. Used when flair rewards are off. Returns how many
 * index entries were processed and how many remain.
 */
async function sweepOwnedFlairs(
  limit: number,
): Promise<{removed: number; processed: number; remaining: number}> {
  let removed = 0
  let processed = 0
  try {
    const batch = await redis.zRange(FK.owned, 0, limit - 1, {by: 'rank'})
    for (const e of batch) {
      processed++
      const user = await readUser(e.member)
      if (!user.ourText || !user.username) {
        await redis.zRem(FK.owned, [e.member])
        continue
      }
      const r = await writeFlair(e.member, user.username, null, {
        ignoreOptOut: true,
      })
      if (r.change === 'removed') removed++
      // On a transient error keep the entry for the next sweep (moved to the back).
      if (r.skipped === 'error') {
        await redis.zAdd(FK.owned, {member: e.member, score: Date.now()})
      } else {
        await redis.zRem(FK.owned, [e.member])
      }
    }
  } catch (err) {
    console.error(`${ID}: flair sweep failed`, err)
  }
  const remaining = await redis.zCard(FK.owned).catch(() => 0)
  if (processed > 0) {
    console.log(
      `${ID}: flair sweep removed ${removed} of ${processed}; ${remaining} left`,
    )
  }
  return {removed, processed, remaining}
}

// ------------------------------------------------------------------ state + finish

async function buildState(
  userId: string | null,
  streakCurrent: number,
): Promise<FlairState> {
  const [enabled, citizen, user] = await Promise.all([
    flairEnabled(),
    readCitizen(),
    userId ? readUser(userId) : Promise.resolve(null),
  ])
  return {
    enabled,
    citizen: citizen ? toView(citizen, userId) : null,
    me: user ? toMe(user, streakCurrent) : null,
  }
}

onStateExtras(ID, async c => buildState(c.userId, c.streak.current))

onFinish(ID, async c => {
  let user = await readUser(c.userId)
  let award: FlairAward | null = null

  // Streaks only move on today's post.
  if (c.postDay === c.currentDay) {
    const m = milestoneFor(c.streak.current)
    if (m > user.milestone) {
      await writeUser(c.userId, {
        milestone: String(m),
        ...(c.username ? {username: c.username} : {}),
      })
      user = {...user, milestone: m}
      award = {
        milestone: m,
        text: streakFlairText(m),
        applied: false,
        skipped: null,
      }
    }
  }

  const [enabled, citizen] = await Promise.all([flairEnabled(), readCitizen()])
  const desired = desiredText(user, citizen, c.userId)
  let skipped: FlairSkip | null = null
  let applied = false

  if (!enabled) {
    skipped = 'disabled'
    // Flair rewards were turned off: take back a flair Agora still owns.
    if (user.ourText && c.username) {
      await writeFlair(c.userId, c.username, null, {ignoreOptOut: true})
    }
  } else if (!c.username) skipped = 'no-username'
  else if (user.optOut) skipped = 'opted-out'
  else if (!desired && user.ourText) {
    // e.g. a citizen flair whose week ended without a new pick.
    await writeFlair(c.userId, c.username, null)
  } else if (desired && desired !== user.ourText) {
    // A known custom flair is only re-checked when there is something new to offer.
    if (user.custom && !award) skipped = 'custom'
    else {
      const r = await writeFlair(c.userId, c.username, desired)
      skipped = r.skipped
      applied = r.skipped === null
    }
  } else if (desired && desired === user.ourText) {
    applied = true
  }

  if (award) {
    const isStreakFlair = desired === award.text
    award.applied = applied && isStreakFlair
    award.skipped = skipped ?? (isStreakFlair ? null : 'citizen')
  }

  const state = await buildState(c.userId, c.streak.current)
  return {...state, award}
})

// ------------------------------------------------------------------ routes

registerRoute(`api/f/${ID}/citizens`, 'GET', async req => {
  const [enabled, current, past] = await Promise.all([
    flairEnabled(),
    readCitizen(),
    readHistory(),
  ])
  const rsp: CitizenHistoryRsp = {
    enabled,
    current: current ? toView(current, req.userId) : null,
    past: past
      .filter(p => p.week !== current?.week)
      .map(p => toView(p, req.userId)),
  }
  return rsp
})

registerRoute(`api/f/${ID}/prefs`, 'POST', async req => {
  if (!req.userId || !req.username) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to change your flair settings.',
    )
  }
  const optOut = req.body.optOut
  if (typeof optOut !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Missing optOut (true or false).')
  }
  await rateLimit(req.userId)
  const userId = req.userId
  const username = req.username

  await writeUser(userId, {optOut: optOut ? '1' : '0', username})
  const enabled = await flairEnabled()
  let result: WriteResult = {change: 'none', skipped: null}

  if (optOut) {
    // Take back only a flair that is still ours; a custom one stays untouched.
    const user = await readUser(userId)
    if (user.ourText) {
      result = await writeFlair(userId, username, null, {ignoreOptOut: true})
    }
  } else {
    await writeUser(userId, {custom: '0'})
    const [user, citizen] = await Promise.all([readUser(userId), readCitizen()])
    const desired = desiredText(user, citizen, userId)
    if (!enabled) result = {change: 'none', skipped: 'disabled'}
    else if (desired) result = await writeFlair(userId, username, desired)
  }

  const streakCurrent = toInt(await redis.hGet(K.streak(userId), 'current'))
  const lastDay = toInt(await redis.hGet(K.streak(userId), 'lastDay'))
  const alive = lastDay >= req.currentDay - 1 ? streakCurrent : 0
  const rsp: FlairPrefsRsp = {
    me: toMe(await readUser(userId), alive),
    change: result.change,
    skipped: result.skipped,
  }
  return rsp
})

// Scheduler (cron, Sunday 00:30 UTC): never throws, so the task is not retried in a loop.
registerRoute(`internal/f/${ID}/citizen-weekly`, 'POST', async () => {
  try {
    const out = await pickCitizen(false)
    console.log(`${ID}: weekly citizen run: ${out.status}`)
  } catch (err) {
    console.error(
      `${ID}: weekly citizen failed; ${err instanceof Error ? err.stack : err}`,
    )
  }
  return {}
})

function toast(text: string, success = false): UiResponse {
  return {showToast: {text, appearance: success ? 'success' : 'neutral'}}
}

// Mod menu: take back every flair Agora set (only where it is still exactly Agora's text).
registerRoute(`internal/f/${ID}/menu-clear`, 'POST', async () => {
  if (!(await isModerator())) return toast('Only moderators can do this.')
  try {
    const enabled = await flairEnabled()
    const r = await sweepOwnedFlairs(SWEEP_BATCH * 2)
    const more =
      r.remaining > 0
        ? ` ${r.remaining} more to check. Run this again.`
        : ' All done.'
    const warn = enabled
      ? ' Flair rewards are still on, so players get them back when they next finish; turn the setting off first.'
      : ''
    return toast(
      `Removed ${r.removed} Agora ${r.removed === 1 ? 'flair' : 'flairs'}.${more}${warn}`,
      r.remaining === 0,
    )
  } catch (err) {
    console.error(
      `${ID}: menu clear failed; ${err instanceof Error ? err.stack : err}`,
    )
    return toast('Could not remove the flairs. Try again later.')
  }
})

// Mod menu: pick (or re-pick) the Citizen of the Week now, for the last 7 game days.
registerRoute(`internal/f/${ID}/menu-pick`, 'POST', async () => {
  if (!(await isModerator())) return toast('Only moderators can do this.')
  try {
    const out = await pickCitizen(true)
    if (out.status === 'picked') {
      const c = out.citizen
      const flair = c.flairApplied ? ' Flair set.' : ''
      return toast(
        `Citizen of the Week: u/${c.username} (${c.score} pts over ${c.games} ${c.games === 1 ? 'game' : 'games'}).${flair}`,
        true,
      )
    }
    if (out.status === 'too-early') {
      return toast('No finished game days yet. Try again after a rollover.')
    }
    return toast('Nobody finished a game in the last 7 days.')
  } catch (err) {
    console.error(
      `${ID}: menu pick failed; ${err instanceof Error ? err.stack : err}`,
    )
    return toast('Could not pick the Citizen of the Week. Try again later.')
  }
})

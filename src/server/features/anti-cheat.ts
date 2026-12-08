// Feature "anti-cheat": flags suspicious games for moderator review. Never punishes on its own.
//
// - onGuessExtras (timing): records the first guess time per player/post and counts guesses per
//   wall-clock second. More than MAX_GUESSES_PER_SECOND in one second flags 'guess_burst'.
// - onFinish: a won (every tile found) game whose first-to-last guess time is under
//   FAST_FINISH_MS flags 'fast_finish'. Score, elapsed time and guess count are kept with the flag.
// - Flags (per user + post day, with every reason and its time) wait in a pending queue that only
//   moderators can read, through a hub panel (GET panel). Mods approve a game or ban the player
//   from the leaderboard (POST decide); bans can be lifted (POST unban). Every decision stores the
//   moderator, time and an optional note (filtered like answers).
// - Bans are enforced read-side through onLeaderboardHide: the core leaderboard skips banned
//   players (their stored scores are untouched, so lifting a ban restores them).
// - Everything is user data: flags, timings and bans expire after userDataTtlSeconds.
import {redis} from '@devvit/web/server'
import {
  ANTI_CHEAT_ID,
  ANTI_CHEAT_NOTE_MAX,
  ANTI_CHEAT_PAGE,
  type AntiCheatActionRsp,
  type AntiCheatBanView,
  type AntiCheatDecision,
  AntiCheatEndpoint,
  type AntiCheatExtras,
  type AntiCheatFlagView,
  type AntiCheatPanelRsp,
  type AntiCheatReason,
  type AntiCheatReasonCode,
  type AntiCheatStatus,
  FAST_FINISH_MS,
  formatSeconds,
  MAX_GUESSES_PER_SECOND,
} from '../../shared/features/anti-cheat.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onGuessExtras,
  onLeaderboardHide,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'

const ID = ANTI_CHEAT_ID
/** Mod panel write actions per moderator per minute. */
export const ACTIONS_PER_MINUTE = 30
/** Pending / decided entries kept in their indexes (oldest dropped first). */
export const QUEUE_MAX = 500
/** Bans listed in the panel. */
const BANS_SHOWN = 100
/** A won game needs at least this many found tiles to be judged (tiny boards are skipped). */
export const MIN_TILES_FOR_FAST_FLAG = 3
/** Seconds a per-second burst bucket lives. */
const BURST_BUCKET_TTL = 5

const USER_ID_RE = /^t2_[a-z0-9]{1,24}$/i
const MAX_DAY = 1_000_000

export const ACK = {
  /** hash: first (epoch ms), count. Per player + post day. TTL userDataTtlSeconds. */
  timing: (postDay: number, userId: string) =>
    `agora:f:anti-cheat:timing:${postDay}:${userId}`,
  /** string counter: guesses in one wall-clock second. TTL a few seconds. */
  burst: (postDay: number, userId: string, second: number) =>
    `agora:f:anti-cheat:burst:${postDay}:${userId}:${second}`,
  /**
   * hash: status, username, flaggedAt, r:<code> (JSON AntiCheatReason), score, elapsedMs,
   * guesses, decidedBy, decidedAt, note. TTL userDataTtlSeconds.
   */
  flag: (postDay: number, userId: string) =>
    `agora:f:anti-cheat:flag:${postDay}:${userId}`,
  /** zset: "<postDay>:<userId>" -> flaggedAt, flags awaiting a decision. */
  queue: 'agora:f:anti-cheat:queue',
  /** zset: "<postDay>:<userId>" -> decidedAt, recent decisions. */
  decided: 'agora:f:anti-cheat:decided',
  /** string JSON BanRecord; expires when the ban lapses. */
  ban: (userId: string) => `agora:f:anti-cheat:ban:${userId}`,
  /** zset: userId -> ban expiry (epoch ms). Index of active bans. */
  bans: 'agora:f:anti-cheat:bans',
  /** string counter with TTL: per-mod action bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:anti-cheat:rl:${userId}:${minute}`,
}

type BanRecord = AntiCheatBanView

// ------------------------------------------------------------------ pure helpers

/** "<postDay>:<userId>" index member. */
export const memberOf = (postDay: number, userId: string) =>
  `${postDay}:${userId}`

export function parseMember(
  m: string,
): {postDay: number; userId: string} | null {
  const i = m.indexOf(':')
  if (i <= 0) return null
  const postDay = Number(m.slice(0, i))
  const userId = m.slice(i + 1)
  if (!Number.isSafeInteger(postDay) || postDay < 0 || !USER_ID_RE.test(userId))
    return null
  return {postDay, userId}
}

/** Fast-finish verdict for a finished game, or null when it looks fine (or can't be judged). */
export function assessFinish(a: {
  status: string
  foundCount: number
  firstGuessAt: number | null
  now: number
}): AntiCheatReason | null {
  if (a.status !== 'won') return null
  if (a.foundCount < MIN_TILES_FOR_FAST_FLAG) return null
  if (a.firstGuessAt === null || !Number.isFinite(a.firstGuessAt)) return null
  const elapsed = a.now - a.firstGuessAt
  if (elapsed < 0 || elapsed >= FAST_FINISH_MS) return null
  return {
    code: 'fast_finish',
    detail: `Perfect board (${a.foundCount} answers) in ${formatSeconds(elapsed)}`,
    at: a.now,
  }
}

/** Burst verdict for the n-th guess in one second; fires once, on the first excess guess. */
export function assessBurst(
  countThisSecond: number,
  now: number,
): AntiCheatReason | null {
  if (countThisSecond !== MAX_GUESSES_PER_SECOND + 1) return null
  return {
    code: 'guess_burst',
    detail: `More than ${MAX_GUESSES_PER_SECOND} guesses within one second`,
    at: now,
  }
}

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

const REASON_CODES: readonly AntiCheatReasonCode[] = [
  'fast_finish',
  'guess_burst',
]
const STATUSES: readonly AntiCheatStatus[] = ['pending', 'approved', 'banned']

function num(v: string | undefined): number | null {
  if (v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Flag hash -> view (null when the hash is empty or carries no valid reason). */
export function toFlagView(
  postDay: number,
  userId: string,
  h: Record<string, string>,
  banned: boolean,
): AntiCheatFlagView | null {
  const reasons: AntiCheatReason[] = []
  for (const code of REASON_CODES) {
    const r = parseJson<AntiCheatReason>(h[`r:${code}`])
    if (r && typeof r.detail === 'string' && typeof r.at === 'number') {
      reasons.push({code, detail: r.detail.slice(0, 200), at: r.at})
    }
  }
  if (reasons.length === 0) return null
  reasons.sort((a, b) => a.at - b.at)
  const status = STATUSES.includes(h.status as AntiCheatStatus)
    ? (h.status as AntiCheatStatus)
    : 'pending'
  return {
    postDay,
    userId,
    username: h.username ?? '',
    reasons,
    status,
    score: num(h.score),
    elapsedMs: num(h.elapsedMs),
    guesses: num(h.guesses) ?? 0,
    flaggedAt: num(h.flaggedAt) ?? reasons[0]?.at ?? 0,
    decidedBy: h.decidedBy || null,
    decidedAt: num(h.decidedAt),
    note: h.note ?? '',
    banned,
  }
}

/** Single-line, control-free, length-capped note. */
export function cleanNote(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, ANTI_CHEAT_NOTE_MAX)
  )
}

// ------------------------------------------------------------------ bans (public helpers)

/**
 * True while `userId` is banned from the leaderboard by a moderator. Fails open (false) on a
 * Redis error so a transient fault never hides an honest score.
 */
export async function isLeaderboardBanned(
  userId: string | null | undefined,
): Promise<boolean> {
  if (!userId) return false
  try {
    return (await redis.exists(ACK.ban(userId))) > 0
  } catch (err) {
    console.error('anti-cheat: ban lookup failed', err)
    return false
  }
}

/** The subset of `userIds` currently banned from the leaderboard (one MGET). */
export async function leaderboardBannedIds(
  userIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(userIds.filter(Boolean))]
  if (ids.length === 0) return new Set()
  try {
    const vals = await redis.mGet(ids.map(ACK.ban))
    return new Set(
      ids.filter(
        (_, i) => vals[i] !== null && vals[i] !== undefined && vals[i] !== '',
      ),
    )
  } catch (err) {
    console.error('anti-cheat: ban lookup failed', err)
    return new Set()
  }
}

// ------------------------------------------------------------------ recording

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`anti-cheat: expire ${key} failed`, err)
  }
}

async function trimIndex(key: string, now: number): Promise<void> {
  try {
    await redis.zRemRangeByScore(key, 0, now - userDataTtlSeconds * 1000)
    await redis.zRemRangeByRank(key, 0, -(QUEUE_MAX + 1))
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`anti-cheat: trimming ${key} failed`, err)
  }
}

/**
 * Adds `reason` to the player's flag for `postDay` (each reason code once). A new reason re-opens
 * an approved flag for review; a banned flag stays banned. Returns true when the reason is new.
 */
export async function recordFlag(
  postDay: number,
  userId: string,
  username: string | null,
  reason: AntiCheatReason,
  stats: {score?: number; elapsedMs?: number | null; guesses?: number} = {},
): Promise<boolean> {
  const key = ACK.flag(postDay, userId)
  const fresh =
    (await redis.hSetNX(key, `r:${reason.code}`, JSON.stringify(reason))) === 1
  await redis.hSetNX(key, 'flaggedAt', String(reason.at))
  const fields: Record<string, string> = {}
  if (username) fields.username = username.slice(0, 40)
  if (stats.score !== undefined) fields.score = String(stats.score)
  if (stats.elapsedMs !== undefined && stats.elapsedMs !== null)
    fields.elapsedMs = String(stats.elapsedMs)
  if (stats.guesses !== undefined) fields.guesses = String(stats.guesses)
  if (fresh) {
    const status = await redis.hGet(key, 'status')
    if (status !== 'banned') {
      fields.status = 'pending'
      const member = memberOf(postDay, userId)
      await redis.zAdd(ACK.queue, {member, score: reason.at})
      await redis.zRem(ACK.decided, [member])
      await trimIndex(ACK.queue, reason.at)
    }
  }
  if (Object.keys(fields).length > 0) await redis.hSet(key, fields)
  await expireSafe(key, userDataTtlSeconds)
  if (fresh) {
    console.log(
      `anti-cheat: flagged ${userId} day ${postDay} (${reason.code}: ${reason.detail})`,
    )
  }
  return fresh
}

async function noteGuess(
  postDay: number,
  userId: string,
  username: string | null,
  now: number,
): Promise<void> {
  const timing = ACK.timing(postDay, userId)
  const burst = ACK.burst(postDay, userId, Math.floor(now / 1000))
  const [firstSet, , n] = await Promise.all([
    redis.hSetNX(timing, 'first', String(now)),
    redis.hIncrBy(timing, 'count', 1),
    redis.incrBy(burst, 1),
  ])
  await Promise.all([
    firstSet === 1 ? expireSafe(timing, userDataTtlSeconds) : undefined,
    n === 1 ? expireSafe(burst, BURST_BUCKET_TTL) : undefined,
  ])
  const reason = assessBurst(n, now)
  if (reason) await recordFlag(postDay, userId, username, reason)
}

// ------------------------------------------------------------------ panel

function requireUser(req: FeatureReq): string {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  return req.username
}

async function requireMod(req: FeatureReq): Promise<string> {
  const name = requireUser(req)
  if (!(await isModerator(name))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can review flagged games.',
    )
  }
  return name
}

async function rateLimit(userId: string, now: number): Promise<void> {
  const key = ACK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  if (n > ACTIONS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many review actions. Try again in a minute.',
    )
  }
}

async function readIndex(
  key: string,
  banned: (ids: readonly string[]) => Promise<Set<string>>,
): Promise<AntiCheatFlagView[]> {
  const rows = await redis.zRange(key, 0, ANTI_CHEAT_PAGE - 1, {
    by: 'rank',
    reverse: true,
  })
  const parsed = rows
    .map(r => ({member: r.member, p: parseMember(r.member)}))
    .filter(x => x.p !== null) as {
    member: string
    p: {postDay: number; userId: string}
  }[]
  const bad = rows.filter(r => !parseMember(r.member)).map(r => r.member)
  const hashes = await Promise.all(
    parsed.map(x => redis.hGetAll(ACK.flag(x.p.postDay, x.p.userId))),
  )
  const bans = await banned(parsed.map(x => x.p.userId))
  const out: AntiCheatFlagView[] = []
  parsed.forEach((x, i) => {
    const v = toFlagView(
      x.p.postDay,
      x.p.userId,
      hashes[i] ?? {},
      bans.has(x.p.userId),
    )
    if (v) out.push(v)
    else bad.push(x.member) // expired flag
  })
  if (bad.length > 0) await redis.zRem(key, bad)
  return out
}

async function listBans(now: number): Promise<AntiCheatBanView[]> {
  await redis.zRemRangeByScore(ACK.bans, 0, now)
  const rows = await redis.zRange(ACK.bans, 0, BANS_SHOWN - 1, {by: 'rank'})
  if (rows.length === 0) return []
  const vals = await redis.mGet(rows.map(r => ACK.ban(r.member)))
  const out: AntiCheatBanView[] = []
  const stale: string[] = []
  rows.forEach((r, i) => {
    const rec = parseJson<BanRecord>(vals[i])
    if (!rec || typeof rec.until !== 'number' || rec.until <= now) {
      stale.push(r.member)
      return
    }
    out.push(rec)
  })
  if (stale.length > 0) await redis.zRem(ACK.bans, stale)
  return out.sort((a, b) => b.at - a.at)
}

export async function buildPanel(now: number): Promise<AntiCheatPanelRsp> {
  await redis.zRemRangeByScore(ACK.queue, 0, now - userDataTtlSeconds * 1000)
  const bans = await listBans(now)
  const bannedIds = new Set(bans.map(b => b.userId))
  const banned = async (ids: readonly string[]) => {
    const missing = ids.filter(id => !bannedIds.has(id))
    const more = await leaderboardBannedIds(missing)
    return new Set([...ids.filter(id => bannedIds.has(id)), ...more])
  }
  const [pending, decided] = await Promise.all([
    readIndex(ACK.queue, banned),
    readIndex(ACK.decided, banned),
  ])
  return {
    pending: pending.filter(f => f.status === 'pending'),
    decided: decided.filter(f => f.status !== 'pending'),
    bans,
    thresholds: {
      fastFinishMs: FAST_FINISH_MS,
      maxGuessesPerSecond: MAX_GUESSES_PER_SECOND,
    },
  }
}

function readPostDay(v: unknown): number {
  if (
    typeof v !== 'number' ||
    !Number.isSafeInteger(v) ||
    v < 0 ||
    v > MAX_DAY
  ) {
    throw new FeatureError(400, 'empty', 'Pick a flagged game.')
  }
  return v
}

function readUserId(v: unknown): string {
  if (typeof v !== 'string' || !USER_ID_RE.test(v)) {
    throw new FeatureError(400, 'empty', 'Pick a player.')
  }
  return v
}

function readNote(v: unknown): string {
  if (v !== undefined && v !== null && typeof v !== 'string') {
    throw new FeatureError(400, 'empty', 'The note must be text.')
  }
  if (typeof v === 'string' && v.length > ANTI_CHEAT_NOTE_MAX * 4) {
    throw new FeatureError(400, 'too_long', 'That note is too long.')
  }
  const note = cleanNote(v)
  if (!note) return ''
  const f = filterAnswer(note, ANTI_CHEAT_NOTE_MAX)
  if (!f.ok) {
    throw new FeatureError(
      400,
      f.code === 'too_long' ? 'too_long' : 'blocked',
      f.reason,
    )
  }
  // The filter only vets the note; keep the moderator's own wording (it may re-case text).
  return note
}

function readAction(v: unknown): AntiCheatDecision {
  if (v !== 'approve' && v !== 'ban') {
    throw new FeatureError(400, 'empty', 'Choose approve or ban.')
  }
  return v
}

// ------------------------------------------------------------------ routes

registerRoute(AntiCheatEndpoint.Panel, 'GET', async req => {
  await requireMod(req)
  return buildPanel(Date.now())
})

registerRoute(AntiCheatEndpoint.Decide, 'POST', async req => {
  const mod = await requireMod(req)
  const postDay = readPostDay(req.body.postDay)
  const userId = readUserId(req.body.userId)
  const action = readAction(req.body.action)
  const note = readNote(req.body.note)
  const now = Date.now()
  await rateLimit(req.userId ?? mod, now)

  const key = ACK.flag(postDay, userId)
  const view = toFlagView(postDay, userId, await redis.hGetAll(key), false)
  if (!view) {
    throw new FeatureError(
      404,
      'not_found',
      'That flag no longer exists (it may have expired).',
    )
  }
  const status: AntiCheatStatus = action === 'ban' ? 'banned' : 'approved'
  await redis.hSet(key, {
    status,
    decidedBy: mod,
    decidedAt: String(now),
    note,
  })
  await expireSafe(key, userDataTtlSeconds)
  const member = memberOf(postDay, userId)
  await redis.zRem(ACK.queue, [member])
  await redis.zAdd(ACK.decided, {member, score: now})
  await trimIndex(ACK.decided, now)

  if (action === 'ban') {
    const rec: BanRecord = {
      userId,
      username: view.username,
      by: mod,
      at: now,
      until: now + userDataTtlSeconds * 1000,
      reason: [view.reasons.map(r => r.detail).join('; '), note]
        .filter(Boolean)
        .join('; ')
        .slice(0, 300),
      postDay,
    }
    await redis.set(ACK.ban(userId), JSON.stringify(rec))
    await expireSafe(ACK.ban(userId), userDataTtlSeconds)
    await redis.zAdd(ACK.bans, {member: userId, score: rec.until})
    await expireSafe(ACK.bans, userDataTtlSeconds)
  }
  console.log(
    `anti-cheat: ${mod} ${action === 'ban' ? 'banned' : 'approved'} ${userId} day ${postDay}${note ? ` (${note})` : ''}`,
  )
  const rsp: AntiCheatActionRsp = {ok: true, panel: await buildPanel(now)}
  return rsp
})

registerRoute(AntiCheatEndpoint.Unban, 'POST', async req => {
  const mod = await requireMod(req)
  const userId = readUserId(req.body.userId)
  const note = readNote(req.body.note)
  const now = Date.now()
  await rateLimit(req.userId ?? mod, now)
  if (!(await redis.exists(ACK.ban(userId)))) {
    await redis.zRem(ACK.bans, [userId])
    throw new FeatureError(404, 'not_found', 'That player is not banned.')
  }
  const rec = parseJson<BanRecord>(await redis.get(ACK.ban(userId)))
  await redis.del(ACK.ban(userId))
  await redis.zRem(ACK.bans, [userId])
  // Record the reversal on the flag that caused the ban, if it is still around.
  if (rec && typeof rec.postDay === 'number') {
    const key = ACK.flag(rec.postDay, userId)
    if ((await redis.exists(key)) > 0) {
      await redis.hSet(key, {
        status: 'approved',
        decidedBy: mod,
        decidedAt: String(now),
        note: note || 'Ban lifted',
      })
      await redis.zAdd(ACK.decided, {
        member: memberOf(rec.postDay, userId),
        score: now,
      })
    }
  }
  console.log(
    `anti-cheat: ${mod} lifted the leaderboard ban on ${userId}${note ? ` (${note})` : ''}`,
  )
  const rsp: AntiCheatActionRsp = {ok: true, panel: await buildPanel(now)}
  return rsp
})

// ------------------------------------------------------------------ hooks

onGuessExtras(ID, async c => {
  try {
    await noteGuess(c.postDay, c.userId, c.username, Date.now())
  } catch (err) {
    console.error('anti-cheat: guess timing failed', err)
  }
  return undefined
})

onLeaderboardHide(ID, leaderboardBannedIds)

onFinish(ID, async c => {
  try {
    const now = Date.now()
    const first = num(
      await redis.hGet(ACK.timing(c.postDay, c.userId), 'first'),
    )
    const foundCount = c.view.tiles.filter(t => t.found).length
    const elapsedMs = first !== null && now >= first ? now - first : null
    const stats = {score: c.score, elapsedMs, guesses: c.view.history.length}
    const reason = assessFinish({
      status: c.view.status,
      foundCount,
      firstGuessAt: first,
      now,
    })
    if (reason) {
      await recordFlag(c.postDay, c.userId, c.username, reason, stats)
      return undefined
    }
    // Already flagged (e.g. a guess burst): attach the final numbers for the reviewer.
    const key = ACK.flag(c.postDay, c.userId)
    if ((await redis.exists(key)) > 0) {
      const fields: Record<string, string> = {
        score: String(stats.score),
        guesses: String(stats.guesses),
      }
      if (elapsedMs !== null) fields.elapsedMs = String(elapsedMs)
      await redis.hSet(key, fields)
    }
  } catch (err) {
    console.error('anti-cheat: finish check failed', err)
  }
  return undefined
})

onStateExtras(ID, async c => {
  if (!c.userId || !c.username) return undefined
  if (!(await c.isMod())) return undefined
  const out: AntiCheatExtras = {
    isMod: true,
    pending: await redis.zCard(ACK.queue),
  }
  return out
})

// Feature "mod-dashboard": in-app moderator panel (toolbar 🛡️) + answer bans + audit log.
//
// - stateExtras: {isMod} so the client knows whether to show the panel button. Every route
//   re-checks isModerator on the server; the flag is only a UI hint.
// - GET panel: live day status (answers, close time, rollover lock/closed flags, last rollover,
//   post link, queue), a live preview of the top groups (clusterAnswers + saved mod decisions on a
//   bounded read of today's answers, cached for a few seconds), the decisions in effect, the
//   projected board, active answer bans and the latest audit entries.
// - POST reject: rejects / restores one group in today's mod decisions (same storage and
//   all-variant-keys rule as the "Review today's answers" form), only while the day is open.
// - POST ban / unban: per-username answer bans (1-30 days, stored with an expiry so they respect
//   the 30-day user-data rule), enforced by onAnswerGate on both user id and username.
// - Every panel action is appended to an audit log (zset by time, capped at MOD_AUDIT_MAX).
import {reddit, redis} from '@devvit/web/server'
import {
  applyModDecisions,
  buildBoard,
  clusterAnswers,
} from '../../cluster/index.ts'
import type {Cluster, ModDecisions} from '../../cluster/types.ts'
import {
  cleanUsername,
  MOD_AUDIT_MAX,
  MOD_AUDIT_PAGE,
  MOD_BAN_DAYS,
  MOD_BAN_REASON_MAX,
  MOD_DASHBOARD_ID,
  MOD_PREVIEW_SIZE,
  MOD_USERNAME_RE,
  type ModActionRsp,
  type ModAuditAction,
  type ModAuditEntry,
  type ModAuditRsp,
  type ModBanView,
  type ModClusterView,
  ModDashboardEndpoint,
  type ModDashboardExtras,
  type ModPanelRsp,
} from '../../shared/features/mod-dashboard.ts'
import {getBoard, getModDecisions} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {type DayMeta, getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onAnswerGate,
  onRollover,
  onStateExtras,
  registerRoute,
  runBoardConfig,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {isModerator} from '../perm.ts'
import {logModAction} from './mod-audit-log-store.ts'
import {postUrl} from './util.ts'

const ID = MOD_DASHBOARD_ID

/** Most answers read for the live preview (a very busy day is previewed from a sample). */
const PREVIEW_ANSWERS_MAX = 5000
const PREVIEW_SCAN_COUNT = 500
/** Preview cache lifetime: repeated panel opens stay cheap, edits still show within seconds. */
const PREVIEW_CACHE_SECONDS = 15
/** Same minimum as board.ts (MIN_REAL_TILES) for a real, non-seeded board. */
const MIN_REAL_TILES = 3
/** Panel write actions per moderator per minute. */
const ACTIONS_PER_MINUTE = 20
/** Bans shown / stored at most. */
const BANS_MAX = 500
const BANS_SHOWN = 100
/** Audit entries returned with the panel. */
const AUDIT_IN_PANEL = MOD_AUDIT_PAGE
const dayMs = 24 * 60 * 60 * 1000

export const BAN_MESSAGE =
  "You can't answer in this community's Agora right now."

export const MK = {
  /** string JSON PreviewCache with a short expiry. */
  preview: (day: number) => `agora:f:mod-dashboard:preview:${day}`,
  /** string JSON LastRollover (one record, overwritten each rollover; no user data). */
  lastRollover: 'agora:f:mod-dashboard:last-rollover',
  /** zset: member JSON ModAuditEntry, score epoch ms. Capped + pruned to userDataTtlSeconds. */
  audit: 'agora:f:mod-dashboard:audit',
  /** zset: lowercase username -> ban expiry (epoch ms). Index of active bans. */
  bans: 'agora:f:mod-dashboard:bans',
  /** string JSON BanRecord, expires when the ban ends. */
  banByName: (lower: string) => `agora:f:mod-dashboard:ban:u:${lower}`,
  /** string lowercase username, expires when the ban ends. */
  banById: (userId: string) => `agora:f:mod-dashboard:ban:id:${userId}`,
  /** string counter with TTL: per-mod action rate limit bucket. */
  rateLimit: (userId: string, minute: number) =>
    `agora:f:mod-dashboard:rl:${userId}:${minute}`,
}

type LastRollover = {
  fromDay: number
  toDay: number
  at: number
  seeded: boolean
  tiles: number
  answers: number
}

type BanRecord = ModBanView & {userId: string | null}

type PreviewCache = {
  preview: ModPanelRsp['preview']
  decisions: Omit<ModPanelRsp['decisions'], 'editable'>
}

// ------------------------------------------------------------------ helpers

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

/** Throws unless the requester is a logged-in moderator. Returns their username. */
async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can use the mod panel.',
    )
  }
  return req.username
}

async function rateLimit(userId: string): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const key = MK.rateLimit(userId, minute)
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > ACTIONS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many mod actions. Try again in a minute.',
    )
  }
}

/** Single-line, control-free, length-capped text for mod-only notes. */
function cleanNote(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
  )
}

/** Every key a cluster may be known by (mirrors mod.ts so decisions survive key changes). */
function keysOf(c: Cluster): string[] {
  const vs = Object.entries(c.variants)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k]) => k)
  return [...new Set([c.key, ...vs])]
}

function clusterOf(
  clusters: readonly Cluster[],
  key: string,
): Cluster | undefined {
  return (
    clusters.find(c => c.key === key) ??
    clusters.find(c => Object.hasOwn(c.variants, key))
  )
}

// ------------------------------------------------------------------ audit log

async function audit(
  mod: string,
  action: ModAuditAction,
  target: string,
  detail: string,
): Promise<void> {
  const now = Date.now()
  const entry: ModAuditEntry = {
    id: `${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    at: now,
    mod,
    action,
    target: target.slice(0, 80),
    detail: detail.slice(0, 200),
  }
  try {
    await logModAction({mod, action, target, detail, source: ID, at: now})
    await redis.zAdd(MK.audit, {member: JSON.stringify(entry), score: now})
    await redis.zRemRangeByScore(MK.audit, 0, now - userDataTtlSeconds * 1000)
    await redis.zRemRangeByRank(MK.audit, 0, -(MOD_AUDIT_MAX + 1))
    await redis.expire(MK.audit, userDataTtlSeconds)
  } catch (err) {
    console.error('mod-dashboard: audit write failed', err)
  }
}

async function readAudit(
  offset: number,
  count: number,
): Promise<{entries: ModAuditEntry[]; total: number}> {
  const [rows, total] = await Promise.all([
    redis.zRange(MK.audit, offset, offset + count - 1, {
      by: 'rank',
      reverse: true,
    }),
    redis.zCard(MK.audit),
  ])
  const entries: ModAuditEntry[] = []
  for (const r of rows) {
    const e = parseJson<ModAuditEntry>(r.member)
    if (e && typeof e.at === 'number') entries.push(e)
  }
  return {entries, total}
}

// ------------------------------------------------------------------ bans

/** True if this user is currently banned from answering (by id or by username). */
export async function isAnswerBanned(
  userId: string | null,
  username: string | null,
): Promise<boolean> {
  const keys: string[] = []
  if (userId) keys.push(MK.banById(userId))
  if (username) keys.push(MK.banByName(username.toLowerCase()))
  if (keys.length === 0) return false
  const vals = await redis.mGet(keys)
  return vals.some(v => v !== null && v !== undefined && v !== '')
}

/** Message for write paths other than answering (reports, votes, comments, predictions...). */
export const BAN_ACTION_MESSAGE =
  "You can't do that in this community's Agora right now."

/**
 * Throws a 403 'blocked' FeatureError when the caller is answer-banned. Call it from every
 * player write route whose effect other players can see (reports, prompt votes, comments...).
 */
export async function requireNotBanned(
  req: Pick<FeatureReq, 'userId' | 'username'>,
  message: string = BAN_ACTION_MESSAGE,
): Promise<void> {
  if (await isAnswerBanned(req.userId, req.username))
    throw new FeatureError(403, 'blocked', message)
}

async function listBans(now: number): Promise<ModBanView[]> {
  await redis.zRemRangeByScore(MK.bans, 0, now)
  const rows = await redis.zRange(MK.bans, 0, BANS_SHOWN - 1, {by: 'rank'})
  if (rows.length === 0) return []
  const vals = await redis.mGet(rows.map(r => MK.banByName(r.member)))
  const out: ModBanView[] = []
  const stale: string[] = []
  rows.forEach((r, i) => {
    const rec = parseJson<BanRecord>(vals[i])
    if (!rec || rec.until <= now) {
      stale.push(r.member)
      return
    }
    out.push({
      username: rec.username,
      by: rec.by,
      at: rec.at,
      until: rec.until,
      reason: rec.reason,
    })
  })
  if (stale.length) await redis.zRem(MK.bans, stale)
  return out.sort((a, b) => b.at - a.at)
}

// ------------------------------------------------------------------ preview

async function readAnswers(
  day: number,
): Promise<{answers: string[]; sampled: boolean}> {
  const key = K.answers(day)
  const count = await redis.hLen(key)
  if (count <= PREVIEW_ANSWERS_MAX) {
    return {answers: Object.values(await redis.hGetAll(key)), sampled: false}
  }
  const answers: string[] = []
  let cursor = 0
  do {
    const page = await redis.hScan(key, cursor, undefined, PREVIEW_SCAN_COUNT)
    for (const fv of page.fieldValues) answers.push(fv.value)
    cursor = page.cursor
  } while (cursor !== 0 && answers.length < PREVIEW_ANSWERS_MAX)
  return {answers: answers.slice(0, PREVIEW_ANSWERS_MAX), sampled: true}
}

/** Raw clusters + saved decisions + the "shown" list (merges applied, rejections kept). */
async function clusterState(day: number): Promise<{
  raw: Cluster[]
  shown: Cluster[]
  saved: ModDecisions | null
  answers: string[]
  sampled: boolean
}> {
  const [{answers, sampled}, saved] = await Promise.all([
    readAnswers(day),
    getModDecisions(day),
  ])
  const raw = clusterAnswers(answers)
  const shown = applyModDecisions(raw, {
    rejected: [],
    merges: saved?.merges ?? [],
  })
  return {raw, shown, saved, answers, sampled}
}

async function computePreview(day: number): Promise<PreviewCache> {
  const {raw, shown, saved, answers, sampled} = await clusterState(day)
  const cfg = await runBoardConfig({
    boardSize: limits.boardSize,
    minAnswersForRealBoard: limits.minAnswersForRealBoard,
    minClusterCount: limits.minClusterCount,
  })
  const effective = applyModDecisions(raw, saved)
  const built = buildBoard(effective, {
    size: cfg.boardSize,
    minCount: cfg.minClusterCount,
  })
  const projectedSeeded =
    answers.length < cfg.minAnswersForRealBoard ||
    built.tiles.length < MIN_REAL_TILES
  const tileKeys = new Set(built.tiles.map(t => t.key))
  const rankByKey = new Map(effective.map((c, i) => [c.key, i + 1]))
  let total = 0
  for (const c of shown) total += c.count

  const clusters: ModClusterView[] = shown.slice(0, MOD_PREVIEW_SIZE).map(c => {
    const rank = rankByKey.get(c.key) ?? null
    return {
      key: c.key,
      label: c.label,
      count: c.count,
      share: total > 0 ? Math.round((c.count / total) * 100) : 0,
      rank,
      rejected: rank === null,
      onBoard: !projectedSeeded && rank !== null && tileKeys.has(c.key),
      variants: Object.keys(c.variants).length,
    }
  })

  const rejectedLabels = new Set<string>()
  for (const k of saved?.rejected ?? []) {
    const c = clusterOf(shown, k)
    if (c) rejectedLabels.add(c.label)
  }
  const merges: {from: string; into: string}[] = []
  const seen = new Set<string>()
  for (const [from, into] of saved?.merges ?? []) {
    const f = clusterOf(raw, from)
    const t = clusterOf(raw, into)
    if (!f || !t || f === t) continue
    const id = `${f.key}\n${t.key}`
    if (seen.has(id)) continue
    seen.add(id)
    merges.push({from: f.label, into: t.label})
  }

  return {
    preview: {
      at: Date.now(),
      total,
      groups: shown.length,
      sampled,
      projectedSeeded,
      projectedTiles: projectedSeeded ? 0 : built.tiles.length,
      boardSize: cfg.boardSize,
      minAnswers: cfg.minAnswersForRealBoard,
      minCount: cfg.minClusterCount,
      clusters,
    },
    decisions: {rejected: [...rejectedLabels], merges},
  }
}

async function getPreview(day: number, fresh: boolean): Promise<PreviewCache> {
  if (!fresh) {
    const cached = parseJson<PreviewCache>(await redis.get(MK.preview(day)))
    if (cached?.preview && cached.decisions) return cached
  }
  const out = await computePreview(day)
  try {
    await redis.set(MK.preview(day), JSON.stringify(out), {
      expiration: new Date(Date.now() + PREVIEW_CACHE_SECONDS * 1000),
    })
  } catch (err) {
    console.error('mod-dashboard: preview cache write failed', err)
  }
  return out
}

// ------------------------------------------------------------------ panel

async function dayFlags(
  day: number,
): Promise<{closed: boolean; running: boolean; done: boolean}> {
  const [closed, lock, done] = await Promise.all([
    redis.exists(K.dayClosed(day)),
    redis.get(K.rolloverLock),
    redis.exists(K.rolloverDone(day)),
  ])
  return {closed: closed > 0, running: Boolean(lock), done: done > 0}
}

async function lastRolloverFor(
  currentDay: number,
  meta: DayMeta | null,
): Promise<ModPanelRsp['rollover']['last']> {
  if (currentDay <= 1) return null
  const [rec, board] = await Promise.all([
    redis
      .get(MK.lastRollover)
      .then(v => parseJson<LastRollover>(v))
      .catch(() => null),
    getBoard(currentDay - 1),
  ])
  const match = rec && rec.toDay === currentDay ? rec : null
  return {
    fromDay: currentDay - 1,
    toDay: currentDay,
    at: match?.at ?? meta?.startedAt ?? 0,
    seeded: board ? board.seeded : (match?.seeded ?? null),
    tiles: board ? board.tiles.length : (match?.tiles ?? null),
    answers: match?.answers ?? null,
  }
}

async function buildPanel(
  req: FeatureReq,
  fresh: boolean,
): Promise<ModPanelRsp> {
  const now = Date.now()
  const day = req.currentDay
  const [meta, flags, answerCount, preview, queueLen, queueHead, bans, log] =
    await Promise.all([
      getDayMeta(day),
      dayFlags(day),
      redis.hLen(K.answers(day)),
      getPreview(day, fresh),
      redis.zCard(K.promptQueue),
      redis.zRange(K.promptQueue, 0, 0, {by: 'rank'}),
      listBans(now),
      readAudit(0, AUDIT_IN_PANEL),
    ])
  const last = await lastRolloverFor(day, meta)

  const postDay = req.postDay
  const [board, players] = await Promise.all([
    getBoard(postDay - 1),
    redis.zCard(K.leaderboard(postDay)),
  ])

  return {
    now,
    subreddit: req.subreddit,
    day,
    prompt: meta?.prompt ?? '',
    promptSource: meta && meta.promptId === '' ? 'queue' : 'seed',
    answerCount,
    rollover: {
      closesAt: meta?.closesAt ?? 0,
      closed: flags.closed || flags.done,
      running: flags.running,
      postUrl: meta?.postId ? postUrl(req.subreddit, meta.postId) : null,
      last,
    },
    viewing: {
      postDay,
      isCurrentDay: postDay === day,
      boardDay: postDay - 1,
      hasBoard: board !== null,
      seeded: board?.seeded ?? false,
      tiles: board?.tiles.length ?? 0,
      removed: board?.removed.length ?? 0,
      players,
    },
    preview: preview.preview,
    decisions: {
      editable: !flags.closed && !flags.done && !flags.running,
      ...preview.decisions,
    },
    queue: {length: queueLen, next: queueHead[0]?.member ?? null},
    bans,
    audit: log.entries,
    auditTotal: log.total,
  }
}

// ------------------------------------------------------------------ actions

/** Read-modify-write of the day's rejected keys, guarded against concurrent edits and closing. */
async function updateRejected(
  day: number,
  keys: readonly string[],
  reject: boolean,
): Promise<void> {
  const closedError = new FeatureError(
    409,
    'closed',
    `Day ${day} is closing or closed, so its groups can no longer change. Use "Remove an answer from this board" on the next post.`,
  )
  for (let attempt = 0; attempt < 3; attempt++) {
    let tx: Awaited<ReturnType<typeof redis.watch>> | null = null
    try {
      tx = await redis.watch(K.modDecisions(day), K.dayClosed(day))
    } catch (err) {
      console.error('mod-dashboard: watch failed; plain write', err)
    }
    const flags = await dayFlags(day)
    if (flags.closed || flags.done || flags.running) {
      await tx?.unwatch()
      throw closedError
    }
    const saved = (await getModDecisions(day)) ?? {rejected: [], merges: []}
    const set = new Set(saved.rejected)
    for (const k of keys) {
      if (reject) set.add(k)
      else set.delete(k)
    }
    const next: ModDecisions = {rejected: [...set], merges: saved.merges}
    if (!tx) {
      await redis.set(K.modDecisions(day), JSON.stringify(next))
      return
    }
    try {
      await tx.multi()
      await tx.set(K.modDecisions(day), JSON.stringify(next))
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) return
    } catch (err) {
      console.error('mod-dashboard: decisions transaction failed', err)
    }
  }
  throw new FeatureError(
    409,
    'server',
    'Another moderator changed the decisions at the same time. Try again.',
  )
}

async function routeReject(req: FeatureReq): Promise<ModActionRsp> {
  const mod = await requireMod(req)
  await rateLimit(req.userId ?? '')
  const {day: rawDay, key, reject} = req.body
  if (typeof key !== 'string' || !key || key.length > 200) {
    throw new FeatureError(400, 'empty', 'Pick a group.')
  }
  if (typeof reject !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Say whether to reject or restore.')
  }
  const day = req.currentDay
  if (typeof rawDay !== 'number' || rawDay !== day) {
    throw new FeatureError(
      409,
      'closed',
      'The day has changed since the panel loaded. Refresh it.',
    )
  }
  const {shown} = await clusterState(day)
  const cluster = clusterOf(shown, key)
  if (!cluster) {
    throw new FeatureError(
      404,
      'not_found',
      'That group is no longer in today’s answers. Refresh the panel.',
    )
  }
  await updateRejected(day, keysOf(cluster), reject)
  await redis.del(MK.preview(day))
  await audit(
    mod,
    reject ? 'reject' : 'unreject',
    cluster.label,
    `Day ${day} · ${cluster.count} answer${cluster.count === 1 ? '' : 's'}`,
  )
  return {
    message: reject
      ? `Rejected “${cluster.label}”: it won't appear on Day ${day}'s board.`
      : `Restored “${cluster.label}”.`,
    panel: await buildPanel(req, true),
  }
}

async function routeBan(req: FeatureReq): Promise<ModActionRsp> {
  const mod = await requireMod(req)
  await rateLimit(req.userId ?? '')
  const name =
    typeof req.body.username === 'string'
      ? cleanUsername(req.body.username)
      : ''
  if (!MOD_USERNAME_RE.test(name)) {
    throw new FeatureError(400, 'empty', 'Enter a valid Reddit username.')
  }
  const days = req.body.days
  if (
    typeof days !== 'number' ||
    !(MOD_BAN_DAYS as readonly number[]).includes(days)
  ) {
    throw new FeatureError(400, 'empty', 'Pick a ban length.')
  }
  const reason = cleanNote(req.body.reason, MOD_BAN_REASON_MAX)
  const removeAnswer = req.body.removeAnswer === true
  const lower = name.toLowerCase()
  if (lower === mod.toLowerCase()) {
    throw new FeatureError(400, 'blocked', "You can't ban yourself.")
  }
  if (await isModerator(name)) {
    throw new FeatureError(
      400,
      'blocked',
      "Moderators can't be banned from answering.",
    )
  }

  let userId: string | null = null
  let display = name
  try {
    const user = await reddit.getUserByUsername(name)
    if (!user) {
      throw new FeatureError(404, 'not_found', `No Reddit user u/${name}.`)
    }
    userId = user.id
    display = user.username
  } catch (err) {
    if (err instanceof FeatureError) throw err
    // Lookup failure (suspended/shadowbanned accounts, API hiccup): ban by name only.
    console.error(`mod-dashboard: user lookup for ${name} failed`, err)
  }

  const now = Date.now()
  await redis.zRemRangeByScore(MK.bans, 0, now)
  const existing = await redis.zScore(MK.bans, lower)
  if (existing === undefined && (await redis.zCard(MK.bans)) >= BANS_MAX) {
    throw new FeatureError(
      409,
      'blocked',
      `The ban list is full (${BANS_MAX}). Lift some bans first.`,
    )
  }

  // A renewed ban replaces the old one; clear an old id mapping too.
  const old = parseJson<BanRecord>(await redis.get(MK.banByName(lower)))
  if (old?.userId && old.userId !== userId)
    await redis.del(MK.banById(old.userId))

  const until = now + days * dayMs
  const rec: BanRecord = {
    username: display,
    userId,
    by: mod,
    at: now,
    until,
    reason,
  }
  const expiration = new Date(until)
  await redis.set(MK.banByName(lower), JSON.stringify(rec), {expiration})
  if (userId) await redis.set(MK.banById(userId), lower, {expiration})
  await redis.zAdd(MK.bans, {member: lower, score: until})
  await redis.expire(MK.bans, userDataTtlSeconds + 2 * 24 * 60 * 60)

  let removed = false
  if (removeAnswer && userId) {
    const day = req.currentDay
    const flags = await dayFlags(day)
    if (!flags.closed && !flags.done && !flags.running) {
      removed = (await redis.hDel(K.answers(day), [userId])) > 0
      if (removed) await redis.del(MK.preview(day))
    }
  }

  const length = `${days} day${days === 1 ? '' : 's'}`
  await audit(
    mod,
    'ban',
    display,
    [
      existing !== undefined ? `renewed for ${length}` : `for ${length}`,
      reason ? `reason: ${reason}` : '',
      removed ? "removed today's answer" : '',
    ]
      .filter(Boolean)
      .join(' · '),
  )
  return {
    message: `u/${display} can't answer for ${length}${removed ? "; their answer to today's question was removed" : ''}.`,
    panel: await buildPanel(req, removed),
  }
}

async function routeUnban(req: FeatureReq): Promise<ModActionRsp> {
  const mod = await requireMod(req)
  await rateLimit(req.userId ?? '')
  const name =
    typeof req.body.username === 'string'
      ? cleanUsername(req.body.username)
      : ''
  if (!MOD_USERNAME_RE.test(name)) {
    throw new FeatureError(400, 'empty', 'Enter a valid Reddit username.')
  }
  const lower = name.toLowerCase()
  const rec = parseJson<BanRecord>(await redis.get(MK.banByName(lower)))
  const indexed = await redis.zScore(MK.bans, lower)
  if (!rec && indexed === undefined) {
    throw new FeatureError(404, 'not_found', `u/${name} is not banned.`)
  }
  await redis.del(MK.banByName(lower))
  if (rec?.userId) await redis.del(MK.banById(rec.userId))
  await redis.zRem(MK.bans, [lower])
  const display = rec?.username ?? name
  await audit(mod, 'unban', display, rec ? `ban by u/${rec.by} lifted` : '')
  return {
    message: `u/${display} can answer again.`,
    panel: await buildPanel(req, false),
  }
}

async function routeAudit(req: FeatureReq): Promise<ModAuditRsp> {
  await requireMod(req)
  const raw = Number.parseInt(req.query.get('offset') ?? '0', 10)
  const offset =
    Number.isFinite(raw) && raw > 0 ? Math.min(raw, MOD_AUDIT_MAX) : 0
  const {entries, total} = await readAudit(offset, MOD_AUDIT_PAGE)
  const next = offset + entries.length
  return {
    entries,
    total,
    nextOffset: next < total && entries.length ? next : null,
  }
}

// ------------------------------------------------------------------ registration

onStateExtras(ID, async c => {
  const out: ModDashboardExtras = {
    isMod: c.username ? await c.isMod() : false,
  }
  return out
})

onAnswerGate(ID, async c =>
  (await isAnswerBanned(c.userId, c.username))
    ? {code: 'blocked', message: BAN_MESSAGE}
    : null,
)

onRollover(ID, async c => {
  const rec: LastRollover = {
    fromDay: c.fromDay,
    toDay: c.toDay,
    at: c.now,
    seeded: c.board.seeded,
    tiles: c.board.tiles.length,
    answers: Object.keys(c.answers).length,
  }
  await redis.set(MK.lastRollover, JSON.stringify(rec))
  await redis.del(MK.preview(c.fromDay))
})

registerRoute(ModDashboardEndpoint.Panel, 'GET', async req => {
  await requireMod(req)
  const fresh = req.query.get('fresh') === '1'
  if (fresh) await rateLimit(req.userId ?? '')
  return await buildPanel(req, fresh)
})
registerRoute(ModDashboardEndpoint.Reject, 'POST', routeReject)
registerRoute(ModDashboardEndpoint.Ban, 'POST', routeBan)
registerRoute(ModDashboardEndpoint.Unban, 'POST', routeUnban)
registerRoute(ModDashboardEndpoint.Audit, 'GET', routeAudit)

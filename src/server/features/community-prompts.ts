// Feature "community-prompts": players suggest future questions (one per game day, filtered
// like answers plus the feature answer gates: bans, custom blocklists), everyone upvotes
// (one toggleable vote per user per suggestion), and moderators approve the best ones into
// the core prompt queue (K.promptQueue) or remove them. Approval records the author so the
// day that asks the question credits "Today's question by u/x".
//
// Storage (all user-keyed data expires after userDataTtlSeconds):
// - suggestion hash per id, zsets of open ids by time and by votes, a capped zset of approved ids
// - a votes hash per suggestion (userId -> '1'), a per-user-per-day "already suggested" key
// - a duplicate guard per normalised text, credit records per prompt text / game day
import {redis} from '@devvit/web/server'
import {
  CommunityPromptsEndpoint,
  type CommunityPromptsExtras,
  PROMPT_MAX_OFFSET,
  PROMPT_PAGE_SIZE,
  PROMPT_SUGGESTION_MAX,
  type PromptApproveRsp,
  type PromptCredit,
  type PromptListRsp,
  type PromptRemoveRsp,
  type PromptSort,
  type PromptStatus,
  type PromptSubmitRsp,
  type PromptSuggestionView,
  type PromptViewerInfo,
  type PromptVoteRsp,
  type PromptWithdrawRsp,
  promptShapeError,
} from '../../shared/features/community-prompts.ts'
import {fnv1aHex, toInt} from '../../shared/util.ts'
import {allSeedPrompts, userDataTtlSeconds} from '../config.ts'
import {type DayMeta, getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onDailyPost,
  onRollover,
  onStateExtras,
  registerRoute,
  runAnswerGate,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {requireNotBanned} from './mod-dashboard.ts'
import {isCustomBlocked} from './reports-blocklist.ts'
import {requireNamedUser} from './util.ts'

const ID = 'community-prompts'
const P = `agora:f:${ID}`

/** Suggestions (and their votes, credits) live this long. */
const TTL = userDataTtlSeconds
/** Write limits per user per minute. */
const SUBMITS_PER_MINUTE = 5
const VOTES_PER_MINUTE = 40
const MOD_ACTIONS_PER_MINUTE = 60
/** Approved suggestions kept for the "Approved" list. */
const APPROVED_KEEP = 20
const APPROVED_SHOWN = 5
/** Expired ids pruned per list request (bounded cleanup). */
const PRUNE_BATCH = 50
const ID_RE = /^\d{1,12}$/u

const CK = {
  /** string counter: last suggestion id. */
  seq: `${P}:seq`,
  /** hash: text, norm, authorId, author, at, day, status, votes (frozen on approval), approvedAt, askedDay. TTL. */
  item: (id: string) => `${P}:s:${id}`,
  /** hash: userId -> '1' for each upvote. TTL. */
  votes: (id: string) => `${P}:s:${id}:votes`,
  /** zset: open id -> created at (ms). */
  openNew: `${P}:open:new`,
  /** zset: open id -> votes. */
  openTop: `${P}:open:top`,
  /** zset: approved id -> approved at (ms), capped at APPROVED_KEEP. */
  approved: `${P}:approved`,
  /** string: id holding this normalised text, or 'removed'. TTL. */
  dup: (hash: string) => `${P}:dup:${hash}`,
  /** string: id of the user's suggestion for game day `day`. Short TTL. */
  mine: (userId: string, day: number) => `${P}:mine:${userId}:${day}`,
  /**
   * string: JSON PendingCredit for one approved prompt text (until the question is asked).
   * One key per prompt so each credit expires on its own TTL (never refreshed by others).
   */
  creditFor: (text: string) => `${P}:credit:p:${textHash(text)}`,
  /** Legacy (read-only fallback): hash prompt text -> JSON PendingCredit. */
  creditPendingLegacy: `${P}:credit:pending`,
  /** string: JSON {prompt, author, id} for the question asked on `day`. TTL. */
  creditDay: (day: number) => `${P}:credit:day:${day}`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (kind: string, userId: string, minute: number) =>
    `${P}:rl:${kind}:${userId}:${minute}`,
}

type StoredSuggestion = {
  id: string
  text: string
  norm: string
  authorId: string
  author: string
  at: number
  day: number
  status: PromptStatus
  votes: number
  approvedAt: number
  askedDay: number | null
}

type PendingCredit = {
  id: string
  author: string
  authorId: string
  /** The approved prompt text (absent in legacy records). */
  prompt?: string
}

// ------------------------------------------------------------------ helpers

/** Lowercase letters/digits only, single spaces: duplicate detection key. */
export function normalisePrompt(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** 64-bit key hash of an exact prompt text (records also store the text and are compared). */
function textHash(text: string): string {
  return `${fnv1aHex(text)}${fnv1aHex(`#${text}`)}`
}

const SEED_NORMS: ReadonlySet<string> = new Set(
  allSeedPrompts.map(p => normalisePrompt(p.prompt)),
)

function parseItem(
  id: string,
  h: Record<string, string>,
): StoredSuggestion | null {
  if (!h || typeof h.text !== 'string' || h.text === '') return null
  const status: PromptStatus = h.status === 'approved' ? 'approved' : 'open'
  const asked = toInt(h.askedDay)
  return {
    id,
    text: h.text,
    norm: h.norm ?? normalisePrompt(h.text),
    authorId: h.authorId ?? '',
    author: h.author ?? '',
    at: toInt(h.at),
    day: toInt(h.day),
    status,
    votes: toInt(h.votes),
    approvedAt: toInt(h.approvedAt),
    askedDay: asked > 0 ? asked : null,
  }
}

async function loadItem(id: string): Promise<StoredSuggestion | null> {
  return parseItem(id, await redis.hGetAll(CK.item(id)))
}

function parseCredit(raw: string | null | undefined): PendingCredit | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<PendingCredit>
    if (!v || typeof v.author !== 'string' || v.author === '') return null
    return {
      id: typeof v.id === 'string' ? v.id : '',
      author: v.author,
      authorId: typeof v.authorId === 'string' ? v.authorId : '',
      ...(typeof v.prompt === 'string' ? {prompt: v.prompt} : {}),
    }
  } catch {
    return null
  }
}

/** The pending author credit for an approved prompt text (null when none / mod-removed). */
async function readPending(text: string): Promise<PendingCredit | null> {
  const own = parseCredit(await redis.get(CK.creditFor(text)))
  if (own && own.prompt === text) return own
  if (own) return null
  return parseCredit(await redis.hGet(CK.creditPendingLegacy, text))
}

/**
 * Drops the pending author credit of a queued prompt text. Exported for other queue editors
 * (e.g. the "Upcoming questions" form) to call when they remove a prompt from K.promptQueue.
 */
export async function clearPromptCredit(text: string): Promise<void> {
  await deletePending(text)
}

async function deletePending(text: string): Promise<void> {
  await redis.del(CK.creditFor(text))
  await redis.hDel(CK.creditPendingLegacy, [text]).catch(() => 0)
}

/** True if the mods' custom blocklist now matches `text` (fails closed). */
async function blockedNow(text: string): Promise<boolean> {
  try {
    return await isCustomBlocked(text)
  } catch (err) {
    console.error(`${ID}: custom blocklist check failed`, err)
    return true
  }
}

async function rateLimit(
  kind: string,
  userId: string,
  max: number,
): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const key = CK.rate(kind, userId, minute)
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > max)
    throw new FeatureError(
      429,
      'rate_limited',
      'Slow down a little and try again in a minute.',
    )
}

function readId(body: Record<string, unknown>): string {
  const id = body.id
  if (typeof id !== 'string' || !ID_RE.test(id))
    throw new FeatureError(400, 'not_found', 'Unknown suggestion.')
  return id
}

async function requireMod(req: FeatureReq): Promise<string> {
  const {userId} = requireNamedUser(req, 'take part')
  if (!(await isModerator(req.username)))
    throw new FeatureError(403, 'blocked', 'Only moderators can do that.')
  await rateLimit('mod', userId, MOD_ACTIONS_PER_MINUTE)
  return userId
}

async function isQueued(text: string): Promise<boolean> {
  return (await redis.zScore(K.promptQueue, text)) !== undefined
}

function toView(
  s: StoredSuggestion,
  votes: number,
  voted: boolean,
  userId: string | null,
  queued: boolean,
): PromptSuggestionView {
  return {
    id: s.id,
    text: s.text,
    author: s.author,
    createdAt: s.at,
    votes: Math.max(0, votes),
    voted,
    mine: userId !== null && s.authorId === userId,
    status: s.status,
    askedDay: s.askedDay,
    queued,
  }
}

async function viewOpen(
  s: StoredSuggestion,
  userId: string | null,
  knownVotes?: number,
): Promise<PromptSuggestionView> {
  const [score, voted] = await Promise.all([
    knownVotes === undefined
      ? redis.zScore(CK.openTop, s.id)
      : Promise.resolve(knownVotes),
    userId ? redis.hGet(CK.votes(s.id), userId) : Promise.resolve(undefined),
  ])
  return toView(s, Math.round(score ?? 0), voted === '1', userId, false)
}

async function viewApproved(
  s: StoredSuggestion,
  userId: string | null,
): Promise<PromptSuggestionView> {
  const queued = s.askedDay === null ? await isQueued(s.text) : false
  return toView(s, s.votes, false, userId, queued)
}

async function viewAny(
  s: StoredSuggestion,
  userId: string | null,
): Promise<PromptSuggestionView> {
  return s.status === 'approved' ? viewApproved(s, userId) : viewOpen(s, userId)
}

/** Drops ids from the open lists. */
async function dropOpen(ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await Promise.all([redis.zRem(CK.openNew, ids), redis.zRem(CK.openTop, ids)])
}

/** Bounded cleanup of open suggestions whose data expired. */
async function pruneExpired(now: number): Promise<void> {
  const cutoff = now - TTL * 1000
  const stale = await redis.zRange(CK.openNew, 0, cutoff, {
    by: 'score',
    limit: {offset: 0, count: PRUNE_BATCH},
  })
  await dropOpen(stale.map(m => m.member))
}

// ------------------------------------------------------------------ routes

async function viewerInfo(req: FeatureReq): Promise<PromptViewerInfo> {
  const userId = req.userId
  const loggedIn = userId !== null && req.username !== null
  if (!loggedIn || !userId)
    return {
      loggedIn: false,
      isMod: false,
      canSubmit: false,
      todays: null,
      nextAt: null,
    }
  const [isMod, mineId, meta] = await Promise.all([
    isModerator(req.username),
    redis.get(CK.mine(userId, req.currentDay)),
    getDayMeta(req.currentDay),
  ])
  let todays: PromptSuggestionView | null = null
  if (mineId && ID_RE.test(mineId)) {
    const s = await loadItem(mineId)
    if (s) todays = await viewAny(s, userId)
  }
  const blocked = Boolean(mineId)
  return {
    loggedIn: true,
    isMod,
    canSubmit: !blocked && req.currentDay > 0,
    todays,
    nextAt: blocked && meta ? meta.closesAt : null,
  }
}

async function list(req: FeatureReq): Promise<PromptListRsp> {
  const sort: PromptSort = req.query.get('sort') === 'new' ? 'new' : 'top'
  const rawOffset = toInt(req.query.get('offset'))
  const offset = Math.max(
    0,
    Math.min(PROMPT_MAX_OFFSET, Number.isFinite(rawOffset) ? rawOffset : 0),
  )
  await pruneExpired(Date.now())

  const key = sort === 'new' ? CK.openNew : CK.openTop
  const [page, total, approvedIds, me] = await Promise.all([
    redis.zRange(key, offset, offset + PROMPT_PAGE_SIZE, {
      by: 'rank',
      reverse: true,
    }),
    redis.zCard(CK.openNew),
    redis.zRange(CK.approved, 0, APPROVED_SHOWN - 1, {
      by: 'rank',
      reverse: true,
    }),
    viewerInfo(req),
  ])
  const hasMore = page.length > PROMPT_PAGE_SIZE
  const members = page.slice(0, PROMPT_PAGE_SIZE)
  const loaded = await Promise.all(members.map(m => loadItem(m.member)))

  const stale: string[] = []
  const items: PromptSuggestionView[] = []
  await Promise.all(
    loaded.map(async (s, i) => {
      const m = members[i]
      if (!m) return
      if (s?.status !== 'open') {
        stale.push(m.member)
        return
      }
      // Blocklist terms added after it was written: hidden (kept, so un-blocking restores it).
      if (await blockedNow(s.text)) return
      items[i] = await viewOpen(
        s,
        req.userId,
        sort === 'top' ? m.score : undefined,
      )
    }),
  )
  await dropOpen(stale)

  const approvedLoaded = await Promise.all(
    approvedIds.map(m => loadItem(m.member)),
  )
  const staleApproved = approvedIds
    .filter((_, i) => !approvedLoaded[i])
    .map(m => m.member)
  if (staleApproved.length > 0) await redis.zRem(CK.approved, staleApproved)
  const approvedVisible: StoredSuggestion[] = []
  for (const s of approvedLoaded) {
    if (s && !(await blockedNow(s.text))) approvedVisible.push(s)
  }
  const approved = await Promise.all(
    approvedVisible.map(s => viewApproved(s, req.userId)),
  )

  return {
    sort,
    offset,
    items: items.filter((x): x is PromptSuggestionView => x !== undefined),
    nextOffset:
      hasMore && offset + PROMPT_PAGE_SIZE <= PROMPT_MAX_OFFSET
        ? offset + PROMPT_PAGE_SIZE
        : null,
    total: Math.max(0, total - stale.length),
    approved,
    me,
  }
}

async function submit(req: FeatureReq): Promise<PromptSubmitRsp> {
  const {userId, username} = requireNamedUser(req, 'take part')
  await requireNotBanned(req)
  await rateLimit('submit', userId, SUBMITS_PER_MINUTE)
  if (req.currentDay < 1)
    throw new FeatureError(409, 'closed', 'Agora is not set up yet.')

  const raw = req.body.text
  if (typeof raw !== 'string')
    throw new FeatureError(400, 'empty', 'Type a question first.')
  if (raw.length > PROMPT_SUGGESTION_MAX * 4)
    throw new FeatureError(
      400,
      'too_long',
      `Keep it to ${PROMPT_SUGGESTION_MAX} characters or fewer.`,
    )
  const filtered = filterAnswer(raw, PROMPT_SUGGESTION_MAX)
  if (!filtered.ok) {
    const msg =
      filtered.code === 'empty'
        ? 'Type a question first.'
        : filtered.code === 'too_long'
          ? `Keep it to ${PROMPT_SUGGESTION_MAX} characters or fewer.`
          : filtered.reason
    throw new FeatureError(400, filtered.code, msg)
  }
  const text = filtered.clean
  const shape = promptShapeError(text)
  if (shape) throw new FeatureError(400, 'empty', shape)

  const veto = await runAnswerGate({
    postDay: req.currentDay,
    userId,
    username,
    clean: text,
  })
  if (veto) throw new FeatureError(403, veto.code, veto.message)

  const norm = normalisePrompt(text)
  if (SEED_NORMS.has(norm) || (await isQueued(text)))
    throw new FeatureError(
      409,
      'already_answered',
      'That question is already in the rotation. Try another idea.',
    )

  // One per user per game day: claim the slot first, release it if anything below fails.
  const mineKey = CK.mine(userId, req.currentDay)
  const claimed = await redis.set(mineKey, 'pending', {
    nx: true,
    expiration: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000),
  })
  if (!claimed)
    throw new FeatureError(
      409,
      'already_answered',
      'You already suggested a question today. Come back after the next rollover.',
    )

  const dupKey = CK.dup(fnv1aHex(norm))
  let dupClaimed = false
  try {
    const existing = await redis.get(dupKey)
    if (existing === 'removed')
      throw new FeatureError(
        400,
        'blocked',
        'That question was removed by the moderators.',
      )
    if (existing && ID_RE.test(existing)) {
      const other = await loadItem(existing)
      if (other && other.norm === norm)
        throw new FeatureError(
          409,
          'already_answered',
          other.status === 'approved'
            ? 'That question was already approved. Try another idea.'
            : 'Someone already suggested that. Give it an upvote instead.',
        )
      await redis.del(dupKey)
    }
    const expiration = new Date(Date.now() + TTL * 1000)
    if (!(await redis.set(dupKey, 'pending', {nx: true, expiration})))
      throw new FeatureError(
        409,
        'already_answered',
        'Someone just suggested that. Give it an upvote instead.',
      )
    dupClaimed = true

    const id = String(await redis.incrBy(CK.seq, 1)).padStart(10, '0')
    const now = Date.now()
    await redis.hSet(CK.item(id), {
      text,
      norm,
      authorId: userId,
      author: username,
      at: String(now),
      day: String(req.currentDay),
      status: 'open',
      votes: '0',
    })
    await redis.expire(CK.item(id), TTL)
    await redis.zAdd(CK.openNew, {member: id, score: now})
    await redis.zAdd(CK.openTop, {member: id, score: 0})
    await redis.set(dupKey, id, {expiration})
    await redis.set(mineKey, id, {
      expiration: new Date(now + 3 * 24 * 60 * 60 * 1000),
    })
    const s = await loadItem(id)
    if (!s) throw Error('suggestion vanished after write')
    return {suggestion: toView(s, 0, false, userId, false)}
  } catch (err) {
    await redis.del(mineKey)
    if (dupClaimed && (await redis.get(dupKey)) === 'pending')
      await redis.del(dupKey)
    throw err
  }
}

async function vote(req: FeatureReq): Promise<PromptVoteRsp> {
  const {userId} = requireNamedUser(req, 'take part')
  await requireNotBanned(req)
  await rateLimit('vote', userId, VOTES_PER_MINUTE)
  const id = readId(req.body)
  const s = await loadItem(id)
  if (!s) throw new FeatureError(404, 'not_found', 'That suggestion is gone.')
  if (s.status !== 'open')
    throw new FeatureError(
      409,
      'closed',
      'Voting is closed: that question was already approved.',
    )
  if (s.authorId === userId)
    throw new FeatureError(
      400,
      'blocked',
      "You can't vote for your own suggestion.",
    )

  const votesKey = CK.votes(id)
  let voted: boolean
  if ((await redis.hSetNX(votesKey, userId, '1')) === 1) {
    voted = true
    await redis.zIncrBy(CK.openTop, id, 1)
  } else {
    voted = false
    if ((await redis.hDel(votesKey, [userId])) === 1)
      await redis.zIncrBy(CK.openTop, id, -1)
  }
  await redis.expire(votesKey, TTL)

  // Approved/removed concurrently: zIncrBy would have re-added the id; undo that.
  const after = await loadItem(id)
  if (after?.status !== 'open') {
    await redis.zRem(CK.openTop, [id])
    throw new FeatureError(409, 'closed', 'That suggestion is no longer open.')
  }
  const votes = Math.max(
    0,
    Math.round((await redis.zScore(CK.openTop, id)) ?? 0),
  )
  return {id, votes, voted}
}

async function withdraw(req: FeatureReq): Promise<PromptWithdrawRsp> {
  const {userId} = requireNamedUser(req, 'take part')
  await rateLimit('submit', userId, SUBMITS_PER_MINUTE)
  const id = readId(req.body)
  const s = await loadItem(id)
  if (!s || s.authorId !== userId)
    throw new FeatureError(404, 'not_found', 'That suggestion is gone.')
  if (s.status !== 'open')
    throw new FeatureError(
      409,
      'closed',
      'It was approved already: ask a moderator to remove it.',
    )
  const votes = Math.round((await redis.zScore(CK.openTop, id)) ?? 0)
  await dropOpen([id])
  await redis.del(CK.item(id), CK.votes(id))
  const dupKey = CK.dup(fnv1aHex(s.norm))
  if ((await redis.get(dupKey)) === id) await redis.del(dupKey)
  // Withdrawing a suggestion nobody voted for yet gives today's slot back (to fix a typo).
  const mineKey = CK.mine(userId, s.day)
  if (votes <= 0 && (await redis.get(mineKey)) === id) await redis.del(mineKey)
  return {id, removed: true}
}

async function approve(req: FeatureReq): Promise<PromptApproveRsp> {
  await requireMod(req)
  const id = readId(req.body)
  const s = await loadItem(id)
  if (!s) throw new FeatureError(404, 'not_found', 'That suggestion is gone.')
  if (s.status === 'approved')
    throw new FeatureError(409, 'closed', 'Already approved.')
  // Re-check with today's rules (filters may have changed since it was written): the
  // built-in filter and the mods' custom blocklist.
  const filtered = filterAnswer(s.text, PROMPT_SUGGESTION_MAX)
  if (!filtered.ok)
    throw new FeatureError(400, 'blocked', `Can't queue it: ${filtered.reason}`)
  if (await blockedNow(s.text))
    throw new FeatureError(
      400,
      'blocked',
      "Can't queue it: it matches the custom blocklist.",
    )

  const now = Date.now()
  const votes = Math.max(
    0,
    Math.round((await redis.zScore(CK.openTop, id)) ?? 0),
  )
  if ((await redis.zScore(K.promptQueue, s.text)) === undefined)
    await redis.zAdd(K.promptQueue, {member: s.text, score: now})
  const credit: PendingCredit = {
    id,
    author: s.author,
    authorId: s.authorId,
    prompt: s.text,
  }
  await redis.set(CK.creditFor(s.text), JSON.stringify(credit), {
    expiration: new Date(now + TTL * 1000),
  })

  await redis.hSet(CK.item(id), {
    status: 'approved',
    votes: String(votes),
    approvedAt: String(now),
  })
  await redis.expire(CK.item(id), TTL)
  await redis.del(CK.votes(id))
  await dropOpen([id])
  await redis.zAdd(CK.approved, {member: id, score: now})
  await redis.zRemRangeByRank(CK.approved, 0, -(APPROVED_KEEP + 1))

  const rank = await redis.zRank(K.promptQueue, s.text)
  const position = (rank ?? (await redis.zCard(K.promptQueue)) - 1) + 1
  return {id, position, text: s.text}
}

async function remove(req: FeatureReq): Promise<PromptRemoveRsp> {
  await requireMod(req)
  const id = readId(req.body)
  const s = await loadItem(id)
  if (!s) {
    await dropOpen([id])
    await redis.zRem(CK.approved, [id])
    return {id, removed: false, unqueued: false}
  }
  let unqueued = false
  if (s.status === 'approved') {
    const pending = await readPending(s.text)
    if (pending && pending.id === id) {
      unqueued = (await redis.zRem(K.promptQueue, [s.text])) > 0
      await deletePending(s.text)
    }
    // Already asked: the "Today's question by u/x" credit goes too.
    if (s.askedDay !== null) {
      const dayCredit = parseDayCredit(
        await redis.get(CK.creditDay(s.askedDay)),
      )
      if (dayCredit && dayCredit.prompt === s.text)
        await redis.del(CK.creditDay(s.askedDay))
    }
  }
  await dropOpen([id])
  await redis.zRem(CK.approved, [id])
  await redis.del(CK.item(id), CK.votes(id))
  await redis.set(CK.dup(fnv1aHex(s.norm)), 'removed', {
    expiration: new Date(Date.now() + TTL * 1000),
  })
  return {id, removed: true, unqueued}
}

registerRoute(CommunityPromptsEndpoint.List, 'GET', list)
registerRoute(CommunityPromptsEndpoint.Submit, 'POST', submit)
registerRoute(CommunityPromptsEndpoint.Vote, 'POST', vote)
registerRoute(CommunityPromptsEndpoint.Withdraw, 'POST', withdraw)
registerRoute(CommunityPromptsEndpoint.Approve, 'POST', approve)
registerRoute(CommunityPromptsEndpoint.Remove, 'POST', remove)

// ------------------------------------------------------------------ credit

function parseDayCredit(
  raw: string | null | undefined,
): {prompt: string; author: string} | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as {prompt?: unknown; author?: unknown}
    return typeof v.prompt === 'string' &&
      typeof v.author === 'string' &&
      v.author !== ''
      ? {prompt: v.prompt, author: v.author}
      : null
  } catch {
    return null
  }
}

/** Credit for the question asked on `day`, if a community member wrote it. */
async function creditFor(
  day: number,
  meta: DayMeta | null,
): Promise<PromptCredit | null> {
  if (day < 1 || !meta || meta.promptId !== '') return null
  const stored = parseDayCredit(await redis.get(CK.creditDay(day)))
  if (stored && stored.prompt === meta.prompt)
    return {day, prompt: meta.prompt, author: stored.author}
  if (stored) return null
  // Rollover hook missed (or not yet run): the pending record still names the author.
  const pending = await readPending(meta.prompt)
  if (!pending || !(await suggestionAlive(pending, meta.prompt))) return null
  return {day, prompt: meta.prompt, author: pending.author}
}

/** True while the approved suggestion behind a credit still exists (mods can remove it). */
async function suggestionAlive(
  pending: PendingCredit,
  prompt: string,
): Promise<boolean> {
  if (!pending.id || !ID_RE.test(pending.id)) return true
  const s = await loadItem(pending.id)
  return s !== null && s.text === prompt
}

onRollover(ID, async c => {
  const meta = await getDayMeta(c.toDay)
  if (meta?.promptId !== '') return
  const pending = await readPending(meta.prompt)
  if (!pending) return
  await deletePending(meta.prompt)
  if (!(await suggestionAlive(pending, meta.prompt))) return
  await redis.set(
    CK.creditDay(c.toDay),
    JSON.stringify({prompt: meta.prompt, author: pending.author}),
    {expiration: new Date(c.now + TTL * 1000)},
  )
  if (pending.id && ID_RE.test(pending.id)) {
    const s = await loadItem(pending.id)
    if (s && s.text === meta.prompt)
      await redis.hSet(CK.item(pending.id), {askedDay: String(c.toDay)})
  }
})

/** A community-written prompt's post title credits its author (the ask card does too). */
onDailyPost(ID, async c => {
  if (c.promptId !== '') return undefined
  const pending = await readPending(c.prompt)
  if (!pending || !(await suggestionAlive(pending, c.prompt))) return undefined
  return {title: `${c.title} · suggested by u/${pending.author}`}
})

onStateExtras(ID, async c => {
  const [askMeta, boardMeta, open, isMod] = await Promise.all([
    Promise.resolve(c.meta),
    c.postDay > 1 ? getDayMeta(c.postDay - 1) : Promise.resolve(null),
    redis.zCard(CK.openNew),
    c.username ? c.isMod() : Promise.resolve(false),
  ])
  const [ask, board] = await Promise.all([
    creditFor(c.postDay, askMeta),
    creditFor(c.postDay - 1, boardMeta),
  ])
  const out: CommunityPromptsExtras = {ask, board, open, isMod}
  return out
})

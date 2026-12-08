// Feature "prompt-reactions": players who answered today's question rate the question itself
// (👍 / 👎, one vote per player per prompt, changeable or clearable while answers are open).
// The per-prompt tally is a hash (up/down counters updated with atomic HINCRBY, plus a snapshot of
// the prompt text); the player's own vote is a per-user string (TTL userDataTtlSeconds) written
// with WATCH/MULTI so a double-submit can never count twice. Mods get the last SUMMARY_DAYS
// prompts sorted by approval.
// - stateExtras: PromptReactionsExtras (your vote, tally, whether voting is open).
// - POST api/f/prompt-reactions/vote {vote: 'up' | 'down' | null}: vote, change or clear.
// - GET api/f/prompt-reactions/summary: moderators only.
import {redis} from '@devvit/web/server'
import {
  isReaction,
  PromptReactionsEndpoint,
  type PromptReactionsExtras,
  type PromptReactionsRow,
  type PromptReactionsSummaryRsp,
  type PromptReactionsVoteRsp,
  type Reaction,
  SUMMARY_DAYS,
  tallyOf,
} from '../../shared/features/prompt-reactions.ts'
import {toPosInt} from '../../shared/util.ts'
import {getMyAnswer} from '../answers.ts'
import {userDataTtlSeconds} from '../config.ts'
import {type DayMeta, getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {isModerator} from '../perm.ts'
import {requireUser} from './util.ts'

const ID = 'prompt-reactions'
/** Vote/summary requests allowed per user per minute. */
export const VOTES_PER_MINUTE = 12
/** Tallies are not user data; they outlive the per-user votes so mods can look back. */
export const TALLY_TTL_SECONDS = 120 * 24 * 60 * 60
/** Stored in place of a vote the player cleared (the tx mock/API has no DEL in MULTI). */
export const CLEARED = 'none'
const MAX_TX_ATTEMPTS = 3
/** Longest prompt text kept in the tally snapshot. */
const PROMPT_SNAPSHOT_MAX = 300

export const PRK = {
  /** string: the player's vote ('up' | 'down' | 'none') on the prompt of `day`. TTL userDataTtlSeconds. */
  vote: (day: number, userId: string) =>
    `agora:f:prompt-reactions:vote:${day}:${userId}`,
  /** hash: up, down (counters), prompt, promptId (snapshot). TTL TALLY_TTL_SECONDS. */
  tally: (day: number) => `agora:f:prompt-reactions:tally:${day}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:prompt-reactions:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

type StoredTally = {up: number; down: number; prompt: string; promptId: string}

/** Tally from the stored hash; missing/garbage counters read as 0. */
export function parseTally(
  hash: Record<string, string> | null | undefined,
): StoredTally {
  const h = hash ?? {}
  return {
    up: toPosInt(h.up),
    down: toPosInt(h.down),
    prompt: typeof h.prompt === 'string' ? h.prompt : '',
    promptId: typeof h.promptId === 'string' ? h.promptId : '',
  }
}

/** The player's stored vote, or null when missing / cleared / invalid. */
export function parseVote(raw: string | null | undefined): Reaction | null {
  return isReaction(raw) ? raw : null
}

/** Validates the vote body: 'up', 'down' or null (clear); throws a 400 FeatureError otherwise. */
export function parseVoteBody(body: Record<string, unknown>): Reaction | null {
  if (!Object.hasOwn(body, 'vote')) {
    throw new FeatureError(400, 'empty', 'Pick up or down.')
  }
  const v = body.vote
  if (v === null) return null
  if (!isReaction(v)) {
    throw new FeatureError(400, 'empty', 'Pick up or down.')
  }
  return v
}

/** Counter changes for moving a player's vote from `prev` to `next`. */
export function voteDelta(
  prev: Reaction | null,
  next: Reaction | null,
): {field: Reaction; by: number}[] {
  if (prev === next) return []
  const out: {field: Reaction; by: number}[] = []
  if (prev !== null) out.push({field: prev, by: -1})
  if (next !== null) out.push({field: next, by: 1})
  return out
}

/** Days the moderator summary covers, newest first. */
export function summaryDays(currentDay: number): number[] {
  const out: number[] = []
  for (let d = currentDay; d >= 1 && out.length < SUMMARY_DAYS; d--) {
    out.push(d)
  }
  return out
}

/**
 * Most approved first: higher percent, then more votes, then newer. Prompts without votes go
 * last, newest first.
 */
export function compareByApproval(
  a: PromptReactionsRow,
  b: PromptReactionsRow,
): number {
  if (a.percent === null || b.percent === null) {
    if (a.percent !== b.percent) return a.percent === null ? 1 : -1
    return b.day - a.day
  }
  return b.percent - a.percent || b.total - a.total || b.day - a.day
}

export function buildExtras(args: {
  day: number
  up: number
  down: number
  mine: Reaction | null
  open: boolean
  isMod: boolean
}): PromptReactionsExtras {
  return {
    ...tallyOf(args.up, args.down),
    day: args.day,
    mine: args.mine,
    open: args.open,
    isMod: args.isMod,
  }
}

// ------------------------------------------------------------------ redis helpers

async function readTally(day: number): Promise<StoredTally> {
  return parseTally(await redis.hGetAll(PRK.tally(day)))
}

async function readVote(
  day: number,
  userId: string | null,
): Promise<Reaction | null> {
  if (!userId) return null
  return parseVote(await redis.get(PRK.vote(day, userId)))
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`prompt-reactions: expire ${key} failed`, err)
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = PRK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > VOTES_PER_MINUTE
}

/**
 * Writes the vote only if the key still holds `before` (WATCH/MULTI/EXEC). Falls back to
 * compare-then-set when no transaction slot is available (the key is per user, so only that
 * user's own double-submit can race).
 */
async function commitVote(
  key: string,
  before: string | null,
  next: string,
): Promise<boolean> {
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('prompt-reactions: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? null) !== before) return false
    await redis.set(key, next)
    return true
  }
  try {
    if (((await redis.get(key)) ?? null) !== before) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next)
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('prompt-reactions: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('prompt-reactions: discard failed', discardErr)
    }
    return false
  }
}

/** Applies the counter changes atomically per field; a counter never stays below 0. */
async function applyDelta(
  day: number,
  delta: {field: Reaction; by: number}[],
): Promise<void> {
  const key = PRK.tally(day)
  for (const {field, by} of delta) {
    const n = await redis.hIncrBy(key, field, by)
    if (n < 0) await redis.hSet(key, {[field]: '0'})
  }
}

/** Keeps the prompt text with the tally so the mod summary outlives the day meta. */
async function snapshotPrompt(
  day: number,
  meta: DayMeta | null,
): Promise<void> {
  if (!meta) return
  try {
    await redis.hSet(PRK.tally(day), {
      prompt: meta.prompt.slice(0, PROMPT_SNAPSHOT_MAX),
      promptId: meta.promptId,
    })
  } catch (err) {
    console.error('prompt-reactions: prompt snapshot failed', err)
  }
}

// ------------------------------------------------------------------ route helpers

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can see prompt reactions.',
    )
  }
  return req.userId
}

async function limit(userId: string, now: number): Promise<void> {
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

const closed = () =>
  new FeatureError(
    409,
    'closed',
    'Voting on this question is closed. Rate today’s question on today’s post.',
  )

// ------------------------------------------------------------------ routes

registerRoute(PromptReactionsEndpoint.Vote, 'POST', async req => {
  const userId = requireUser(req, 'rate the question')
  const vote = parseVoteBody(req.body)
  const day = req.postDay
  if (!Number.isInteger(day) || day < 1 || day !== req.currentDay) {
    throw closed()
  }
  const now = Date.now()
  await limit(userId, now)
  const [isClosed, answer, meta] = await Promise.all([
    redis.exists(K.dayClosed(day)),
    getMyAnswer(day, userId),
    getDayMeta(day),
  ])
  if (isClosed || !meta) throw closed()
  if (answer === null) {
    throw new FeatureError(
      409,
      'closed',
      'Answer today’s question before rating it.',
    )
  }
  const key = PRK.vote(day, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = (await redis.get(key)) ?? null
    const prev = parseVote(before)
    const delta = voteDelta(prev, vote)
    if (delta.length > 0) {
      if (!(await commitVote(key, before, vote ?? CLEARED))) continue
      await applyDelta(day, delta)
      await snapshotPrompt(day, meta)
      await expireSafe(PRK.tally(day), TALLY_TTL_SECONDS)
    }
    // SET clears the TTL; restart the retention clock on every write (and on a no-op re-vote).
    await expireSafe(key, userDataTtlSeconds)
    const t = await readTally(day)
    const rsp: PromptReactionsVoteRsp = {
      extras: buildExtras({
        day,
        up: t.up,
        down: t.down,
        mine: vote,
        open: true,
        isMod: false,
      }),
    }
    return rsp
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another vote. Please try again.',
  )
})

registerRoute(PromptReactionsEndpoint.Summary, 'GET', async req => {
  const userId = await requireMod(req)
  await limit(userId, Date.now())
  const days = summaryDays(req.currentDay)
  const rows = await Promise.all(
    days.map(async (day): Promise<PromptReactionsRow | null> => {
      const t = await readTally(day)
      let prompt = t.prompt
      let promptId = t.promptId
      if (!prompt) {
        const meta = await getDayMeta(day)
        if (!meta) return null
        prompt = meta.prompt
        promptId = meta.promptId
      }
      return {day, prompt, promptId, ...tallyOf(t.up, t.down)}
    }),
  )
  const listed = rows
    .filter((r): r is PromptReactionsRow => r !== null)
    .sort(compareByApproval)
  const rsp: PromptReactionsSummaryRsp = {
    currentDay: req.currentDay,
    prompts: listed,
    overall: tallyOf(
      listed.reduce((a, r) => a + r.up, 0),
      listed.reduce((a, r) => a + r.down, 0),
    ),
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.meta) return undefined
  try {
    const [t, mine, isClosed, isMod] = await Promise.all([
      readTally(c.postDay),
      readVote(c.postDay, c.userId),
      c.postDay === c.currentDay
        ? redis.exists(K.dayClosed(c.postDay))
        : Promise.resolve(1),
      c.username ? c.isMod() : Promise.resolve(false),
    ])
    return buildExtras({
      day: c.postDay,
      up: t.up,
      down: t.down,
      mine,
      open: c.postDay === c.currentDay && !isClosed,
      isMod,
    })
  } catch (err) {
    console.error('prompt-reactions: state extras failed', err)
    return undefined
  }
})

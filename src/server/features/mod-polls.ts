// Feature "mod-polls": a moderator opens one poll at a time (question + 2-4 options, every text
// run through the core moderation filter). The poll belongs to the current game day and closes
// at the next rollover (or earlier, when a mod closes it). Each logged-in player votes once
// (HSETNX on the vote hash makes the "once" atomic) and then sees the results; mods always see
// them. The state extras carry the active poll + an isMod UI hint; every mod route re-checks.
import {redis} from '@devvit/web/server'
import {
  type ModPollCloseRsp,
  type ModPollCreateRsp,
  type ModPollResults,
  ModPollsEndpoint,
  type ModPollsExtras,
  type ModPollView,
  type ModPollVoteRsp,
  POLL_OPTION_MAX,
  POLL_OPTIONS_MAX,
  POLL_OPTIONS_MIN,
  POLL_QUESTION_MAX,
  POLL_QUESTION_MIN,
  pollPercents,
} from '../../shared/features/mod-polls.ts'
import {closesAtFor, getDayMeta, nextRolloverAt} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {requireUser} from './util.ts'

const ID = 'mod-polls'
const P = `agora:f:${ID}`
/** Votes allowed per user per minute. */
export const VOTES_PER_MINUTE = 20
/** Create/close actions allowed per moderator per minute. */
export const MOD_ACTIONS_PER_MINUTE = 6
/** Poll data is kept this long after it closes (then Redis drops it). */
export const POLL_KEEP_SECONDS = 3 * 24 * 60 * 60
const MAX_TX_ATTEMPTS = 3
/** Raw input longer than this is rejected before any parsing work. */
const RAW_TEXT_HARD_MAX = 1000

export const PK = {
  /** string: JSON StoredPoll of the latest poll (active or closed). TTL POLL_KEEP_SECONDS after close. */
  poll: `${P}:poll`,
  /** hash: userId -> option index voted. Same TTL as the poll. */
  votes: (pollId: string) => `${P}:votes:${pollId}`,
  /** hash: o<index> -> vote count. Same TTL as the poll. */
  tally: (pollId: string) => `${P}:tally:${pollId}`,
  /** string counter with TTL: per-minute action bucket. */
  rate: (kind: 'vote' | 'mod', userId: string, minute: number) =>
    `${P}:rl:${kind}:${userId}:${minute}`,
} as const

export type StoredPoll = {
  id: string
  /** Game day the poll was opened on; it closes when that day rolls over. */
  day: number
  question: string
  options: string[]
  createdBy: string
  createdAt: number
  closesAt: number
  /** Set when a mod closed it early or the day rolled over. */
  closedAt: number | null
}

const POLL_ID_RE = /^[a-z0-9-]{3,48}$/

// ------------------------------------------------------------------ pure helpers

export function parsePoll(raw: string | null | undefined): StoredPoll | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredPoll>
    if (
      !v ||
      typeof v.id !== 'string' ||
      !POLL_ID_RE.test(v.id) ||
      typeof v.day !== 'number' ||
      !Number.isInteger(v.day) ||
      typeof v.question !== 'string' ||
      !Array.isArray(v.options) ||
      v.options.length < POLL_OPTIONS_MIN ||
      v.options.length > POLL_OPTIONS_MAX ||
      !v.options.every(o => typeof o === 'string') ||
      typeof v.closesAt !== 'number'
    ) {
      return null
    }
    return {
      id: v.id,
      day: v.day,
      question: v.question,
      options: v.options,
      createdBy: typeof v.createdBy === 'string' ? v.createdBy : '',
      createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
      closesAt: v.closesAt,
      closedAt: typeof v.closedAt === 'number' ? v.closedAt : null,
    }
  } catch (err) {
    console.error('mod-polls: bad poll JSON in redis', err)
    return null
  }
}

/** True while players can vote: not closed and still the day it was opened on. */
export function isActive(
  poll: StoredPoll | null,
  currentDay: number,
): poll is StoredPoll {
  return !!poll && poll.closedAt === null && poll.day === currentDay
}

/** Vote counts in option order from the tally hash (garbage reads as 0). */
export function countsOf(
  tally: Record<string, string> | null | undefined,
  optionCount: number,
): number[] {
  return Array.from({length: optionCount}, (_, i) => {
    const n = Number.parseInt(tally?.[`o${i}`] ?? '', 10)
    return Number.isFinite(n) && n > 0 ? n : 0
  })
}

export function resultsOf(counts: number[]): ModPollResults {
  return {
    counts,
    percents: pollPercents(counts),
    total: counts.reduce((a, b) => a + b, 0),
  }
}

/** Stored vote -> option index, or null for missing/garbage/out-of-range values. */
export function parseVote(
  raw: string | null | undefined,
  optionCount: number,
): number | null {
  if (raw == null || !/^\d$/.test(raw)) return null
  const n = Number(raw)
  return n < optionCount ? n : null
}

function filtered(raw: unknown, max: number, what: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new FeatureError(400, 'empty', `Type ${what} first.`)
  }
  if (raw.length > RAW_TEXT_HARD_MAX) {
    throw new FeatureError(
      400,
      'too_long',
      `Keep ${what} to ${max} characters or fewer.`,
    )
  }
  const f = filterAnswer(raw, max)
  if (f.ok) return f.clean
  if (f.code === 'too_long') {
    throw new FeatureError(
      400,
      'too_long',
      `Keep ${what} to ${max} characters or fewer.`,
    )
  }
  if (f.code === 'empty') {
    throw new FeatureError(400, 'empty', `Type ${what} first.`)
  }
  throw new FeatureError(
    400,
    'blocked',
    `${what[0]?.toUpperCase()}${what.slice(1)} is not allowed: ${f.reason}`,
  )
}

/** Validates + moderates a create request. Throws FeatureError on any problem. */
export function parseCreateBody(body: Record<string, unknown>): {
  question: string
  options: string[]
} {
  const question = filtered(body.question, POLL_QUESTION_MAX, 'the question')
  if ([...question].length < POLL_QUESTION_MIN) {
    throw new FeatureError(
      400,
      'empty',
      `The question needs at least ${POLL_QUESTION_MIN} characters.`,
    )
  }
  const raw = body.options
  if (!Array.isArray(raw)) {
    throw new FeatureError(400, 'empty', 'Add the poll options.')
  }
  // Blank trailing inputs from the form are ignored; blanks in between are not.
  const list = [...raw]
  while (
    list.length > 0 &&
    typeof list[list.length - 1] === 'string' &&
    (list[list.length - 1] as string).trim() === ''
  ) {
    list.pop()
  }
  if (list.length < POLL_OPTIONS_MIN || list.length > POLL_OPTIONS_MAX) {
    throw new FeatureError(
      400,
      'empty',
      `A poll needs ${POLL_OPTIONS_MIN} to ${POLL_OPTIONS_MAX} options.`,
    )
  }
  const options = list.map((o, i) =>
    filtered(o, POLL_OPTION_MAX, `option ${i + 1}`),
  )
  const seen = new Set<string>()
  for (const o of options) {
    const k = o.toLocaleLowerCase('en-US')
    if (seen.has(k)) {
      throw new FeatureError(400, 'blocked', `“${o}” is listed twice.`)
    }
    seen.add(k)
  }
  return {question, options}
}

export function parseVoteBody(
  body: Record<string, unknown>,
  poll: StoredPoll,
): number {
  const option = body.option
  if (
    typeof option !== 'number' ||
    !Number.isInteger(option) ||
    option < 0 ||
    option >= poll.options.length
  ) {
    throw new FeatureError(400, 'empty', 'Pick one of the options.')
  }
  return option
}

function parsePollId(body: Record<string, unknown>): string {
  const id = body.pollId
  if (typeof id !== 'string' || !POLL_ID_RE.test(id)) {
    throw new FeatureError(400, 'empty', 'Missing poll id.')
  }
  return id
}

export function newPollId(day: number, now: number): string {
  const rand = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, '0')
  return `${day}-${now.toString(36)}-${rand}`
}

function toView(
  poll: StoredPoll,
  myVote: number | null,
  counts: number[] | null,
): ModPollView {
  return {
    id: poll.id,
    question: poll.question,
    options: [...poll.options],
    closesAt: poll.closesAt,
    myVote,
    results: counts ? resultsOf(counts) : null,
  }
}

// ------------------------------------------------------------------ redis helpers

async function readPoll(): Promise<StoredPoll | null> {
  return parsePoll(await redis.get(PK.poll))
}

async function readCounts(poll: StoredPoll): Promise<number[]> {
  return countsOf(await redis.hGetAll(PK.tally(poll.id)), poll.options.length)
}

async function readMyVote(
  poll: StoredPoll,
  userId: string | null,
): Promise<number | null> {
  if (!userId) return null
  return parseVote(
    await redis.hGet(PK.votes(poll.id), userId),
    poll.options.length,
  )
}

/** The view one user gets: results once they voted (always for mods). */
async function viewFor(
  poll: StoredPoll,
  userId: string | null,
  isMod: boolean,
): Promise<ModPollView> {
  const myVote = await readMyVote(poll, userId)
  const counts = myVote !== null || isMod ? await readCounts(poll) : null
  return toView(poll, myVote, counts)
}

/** Seconds until a poll's data may expire: a few days after it closes. */
function keepSeconds(poll: StoredPoll, now: number): number {
  const end = poll.closedAt ?? Math.max(poll.closesAt, now)
  return Math.max(60, Math.ceil((end - now) / 1000) + POLL_KEEP_SECONDS)
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`mod-polls: expire ${key} failed`, err)
  }
}

async function rateLimited(
  kind: 'vote' | 'mod',
  userId: string,
  now: number,
  max: number,
): Promise<boolean> {
  const key = PK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await expireSafe(key, 120)
  return n > max
}

/**
 * Compare-and-set of the poll key (WATCH/MULTI/EXEC). Falls back to compare-then-set when no
 * transaction is available.
 */
async function casPoll(
  before: string | null | undefined,
  next: string,
): Promise<boolean> {
  const prev = before ?? undefined
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(PK.poll)
  } catch (err) {
    console.error('mod-polls: watch failed; using compare-then-set', err)
    if (((await redis.get(PK.poll)) ?? undefined) !== prev) return false
    await redis.set(PK.poll, next)
    return true
  }
  try {
    if (((await redis.get(PK.poll)) ?? undefined) !== prev) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(PK.poll, next)
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('mod-polls: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('mod-polls: discard failed', discardErr)
    }
    return false
  }
}

async function expirePoll(poll: StoredPoll, now: number): Promise<void> {
  const s = keepSeconds(poll, now)
  await Promise.all([
    expireSafe(PK.poll, s),
    expireSafe(PK.votes(poll.id), s),
    expireSafe(PK.tally(poll.id), s),
  ])
}

// ------------------------------------------------------------------ guards

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can manage polls.',
    )
  }
  return req.userId
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )
const busy = () =>
  new FeatureError(
    429,
    'rate_limited',
    'That collided with another change. Please try again.',
  )
const noPoll = () => new FeatureError(409, 'closed', 'This poll has closed.')

async function closesAtForDay(day: number, now: number): Promise<number> {
  try {
    const meta = await getDayMeta(day)
    if (meta && meta.closesAt > now) return meta.closesAt
    if (meta && meta.startedAt > 0) {
      const at = closesAtFor(meta.startedAt)
      if (at > now) return at
    }
  } catch (err) {
    console.error('mod-polls: reading day meta failed', err)
  }
  return nextRolloverAt(now)
}

// ------------------------------------------------------------------ routes

registerRoute(ModPollsEndpoint.Current, 'GET', async req => {
  const poll = await readPoll()
  const isMod = req.username ? await isModerator(req.username) : false
  const active = isActive(poll, req.currentDay) ? poll : null
  const rsp: ModPollsExtras = {
    poll: active ? await viewFor(active, req.userId, isMod) : null,
    isMod,
  }
  return rsp
})

registerRoute(ModPollsEndpoint.Vote, 'POST', async req => {
  const userId = requireUser(req, 'vote')
  const now = Date.now()
  const pollId = parsePollId(req.body)
  if (await rateLimited('vote', userId, now, VOTES_PER_MINUTE)) throw tooMany()
  const poll = await readPoll()
  if (!isActive(poll, req.currentDay) || poll.id !== pollId) throw noPoll()
  const option = parseVoteBody(req.body, poll)
  const added = await redis.hSetNX(PK.votes(poll.id), userId, String(option))
  if (!added) {
    throw new FeatureError(
      409,
      'already_answered',
      'You already voted in this poll.',
    )
  }
  try {
    await redis.hIncrBy(PK.tally(poll.id), `o${option}`, 1)
  } catch (err) {
    // The vote itself is recorded; only the running count lags.
    console.error('mod-polls: tally increment failed', err)
  }
  await expirePoll(poll, now)
  const isMod = req.username ? await isModerator(req.username) : false
  const rsp: ModPollVoteRsp = {poll: await viewFor(poll, userId, isMod)}
  return rsp
})

registerRoute(ModPollsEndpoint.Create, 'POST', async req => {
  const userId = await requireMod(req)
  const now = Date.now()
  if (await rateLimited('mod', userId, now, MOD_ACTIONS_PER_MINUTE)) {
    throw tooMany()
  }
  const {question, options} = parseCreateBody(req.body)
  const day = req.currentDay
  if (day < 1) {
    throw new FeatureError(409, 'closed', 'The game is not set up yet.')
  }
  const closesAt = await closesAtForDay(day, now)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(PK.poll)
    if (isActive(parsePoll(before), day)) {
      throw new FeatureError(
        409,
        'already_answered',
        'A poll is already running. Close it before starting a new one.',
      )
    }
    const poll: StoredPoll = {
      id: newPollId(day, now),
      day,
      question,
      options,
      createdBy: req.username ?? '',
      createdAt: now,
      closesAt,
      closedAt: null,
    }
    if (!(await casPoll(before, JSON.stringify(poll)))) continue
    await expirePoll(poll, now)
    const rsp: ModPollCreateRsp = {
      poll: toView(
        poll,
        null,
        options.map(() => 0),
      ),
    }
    return rsp
  }
  throw busy()
})

registerRoute(ModPollsEndpoint.Close, 'POST', async req => {
  const userId = await requireMod(req)
  const now = Date.now()
  const pollId = parsePollId(req.body)
  if (await rateLimited('mod', userId, now, MOD_ACTIONS_PER_MINUTE)) {
    throw tooMany()
  }
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(PK.poll)
    const poll = parsePoll(before)
    if (!isActive(poll, req.currentDay) || poll.id !== pollId) throw noPoll()
    const next: StoredPoll = {...poll, closedAt: now}
    if (!(await casPoll(before, JSON.stringify(next)))) continue
    await expirePoll(next, now)
    const rsp: ModPollCloseRsp = {closed: true}
    return rsp
  }
  throw busy()
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  const poll = await readPoll()
  const isMod = c.username ? await c.isMod() : false
  const active = isActive(poll, c.currentDay) ? poll : null
  const out: ModPollsExtras = {
    poll: active ? await viewFor(active, c.userId, isMod) : null,
    isMod,
  }
  return out
})

/** The poll closes with the day it was opened on: mark it closed and start its expiry. */
onRollover(ID, async c => {
  const before = await redis.get(PK.poll)
  const poll = parsePoll(before)
  if (!poll || poll.closedAt !== null || poll.day > c.fromDay) return
  const next: StoredPoll = {...poll, closedAt: c.now}
  if (await casPoll(before, JSON.stringify(next))) await expirePoll(next, c.now)
})

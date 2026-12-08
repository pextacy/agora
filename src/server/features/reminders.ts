// Feature "reminders": opt-in daily reminder. A player toggles "Remind me when a new question
// drops" (results card or the ✦ More hub); at rollover the app sends each opted-in player a
// Reddit private message linking the new daily post. At most REMINDERS_MAX_PER_ROLLOVER messages
// per rollover (most recently active first), sent in small concurrent batches under a time
// budget; every recipient is claimed in a per-day ledger, so hook retries never send twice.
// Opting out deletes the subscription at once, and each recipient is re-checked right before
// its message goes out. Subscriptions lapse after userDataTtlSeconds without opening Agora.
import {context, reddit, redis, settings} from '@devvit/web/server'
import {
  REMINDERS_MAX_PER_ROLLOVER,
  type RemindersSetRsp,
  type RemindersView,
} from '../../shared/features/reminders.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getCurrentDay, getDayMeta} from '../days.ts'
import {
  FeatureError,
  onRollover,
  onStateExtras,
  type RolloverCtx,
  registerRoute,
} from '../hooks.ts'
import {postUrl, requireUser} from './util.ts'

const ID = 'reminders'
/** Subreddit setting (reminders.devvit.json): mods may turn reminder messages off. */
export const SETTING_ENABLED = 'remindersEnabled'
/** Toggle writes allowed per user per minute. */
export const TOGGLES_PER_MINUTE = 10
/** Status reads allowed per user per minute. */
export const READS_PER_MINUTE = 30
/** Messages sent concurrently. */
export const SEND_BATCH = 10
/** Sending stops after this long; the hook then fails so a scheduler retry sends the rest. */
export const SEND_BUDGET_MS = 10_000
/** Subscribers read per rollover (extra room for lapsed or already-messaged ones). */
const CANDIDATES = REMINDERS_MAX_PER_ROLLOVER * 2
/** Consecutive failed messages after which a subscription is dropped (deleted account, blocked). */
export const MAX_FAILS = 3
/** Activity refresh at most this often per subscriber (keeps state requests read-only). */
const REFRESH_MS = 12 * 60 * 60 * 1000
/** Per-day send ledgers are kept this long (retries happen within minutes). */
const LEDGER_TTL_SECONDS = 3 * 24 * 60 * 60
const SUBJECT_MAX = 100
/** Ledger field holding the run start time (not a user id). */
const LEDGER_META = '_'

const PROMPT_MAX = 200

export const RK = {
  /** string: JSON StoredSub for an opted-in user. TTL userDataTtlSeconds, refreshed on activity. */
  sub: (userId: string) => `agora:f:reminders:sub:${userId}`,
  /** zset: userId -> last activity (epoch ms). Entries older than the TTL are pruned at rollover. */
  index: 'agora:f:reminders:index',
  /** hash: userId -> 'pending' | 'ok' | 'fail' for the reminder of `day`. TTL LEDGER_TTL_SECONDS. */
  ledger: (day: number) => `agora:f:reminders:sent:${day}`,
  /** string counter with TTL: per-minute bucket. */
  rate: (kind: 'set' | 'get', userId: string, minute: number) =>
    `agora:f:reminders:rl:${kind}:${userId}:${minute}`,
} as const

export type StoredSub = {
  /** Reddit username the message goes to. */
  u: string
  /** Opt-in time (epoch ms). */
  at: number
  /** Last activity (epoch ms). */
  seen: number
  /** Consecutive failed sends. */
  fails: number
}

// ------------------------------------------------------------------ pure helpers

export function parseSub(raw: string | null | undefined): StoredSub | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredSub>
    if (!v || typeof v !== 'object') return null
    if (typeof v.u !== 'string' || !isUsername(v.u)) return null
    const at = Number.isFinite(v.at) ? Number(v.at) : 0
    return {
      u: v.u,
      at,
      seen: Number.isFinite(v.seen) ? Number(v.seen) : at,
      fails:
        Number.isInteger(v.fails) && Number(v.fails) > 0 ? Number(v.fails) : 0,
    }
  } catch (err) {
    console.error('reminders: bad subscription JSON in redis', err)
    return null
  }
}

/** Reddit usernames: 3–20 letters, digits, '_' or '-'. */
export function isUsername(name: string): boolean {
  return /^[A-Za-z0-9_-]{3,20}$/.test(name)
}

/** Escapes Reddit markdown and flattens whitespace so user-written prompts render literally. */
export function escapeMarkdown(text: string): string {
  const flat = text
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const cut =
    Array.from(flat).length > PROMPT_MAX
      ? `${Array.from(flat)
          .slice(0, PROMPT_MAX - 1)
          .join('')
          .trimEnd()}…`
      : flat
  return cut.replace(/[\\`*_{}[\]()#+\-.!|>~^<&]/g, c =>
    c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '&' ? '&amp;' : `\\${c}`,
  )
}

/** Subject + markdown body of a reminder for the post `postId`. */
export function buildMessage(args: {
  subreddit: string
  postId: string
  prompt: string | null
}): {subject: string; text: string} {
  const sub = args.subreddit
  const subject = `New Agora question in r/${sub}`.slice(0, SUBJECT_MAX)
  const lines: string[] = []
  const prompt = args.prompt?.trim()
  lines.push(
    prompt
      ? `Today's question in r/${sub} is live: **“${escapeMarkdown(prompt)}”**`
      : `A new Agora question is live in r/${sub}.`,
  )
  lines.push(
    '',
    `Yesterday's board is ready to guess too. [Play today's Agora](${postUrl(sub, args.postId)})`,
    '',
    '---',
    '',
    `You get this because you asked for a daily reminder. To stop, open Agora in r/${sub}, go to More, then Reminders, and switch it off.`,
  )
  return {subject, text: lines.join('\n')}
}

/**
 * Who gets a message: candidates in order (most recently active first), skipping users already
 * in today's ledger and those without a live subscription, up to `budget`.
 */
export function pickRecipients(
  candidates: readonly string[],
  subs: ReadonlyMap<string, StoredSub | null>,
  ledger: Readonly<Record<string, string>>,
  budget: number,
): {userId: string; sub: StoredSub}[] {
  const out: {userId: string; sub: StoredSub}[] = []
  for (const userId of candidates) {
    if (out.length >= budget) break
    if (userId === LEDGER_META || Object.hasOwn(ledger, userId)) continue
    const sub = subs.get(userId)
    if (sub) out.push({userId, sub})
  }
  return out
}

/** Messages already attempted (sent, failed or in flight) in a day's ledger. */
export function attempted(ledger: Readonly<Record<string, string>>): number {
  return Object.keys(ledger).filter(k => k !== LEDGER_META).length
}

// ------------------------------------------------------------------ storage

async function readSub(userId: string): Promise<StoredSub | null> {
  return parseSub(await redis.get(RK.sub(userId)))
}

async function writeSub(
  userId: string,
  sub: StoredSub,
  onlyIfExists: boolean,
): Promise<boolean> {
  const expiration = new Date(Date.now() + userDataTtlSeconds * 1000)
  // SET XX answers an empty reply when the key is gone (the user opted out meanwhile).
  const ok = await redis.set(RK.sub(userId), JSON.stringify(sub), {
    expiration,
    ...(onlyIfExists ? {xx: true} : {}),
  })
  return !!ok
}

async function dropSub(userId: string): Promise<void> {
  await redis.del(RK.sub(userId))
  await redis.zRem(RK.index, [userId])
}

async function remindersAvailable(): Promise<boolean> {
  try {
    return (await settings.get<boolean>(SETTING_ENABLED)) !== false
  } catch (err) {
    console.error('reminders: settings.get failed', err)
    return true
  }
}

async function rateLimited(
  kind: 'set' | 'get',
  userId: string,
  max: number,
  now: number,
): Promise<boolean> {
  const key = RK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

function view(
  enabled: boolean,
  available: boolean,
  loggedIn: boolean,
): RemindersView {
  return {enabled, available, loggedIn, hourUtc: limits.rolloverHourUtc}
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

/**
 * Keeps an active subscriber's record alive and its username current. Uses SET XX so a
 * concurrent opt-out is never undone; at most one write per REFRESH_MS.
 */
async function touch(
  userId: string,
  username: string | null,
  sub: StoredSub,
  now: number,
): Promise<void> {
  const renamed = !!username && isUsername(username) && username !== sub.u
  if (!renamed && now - sub.seen < REFRESH_MS) return
  const next: StoredSub = {...sub, u: renamed && username ? username : sub.u}
  next.seen = now
  if (await writeSub(userId, next, true)) {
    await redis.zAdd(RK.index, {member: userId, score: now})
  }
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/reminders/status', 'GET', async req => {
  const available = await remindersAvailable()
  if (!req.userId) return view(false, available, false)
  if (await rateLimited('get', req.userId, READS_PER_MINUTE, Date.now())) {
    throw tooMany()
  }
  const sub = await readSub(req.userId)
  return view(sub !== null, available, true)
})

registerRoute('api/f/reminders/set', 'POST', async req => {
  const userId = requireUser(req, 'get daily reminders')
  const enabled = req.body.enabled
  if (typeof enabled !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Choose on or off.')
  }
  const now = Date.now()
  if (await rateLimited('set', userId, TOGGLES_PER_MINUTE, now)) {
    throw tooMany()
  }
  const available = await remindersAvailable()
  const before = await readSub(userId)
  if (!enabled) {
    // Opt-out always works, even when mods paused reminders, and takes effect immediately.
    await dropSub(userId)
    const rsp: RemindersSetRsp = {
      view: view(false, available, true),
      changed: before !== null,
    }
    return rsp
  }
  if (!available) {
    throw new FeatureError(
      409,
      'closed',
      'The moderators turned reminder messages off in this community.',
    )
  }
  const username = req.username
  if (!username || !isUsername(username)) {
    throw new FeatureError(
      400,
      'server',
      'We could not read your Reddit username. Please try again.',
    )
  }
  const sub: StoredSub = {
    u: username,
    at: before?.at ?? now,
    seen: now,
    fails: 0,
  }
  await writeSub(userId, sub, false)
  await redis.zAdd(RK.index, {member: userId, score: now})
  const rsp: RemindersSetRsp = {
    view: view(true, available, true),
    changed: before === null,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  const available = await remindersAvailable()
  if (!c.userId) return view(false, available, false)
  const sub = await readSub(c.userId)
  if (sub) {
    try {
      await touch(c.userId, c.username, sub, Date.now())
    } catch (err) {
      console.error('reminders: activity refresh failed', err)
    }
  }
  return view(sub !== null, available, true)
})

export type SendSummary = {
  sent: number
  failed: number
  skipped: number
  /** True when every picked recipient was handled within the budget. */
  complete: boolean
  reason?: string
}

type SendFn = (o: {to: string; subject: string; text: string}) => Promise<void>

function sender(): SendFn | null {
  const fn = (reddit as {sendPrivateMessage?: unknown}).sendPrivateMessage
  if (typeof fn !== 'function') return null
  return o => (fn as SendFn).call(reddit, o)
}

function subredditName(): string | null {
  try {
    const name = context.subredditName
    return typeof name === 'string' && name ? name : null
  } catch {
    return null
  }
}

async function safely(what: string, fn: () => Promise<unknown>) {
  try {
    await fn()
  } catch (err) {
    console.error(`reminders: ${what} failed`, err)
  }
}

/** Sends one reminder; records the outcome in the ledger and the subscription. */
async function sendOne(
  send: SendFn,
  ledgerKey: string,
  userId: string,
  msg: {subject: string; text: string},
): Promise<'ok' | 'fail' | 'skip'> {
  // Respect an opt-out that happened since the candidates were read.
  const sub = await readSub(userId)
  if (!sub) return 'skip'
  // Claim: concurrent or retried runs never message the same user twice for one day.
  if ((await redis.hSetNX(ledgerKey, userId, 'pending')) !== 1) return 'skip'
  try {
    await send({to: sub.u, subject: msg.subject, text: msg.text})
  } catch (err) {
    console.error(
      `reminders: message to ${userId} failed; ${err instanceof Error ? err.message : err}`,
    )
    await safely('ledger write', () =>
      redis.hSet(ledgerKey, {[userId]: 'fail'}),
    )
    const fails = sub.fails + 1
    await safely('failure count', async () => {
      if (fails >= MAX_FAILS) await dropSub(userId)
      else await writeSub(userId, {...sub, fails}, true)
    })
    return 'fail'
  }
  await safely('ledger write', () => redis.hSet(ledgerKey, {[userId]: 'ok'}))
  if (sub.fails > 0) {
    await safely('failure reset', () =>
      writeSub(userId, {...sub, fails: 0}, true),
    )
  }
  return 'ok'
}

/**
 * Messages opted-in players about the post of `c.toDay`. Throws (so the core retries the hook
 * on a later scheduler tick) when the new post does not exist yet or the time budget ran out
 * with recipients left; already-messaged players are skipped on the retry.
 */
export async function sendReminders(
  c: Pick<RolloverCtx, 'toDay' | 'newPostId'>,
  opts: {now?: number; budgetMs?: number; send?: SendFn | null} = {},
): Promise<SendSummary> {
  const start = Date.now()
  const now = opts.now ?? start
  const budgetMs = opts.budgetMs ?? SEND_BUDGET_MS
  const summary: SendSummary = {sent: 0, failed: 0, skipped: 0, complete: true}
  if (!(await remindersAvailable())) {
    return {...summary, reason: 'disabled'}
  }
  // A retry long after its day closed must not message about a stale post.
  if ((await getCurrentDay()) !== c.toDay) {
    return {...summary, reason: 'stale'}
  }
  await safely('prune', () =>
    redis.zRemRangeByScore(RK.index, 0, now - userDataTtlSeconds * 1000),
  )
  if ((await redis.zCard(RK.index)) === 0) {
    return {...summary, reason: 'no subscribers'}
  }
  const send = opts.send === undefined ? sender() : opts.send
  if (!send) {
    console.error('reminders: reddit.sendPrivateMessage is unavailable')
    return {...summary, complete: false, reason: 'no sender'}
  }
  if (!c.newPostId) {
    throw Error(`no post for day ${c.toDay} yet; reminders will retry`)
  }
  const subreddit = subredditName()
  if (!subreddit) throw Error('no subreddit name in context')

  const ledgerKey = RK.ledger(c.toDay)
  const ledger = (await redis.hGetAll(ledgerKey)) ?? {}
  const budget = REMINDERS_MAX_PER_ROLLOVER - attempted(ledger)
  if (budget <= 0) return {...summary, reason: 'cap reached'}

  const ranked = await redis.zRange(RK.index, 0, CANDIDATES - 1, {
    by: 'rank',
    reverse: true,
  })
  const candidates = ranked.map(m => m.member)
  const raws =
    candidates.length > 0
      ? await redis.mGet(candidates.map(id => RK.sub(id)))
      : []
  const subs = new Map<string, StoredSub | null>()
  const lapsed: string[] = []
  candidates.forEach((id, i) => {
    const sub = parseSub(raws[i])
    subs.set(id, sub)
    if (!sub) lapsed.push(id)
  })
  if (lapsed.length > 0) {
    // Expired or deleted records: drop their index entries.
    await safely('lapsed cleanup', () => redis.zRem(RK.index, lapsed))
  }
  const recipients = pickRecipients(candidates, subs, ledger, budget)
  if (recipients.length === 0) return {...summary, reason: 'nobody left'}

  const meta = await getDayMeta(c.toDay)
  const msg = buildMessage({
    subreddit,
    postId: c.newPostId,
    prompt: meta?.prompt ?? null,
  })
  // Ledger first, so the TTL exists even if this run is killed mid-way.
  await redis.hSetNX(ledgerKey, LEDGER_META, String(now))
  await redis.expire(ledgerKey, LEDGER_TTL_SECONDS)

  let i = 0
  for (; i < recipients.length; i += SEND_BATCH) {
    if (Date.now() - start > budgetMs) break
    const batch = recipients.slice(i, i + SEND_BATCH)
    const out = await Promise.all(
      batch.map(r =>
        sendOne(send, ledgerKey, r.userId, msg).catch(err => {
          console.error(`reminders: send to ${r.userId} crashed`, err)
          return 'fail' as const
        }),
      ),
    )
    for (const o of out) {
      if (o === 'ok') summary.sent++
      else if (o === 'fail') summary.failed++
      else summary.skipped++
    }
  }
  summary.complete = i >= recipients.length
  console.log(
    `reminders: day ${c.toDay}: sent ${summary.sent}, failed ${summary.failed}, skipped ${summary.skipped}${summary.complete ? '' : ' (budget ran out)'}`,
  )
  if (!summary.complete) {
    throw Error(
      `reminders: time budget ran out after ${summary.sent + summary.failed} messages; retrying the rest`,
    )
  }
  return summary
}

onRollover(ID, async c => {
  await sendReminders(c)
})

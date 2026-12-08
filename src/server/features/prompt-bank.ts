// Feature "prompt-bank": bulk prompt queueing for moderators. A paste is split into lines; each
// line goes through the same checks as the core "Queue an Agora prompt" form (answer filter, 80
// characters) plus the custom blocklist, a minimum length and duplicate checks (within the paste,
// the seed prompts, the queue and the last HISTORY_DAYS asked prompts). Check is a dry run; Queue
// re-runs every check on the server and appends the accepted lines in paste order to the core
// queue (K.promptQueue, lowest score pops first), exactly like the core form does one at a time.
import {redis} from '@devvit/web/server'
import {
  PROMPT_BANK_ID,
  PROMPT_BANK_LINES_MAX,
  PROMPT_BANK_MAX,
  PROMPT_BANK_MIN,
  PROMPT_BANK_RAW_MAX,
  PROMPT_QUEUE_MAX,
  type PromptBankCheckRsp,
  PromptBankEndpoint,
  type PromptBankExtras,
  type PromptBankQueueRsp,
  type PromptLineResult,
  promptKey,
  splitPromptLines,
} from '../../shared/features/prompt-bank.ts'
import {allSeedPrompts} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {logModAction} from './mod-audit-log-store.ts'
import {
  type CompiledEntry,
  compileEntry,
  getBlocklist,
  matchBlocklist,
} from './reports-blocklist.ts'

const P = `agora:f:${PROMPT_BANK_ID}`
/** Check/queue requests per moderator per minute. */
export const MOD_ACTIONS_PER_MINUTE = 20
/** Past days whose prompts count as already asked. */
export const HISTORY_DAYS = 90

export const PBK = {
  /** string counter with TTL: per-minute bucket. */
  rate: (userId: string, minute: number) => `${P}:rl:${userId}:${minute}`,
} as const

/** Normalised keys of everything a new prompt must not repeat. */
export type KnownPrompts = {
  seeds: ReadonlySet<string>
  queue: ReadonlySet<string>
  history: ReadonlySet<string>
}

// ------------------------------------------------------------------ pure helpers

export function seedKeys(): Set<string> {
  return new Set(allSeedPrompts.map(p => promptKey(p.prompt)))
}

/**
 * Checks every line of a paste. Pure: the caller supplies what is already known and the
 * compiled custom blocklist. At most `room` lines are accepted (queue size cap).
 */
export function checkLines(
  raw: string,
  known: KnownPrompts,
  blocklist: readonly CompiledEntry[],
  room: number = PROMPT_QUEUE_MAX,
): PromptLineResult[] {
  const seen = new Set<string>()
  let accepted = 0
  return splitPromptLines(raw).map(({line, text}) => {
    const r = (
      status: PromptLineResult['status'],
      reason: string,
      t = text,
    ): PromptLineResult => ({line, text: t, status, reason})
    const n = [...text].length
    if (n < PROMPT_BANK_MIN)
      return r('too_short', `Needs at least ${PROMPT_BANK_MIN} characters.`)
    const res = filterAnswer(text, PROMPT_BANK_MAX)
    if (!res.ok) {
      if (res.code === 'too_long')
        return r('too_long', `Over ${PROMPT_BANK_MAX} characters.`)
      if (res.code === 'empty') return r('too_short', 'Needs some words.')
      return r(
        'blocked',
        res.reason.startsWith('Personal info')
          ? 'Has a link, email, username or number.'
          : 'Blocked by the answer filter.',
      )
    }
    const clean = res.clean
    const hit = matchBlocklist(clean, blocklist)
    if (hit)
      return r(
        'custom_blocked',
        `Matches your blocklist: "${hit.text}".`,
        clean,
      )
    const key = promptKey(clean)
    if (seen.has(key)) return r('dup_paste', 'Repeats an earlier line.', clean)
    seen.add(key)
    if (known.seeds.has(key))
      return r('dup_seed', 'Already in the built-in prompts.', clean)
    if (known.queue.has(key)) return r('dup_queue', 'Already queued.', clean)
    if (known.history.has(key))
      return r('dup_history', 'Asked on a recent day.', clean)
    if (accepted >= room) return r('queue_full', 'The queue is full.', clean)
    accepted++
    return r('ok', '', clean)
  })
}

// ------------------------------------------------------------------ redis helpers

async function queueMembers(): Promise<{member: string; score: number}[]> {
  return await redis.zRange(K.promptQueue, 0, -1)
}

async function historyKeys(currentDay: number): Promise<Set<string>> {
  const days: number[] = []
  for (let d = currentDay; d >= 1 && d > currentDay - HISTORY_DAYS; d--)
    days.push(d)
  const metas = await Promise.all(days.map(d => getDayMeta(d)))
  return new Set(metas.flatMap(m => (m?.prompt ? [promptKey(m.prompt)] : [])))
}

async function compiledBlocklist(): Promise<CompiledEntry[]> {
  return (await getBlocklist())
    .map(compileEntry)
    .filter((e): e is CompiledEntry => e !== null)
}

async function runCheck(
  raw: string,
  currentDay: number,
): Promise<{
  lines: PromptLineResult[]
  queue: {member: string; score: number}[]
}> {
  const [queue, history, blocklist] = await Promise.all([
    queueMembers(),
    historyKeys(currentDay),
    compiledBlocklist(),
  ])
  const known: KnownPrompts = {
    seeds: seedKeys(),
    queue: new Set(queue.map(q => promptKey(q.member))),
    history,
  }
  const room = Math.max(0, PROMPT_QUEUE_MAX - queue.length)
  return {lines: checkLines(raw, known, blocklist, room), queue}
}

// ------------------------------------------------------------------ routes

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username)
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can queue prompts.',
    )
  const key = PBK.rate(req.userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > MOD_ACTIONS_PER_MINUTE)
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  return req.userId
}

/** Reads and bounds the paste; throws a 400 FeatureError when unusable. */
export function readPaste(body: Record<string, unknown>): string {
  const text = body.text
  if (typeof text !== 'string' || !text.trim())
    throw new FeatureError(400, 'empty', 'Paste at least one prompt.')
  if (text.length > PROMPT_BANK_RAW_MAX)
    throw new FeatureError(
      400,
      'too_long',
      `That paste is too long. Keep it under ${PROMPT_BANK_RAW_MAX} characters.`,
    )
  const n = splitPromptLines(text).length
  if (n === 0)
    throw new FeatureError(400, 'empty', 'Paste at least one prompt.')
  if (n > PROMPT_BANK_LINES_MAX)
    throw new FeatureError(
      400,
      'too_long',
      `Paste up to ${PROMPT_BANK_LINES_MAX} prompts at a time (you have ${n}).`,
    )
  return text
}

registerRoute(PromptBankEndpoint.Check, 'POST', async req => {
  await requireMod(req)
  const raw = readPaste(req.body)
  const {lines, queue} = await runCheck(raw, req.currentDay)
  const rsp: PromptBankCheckRsp = {
    lines,
    accepted: lines.filter(l => l.status === 'ok').length,
    queueSize: queue.length,
  }
  return rsp
})

registerRoute(PromptBankEndpoint.Queue, 'POST', async req => {
  await requireMod(req)
  const raw = readPaste(req.body)
  const {lines, queue} = await runCheck(raw, req.currentDay)
  // Append after everything already queued, keeping paste order.
  const last = queue.reduce((m, q) => Math.max(m, q.score), 0)
  let score = Math.max(Date.now(), last + 1)
  let queued = 0
  for (const l of lines) {
    if (l.status !== 'ok') continue
    // Same exact-text guard as the core form (a parallel add may have won).
    if ((await redis.zScore(K.promptQueue, l.text)) !== undefined) {
      l.status = 'dup_queue'
      l.reason = 'Already queued.'
      continue
    }
    await redis.zAdd(K.promptQueue, {member: l.text, score})
    score++
    queued++
  }
  if (queued > 0) {
    await logModAction({
      action: 'prompts_queued',
      source: 'prompt-bank',
      detail: `${queued} question${queued === 1 ? '' : 's'} from the prompt bank`,
    })
  }
  const members = await queueMembers()
  const rank = new Map(members.map((m, i) => [m.member, i + 1]))
  for (const l of lines) {
    if (l.status === 'ok') l.position = rank.get(l.text)
  }
  const rsp: PromptBankQueueRsp = {
    lines,
    accepted: queued,
    queued,
    queueSize: members.length,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(PROMPT_BANK_ID, async c => {
  if (!c.userId || !(await c.isMod())) return undefined
  const out: PromptBankExtras = {
    isMod: true,
    queueSize: await redis.zCard(K.promptQueue),
  }
  return out
})

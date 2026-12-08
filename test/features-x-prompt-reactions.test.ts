// Feature tests: prompt-reactions. Pure helpers are unit-tested; the routes and hooks are exercised
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration (the registry index does not
// list it yet). Redis/reddit calls the shared mock lacks are patched locally and restored after.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  scheduler,
  settings,
} from '@devvit/web/server'
import '../src/server/features/prompt-reactions.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {getDayMeta, setDayMeta} from '../src/server/days.ts'
import {
  buildExtras,
  CLEARED,
  compareByApproval,
  PRK,
  parseTally,
  parseVote,
  parseVoteBody,
  summaryDays,
  TALLY_TTL_SECONDS,
  VOTES_PER_MINUTE,
  voteDelta,
} from '../src/server/features/prompt-reactions.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  isReaction,
  PromptReactionsEndpoint,
  type PromptReactionsExtras,
  type PromptReactionsRow,
  type PromptReactionsSummaryRsp,
  type PromptReactionsVoteRsp,
  SUMMARY_DAYS,
  tallyOf,
} from '../src/shared/features/prompt-reactions.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'prompt-reactions'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
/** Moderators (lowercase usernames) for the stubbed reddit.getModerators. */
const mods = new Set<string>()

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}

function stub<T extends object>(target: T, name: string, value: unknown) {
  const own = Object.getOwnPropertyDescriptor(target, name)
  Object.defineProperty(target, name, {
    value,
    configurable: true,
    writable: true,
  })
  restore.push(() => {
    if (own) Object.defineProperty(target, name, own)
    else delete (target as Record<string, unknown>)[name]
  })
}

/** Redis commands other registered features may call that the shared mock lacks. */
function patchMissingRedis(): void {
  const rankRange = redis.zRange.bind(redis)
  stub(
    redis,
    'zRange',
    async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: {by: 'score' | 'lex' | 'rank'; reverse?: boolean},
    ) => {
      if (opts?.by !== 'score') return rankRange(key, start, stop, opts)
      const lo = start === '-inf' ? -Infinity : Number(start)
      const hi = stop === '+inf' || stop === 'inf' ? Infinity : Number(stop)
      const all = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= lo && m.score <= hi)
      return opts.reverse ? all.reverse() : all
    },
  )
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', (opts: {username?: string}) => ({
    all: async () =>
      opts.username && mods.has(opts.username.toLowerCase())
        ? [{username: opts.username}]
        : [],
  }))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => ({}))
  stub(settings, 'get', async () => undefined)
  stub(scheduler, 'runJob', async () => 'job1')
  server = createServer(async (req, rsp) => {
    await runWithContext(
      {
        appName: 'agora',
        subredditName: 'testsub',
        subredditId: 't5_test',
        postId: ctx.postId,
        userId: ctx.userId,
        username: ctx.username,
      } as unknown as Context,
      () => onReq(req, rsp),
    )
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  for (const r of restore.reverse()) r()
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()))
  })
})

beforeEach(async () => {
  mem.reset()
  fake.reset()
  mods.clear()
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

// ------------------------------------------------------------------ http helpers

async function get<T>(path: string): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`)
  return {status: rsp.status, body: (await rsp.json()) as T}
}

async function post<T>(
  path: string,
  body: unknown,
): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  })
  return {status: rsp.status, body: (await rsp.json()) as T}
}

function ok<T extends object>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const state = async () => ok(await get<StateRsp>(Endpoint.State))
const answer = (a: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: a})
const vote = (body: unknown) =>
  post<PromptReactionsVoteRsp | ErrorRsp>(PromptReactionsEndpoint.Vote, body)
const summary = () =>
  get<PromptReactionsSummaryRsp | ErrorRsp>(PromptReactionsEndpoint.Summary)

const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as PromptReactionsExtras | undefined

/** Logs in as `userId` and answers today's question. */
async function answered(userId: string, text = 'Pizza') {
  as(userId)
  ok(await answer(text))
}

async function setPrompt(day: number, prompt: string, promptId = '') {
  await setDayMeta({
    day,
    prompt,
    promptId,
    postId: null,
    startedAt: 0,
    closesAt: 0,
  })
}

const row = (day: number, up: number, down: number): PromptReactionsRow => ({
  day,
  prompt: `P${day}`,
  promptId: '',
  ...tallyOf(up, down),
})

// ------------------------------------------------------------------ pure helpers

test('shared: isReaction and tallyOf', () => {
  assert.ok(isReaction('up'))
  assert.ok(isReaction('down'))
  for (const v of ['UP', 'none', '', null, undefined, 1, true, {}]) {
    assert.ok(!isReaction(v), String(v))
  }
  assert.deepEqual(tallyOf(0, 0), {up: 0, down: 0, total: 0, percent: null})
  assert.deepEqual(tallyOf(2, 1), {up: 2, down: 1, total: 3, percent: 67})
  assert.deepEqual(tallyOf(-4, Number.NaN), {
    up: 0,
    down: 0,
    total: 0,
    percent: null,
  })
  assert.equal(tallyOf(1, 0).percent, 100)
  assert.equal(tallyOf(0, 5).percent, 0)
})

test('parseTally / parseVote survive garbage', () => {
  assert.deepEqual(parseTally(null), {up: 0, down: 0, prompt: '', promptId: ''})
  assert.deepEqual(
    parseTally({up: '3', down: '-2', prompt: 'Q', promptId: 'p1', foo: '9'}),
    {up: 3, down: 0, prompt: 'Q', promptId: 'p1'},
  )
  assert.equal(parseTally({up: 'x'}).up, 0)
  assert.equal(parseVote('up'), 'up')
  assert.equal(parseVote('down'), 'down')
  for (const v of [null, undefined, '', CLEARED, 'Up', ' up', '1']) {
    assert.equal(parseVote(v), null, String(v))
  }
})

test('parseVoteBody accepts up, down or null only', () => {
  assert.equal(parseVoteBody({vote: 'up'}), 'up')
  assert.equal(parseVoteBody({vote: 'down'}), 'down')
  assert.equal(parseVoteBody({vote: null}), null)
  for (const b of [
    {},
    {vote: undefined},
    {vote: 'none'},
    {vote: 1},
    {vote: true},
    {vote: ['up']},
    {vote: 'UP'},
  ]) {
    assert.throws(
      () => parseVoteBody(b as Record<string, unknown>),
      FeatureError,
      JSON.stringify(b),
    )
  }
})

test('voteDelta moves exactly the right counters', () => {
  assert.deepEqual(voteDelta(null, 'up'), [{field: 'up', by: 1}])
  assert.deepEqual(voteDelta('up', 'up'), [])
  assert.deepEqual(voteDelta(null, null), [])
  assert.deepEqual(voteDelta('up', 'down'), [
    {field: 'up', by: -1},
    {field: 'down', by: 1},
  ])
  assert.deepEqual(voteDelta('down', null), [{field: 'down', by: -1}])
})

test('summaryDays covers at most SUMMARY_DAYS days, newest first', () => {
  assert.deepEqual(summaryDays(3), [3, 2, 1])
  assert.deepEqual(summaryDays(0), [])
  const many = summaryDays(50)
  assert.equal(many.length, SUMMARY_DAYS)
  assert.equal(many[0], 50)
  assert.equal(many.at(-1), 50 - SUMMARY_DAYS + 1)
})

test('compareByApproval: percent, then votes, then newest; unvoted last', () => {
  const rows = [
    row(1, 0, 0),
    row(2, 1, 1),
    row(3, 3, 0),
    row(4, 1, 0),
    row(5, 0, 0),
    row(6, 2, 2),
    row(7, 2, 2),
  ].sort(compareByApproval)
  assert.deepEqual(
    rows.map(r => r.day),
    [3, 4, 7, 6, 2, 5, 1],
  )
})

test('buildExtras merges the tally with the player fields', () => {
  assert.deepEqual(
    buildExtras({day: 2, up: 3, down: 1, mine: 'up', open: true, isMod: false}),
    {
      up: 3,
      down: 1,
      total: 4,
      percent: 75,
      day: 2,
      mine: 'up',
      open: true,
      isMod: false,
    },
  )
})

// ------------------------------------------------------------------ routes

test('logged-out users get 401 and read-only extras', async () => {
  as(undefined)
  err(await vote({vote: 'up'}), 401, 'login_required')
  err(await summary(), 401, 'login_required')
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.mine, null)
  assert.equal(x.open, true)
  assert.equal(x.isMod, false)
  assert.equal(x.total, 0)
})

test('must answer the question before rating it', async () => {
  err(await vote({vote: 'up'}), 409, 'closed')
  assert.equal(mem.get(PRK.vote(1, 't2_alice')), undefined)
  assert.deepEqual(mem.hGetAll(PRK.tally(1)), {})
})

test('invalid bodies are rejected with 400 and nothing is stored', async () => {
  await answered('t2_alice')
  for (const b of [{}, {vote: 'meh'}, {vote: 1}, {vote: 'none'}, [1]]) {
    err(await vote(b), 400, 'empty')
  }
  assert.deepEqual(mem.hGetAll(PRK.tally(1)), {})
})

test('vote, change, clear and re-vote stay consistent', async () => {
  await answered('t2_alice')
  let x = ok(await vote({vote: 'up'})).extras
  assert.equal(x.mine, 'up')
  assert.equal(x.up, 1)
  assert.equal(x.percent, 100)
  assert.equal(x.day, 1)

  await answered('t2_bob', 'Tacos')
  x = ok(await vote({vote: 'down'})).extras
  assert.deepEqual([x.up, x.down, x.total, x.percent], [1, 1, 2, 50])

  as('t2_alice')
  x = ok(await vote({vote: 'down'})).extras
  assert.deepEqual([x.up, x.down, x.total, x.percent], [0, 2, 2, 0])
  // Same vote again is a no-op.
  x = ok(await vote({vote: 'down'})).extras
  assert.equal(x.total, 2)
  // Clearing removes the vote.
  x = ok(await vote({vote: null})).extras
  assert.equal(x.mine, null)
  assert.deepEqual([x.up, x.down, x.total], [0, 1, 1])
  assert.equal(mem.get(PRK.vote(1, 't2_alice')), CLEARED)
  x = ok(await vote({vote: null})).extras
  assert.equal(x.total, 1, 'clearing twice is a no-op')
  x = ok(await vote({vote: 'up'})).extras
  assert.deepEqual([x.up, x.down, x.percent], [1, 1, 50])

  const s = xOf(await state())
  assert.ok(s)
  assert.equal(s.mine, 'up')
  assert.equal(s.open, true)
  assert.equal(s.total, 2)

  // Prompt snapshot + TTLs: per-user vote uses the user-data TTL, the tally its own.
  const meta = await getDayMeta(1)
  assert.equal(mem.hGet(PRK.tally(1), 'prompt'), meta?.prompt)
  assert.equal(mem.ttls.get(PRK.vote(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(mem.ttls.get(PRK.tally(1)), TALLY_TTL_SECONDS)
})

test('the vote survives withdrawing the answer but needs one to change', async () => {
  await answered('t2_alice')
  ok(await vote({vote: 'up'}))
  ok(await post(Endpoint.AnswerWithdraw, {}))
  err(await vote({vote: 'down'}), 409, 'closed')
  const x = xOf(await state())
  assert.equal(x?.mine, 'up')
  assert.equal(x?.up, 1)
})

test('concurrent double-submits never count twice', async () => {
  await answered('t2_alice')
  const results = await Promise.all([
    vote({vote: 'up'}),
    vote({vote: 'up'}),
    vote({vote: 'up'}),
  ])
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body))
  let x = xOf(await state())
  assert.equal(x?.total, 1)
  assert.equal(x?.up, 1)

  const mixed = await Promise.all([vote({vote: 'down'}), vote({vote: 'up'})])
  assert.ok(mixed.some(r => r.status === 200))
  x = xOf(await state())
  assert.ok(x)
  assert.equal(x.total, 1, 'still one vote for one player')
  assert.equal(x.mine === 'up' ? x.up : x.down, 1)
})

test('writes are rate limited per user', async () => {
  await answered('t2_alice')
  for (let i = 0; i < VOTES_PER_MINUTE; i++) {
    ok(await vote({vote: i % 2 ? 'up' : 'down'}))
  }
  err(await vote({vote: 'up'}), 429, 'rate_limited')
  await answered('t2_bob')
  ok(await vote({vote: 'up'}))
})

test('voting closes when the day closes or rolls over; old votes still show', async () => {
  await answered('t2_alice')
  ok(await vote({vote: 'up'}))
  await redis.set(K.dayClosed(1), '1')
  err(await vote({vote: 'down'}), 409, 'closed')
  let x = xOf(await state())
  assert.equal(x?.open, false)
  assert.equal(x?.mine, 'up')

  await redis.del(K.dayClosed(1))
  // The live day moves on; post 1 still resolves to day 1.
  await redis.hSet(K.postDay, {t3_post1: '1'})
  await setPrompt(2, 'Name a fruit')
  await redis.set(K.currentDay, '2')
  err(await vote({vote: 'down'}), 409, 'closed')
  x = xOf(await state())
  assert.equal(x?.open, false)
  assert.equal(x?.day, 1)
  assert.equal(x?.up, 1)
})

test('a corrupt tally never goes negative', async () => {
  await answered('t2_alice')
  ok(await vote({vote: 'up'}))
  await redis.hSet(PRK.tally(1), {up: '0'})
  const x = ok(await vote({vote: 'down'})).extras
  assert.equal(x.up, 0)
  assert.equal(x.down, 1)
  assert.equal(mem.hGet(PRK.tally(1), 'up'), '0')
})

test('summary is moderator-only and sorted by approval', async () => {
  err(await summary(), 403, 'blocked')
  assert.equal(xOf(await state())?.isMod, false)

  mods.add('name_t2_mod')
  as('t2_mod')
  assert.equal(xOf(await state())?.isMod, true, 'state hints the hub item')

  await setPrompt(2, 'Name a fruit', 'seed-fruit')
  await setPrompt(3, 'Name a colour')
  await setPrompt(4, 'Name a pet')
  await redis.set(K.currentDay, '4')
  await redis.hSet(PRK.tally(1), {up: '1', down: '3'})
  await redis.hSet(PRK.tally(2), {up: '4', down: '1'})
  await redis.hSet(PRK.tally(3), {up: '2', down: '0'})
  // Day 5's tally exists without meta and is outside the window: never listed.
  await redis.hSet(PRK.tally(5), {up: '9', prompt: 'Future'})

  const s = ok(await summary())
  assert.equal(s.currentDay, 4)
  assert.deepEqual(
    s.prompts.map(p => p.day),
    [3, 2, 1, 4],
  )
  const [p3, p2, p1, p4] = s.prompts
  assert.equal(p3?.prompt, 'Name a colour')
  assert.equal(p3?.percent, 100)
  assert.equal(p2?.promptId, 'seed-fruit')
  assert.equal(p2?.percent, 80)
  assert.equal(p1?.percent, 25)
  assert.equal(p4?.percent, null)
  assert.equal(p4?.total, 0)
  assert.deepEqual(s.overall, {up: 7, down: 4, total: 11, percent: 64})
})

test('summary uses the prompt snapshot when the day meta is gone and caps at 30 days', async () => {
  mods.add('name_t2_mod')
  as('t2_mod')
  for (let d = 2; d <= 40; d++) await setPrompt(d, `Prompt ${d}`)
  await redis.set(K.currentDay, '40')
  await redis.del(K.dayMeta(39))
  await redis.hSet(PRK.tally(39), {up: '1', prompt: 'Kept', promptId: 'x'})
  await redis.del(K.dayMeta(38))
  const s = ok(await summary())
  assert.equal(s.prompts.length, SUMMARY_DAYS - 1, 'day 38 has no prompt')
  assert.equal(s.prompts[0]?.day, 39)
  assert.equal(s.prompts[0]?.prompt, 'Kept')
  assert.ok(s.prompts.every(p => p.day > 40 - SUMMARY_DAYS))
})

test('a failing redis read in the state hook never breaks the core state', async () => {
  const real = redis.hGetAll.bind(redis)
  stub(redis, 'hGetAll', async (key: string) => {
    if (key.startsWith('agora:f:prompt-reactions:')) throw Error('boom')
    return real(key)
  })
  try {
    const s = await state()
    assert.equal(s.extras?.[ID], undefined)
    assert.ok(s.ask)
  } finally {
    restore.pop()?.()
  }
})

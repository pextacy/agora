// Feature tests: prompt-bank. Pure line checks plus the check/queue routes end to end through the
// real router with the in-memory Redis/Reddit mocks, writing into the core prompt queue.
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
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

import '../src/server/features/prompt-bank.ts'
import {prompts} from '../src/server/config.ts'
import {choosePromptForDay} from '../src/server/days.ts'
import {
  checkLines,
  type KnownPrompts,
  readPaste,
  seedKeys,
} from '../src/server/features/prompt-bank.ts'
import {
  compileEntry,
  saveBlocklist,
} from '../src/server/features/reports-blocklist.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {
  PROMPT_BANK_LINES_MAX,
  type PromptBankCheckRsp,
  PromptBankEndpoint,
  type PromptBankExtras,
  type PromptBankQueueRsp,
  promptKey,
  splitPromptLines,
} from '../src/shared/features/prompt-bank.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}
/** Acts as a moderator (the cached mod check in src/server/perm.ts). */
function asMod(userId = 't2_mod') {
  as(userId)
  mem.set(`agora:mod:name_${userId}`.toLowerCase(), '1')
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
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const gone = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', () => ({all: async () => []}))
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
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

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

function ok<T>(r: {status: number; body: unknown}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const state = async () => ok<StateRsp>(await get<StateRsp>(Endpoint.State))

const ID = 'prompt-bank'
const SEED = prompts.prompts[3]?.prompt ?? ''
const none: KnownPrompts = {
  seeds: new Set(),
  queue: new Set(),
  history: new Set(),
}

// ------------------------------------------------------------------ pure helpers

test('splitPromptLines drops blanks and list markers, keeps line numbers', () => {
  assert.deepEqual(
    splitPromptLines(
      '1. Name a fruit\r\n\n- Name  a  dog\n• Name a cat\n  \n2) Name a bird',
    ),
    [
      {line: 1, text: 'Name a fruit'},
      {line: 3, text: 'Name a dog'},
      {line: 4, text: 'Name a cat'},
      {line: 6, text: 'Name a bird'},
    ],
  )
  assert.equal(promptKey('Name a Café!'), 'name a cafe')
})

test('checkLines reports every reason in order', () => {
  const known: KnownPrompts = {
    seeds: seedKeys(),
    queue: new Set([promptKey('Name a queued thing')]),
    history: new Set([promptKey('Name an asked thing')]),
  }
  const blocklist = [compileEntry('pineapple')].filter(e => e !== null)
  const raw = [
    'Short',
    `Name ${'x'.repeat(90)}`,
    'Name something at www.example.com',
    'Name a pineapple topping',
    'Name a good breakfast',
    'name a GOOD breakfast!',
    SEED,
    'Name a queued thing',
    'Name an asked thing',
    'Name a rainy day plan',
  ].join('\n')
  const out = checkLines(raw, known, blocklist)
  assert.deepEqual(
    out.map(l => l.status),
    [
      'too_short',
      'too_long',
      'blocked',
      'custom_blocked',
      'ok',
      'dup_paste',
      'dup_seed',
      'dup_queue',
      'dup_history',
      'ok',
    ],
  )
  assert.match(out[3]?.reason ?? '', /pineapple/)
  assert.equal(out[4]?.reason, '')
  assert.ok(out.every(l => l.status === 'ok' || l.reason.length > 0))
})

test('checkLines stops accepting when the queue has no room', () => {
  const out = checkLines('Name a red thing\nName a blue thing', none, [], 1)
  assert.deepEqual(
    out.map(l => l.status),
    ['ok', 'queue_full'],
  )
})

test('readPaste bounds the input', () => {
  const code = (body: Record<string, unknown>) => {
    try {
      readPaste(body)
      return 'ok'
    } catch (e) {
      assert.ok(e instanceof FeatureError)
      return e.code
    }
  }
  assert.equal(code({}), 'empty')
  assert.equal(code({text: ' \n \n'}), 'empty')
  assert.equal(code({text: 'x'.repeat(7000)}), 'too_long')
  const many = Array.from(
    {length: PROMPT_BANK_LINES_MAX + 1},
    (_, i) => `Name thing ${i}`,
  ).join('\n')
  assert.equal(code({text: many}), 'too_long')
  assert.equal(code({text: 'Name a thing'}), 'ok')
})

// ------------------------------------------------------------------ routes

test('only moderators can check or queue', async () => {
  err(
    await post(PromptBankEndpoint.Check, {text: 'Name a fruit'}),
    403,
    'blocked',
  )
  err(
    await post(PromptBankEndpoint.Queue, {text: 'Name a fruit'}),
    403,
    'blocked',
  )
  as(undefined)
  err(
    await post(PromptBankEndpoint.Check, {text: 'Name a fruit'}),
    401,
    'login_required',
  )
  assert.equal((await state()).extras?.[ID], undefined)
})

test('check is a dry run; queue appends accepted lines in paste order', async () => {
  asMod()
  await redis.zAdd(K.promptQueue, {
    member: 'Name an old queued prompt',
    score: 5,
  })
  await redis.hSet(K.dayMeta(1), {prompt: 'Name something from yesterday'})
  await saveBlocklist(['pineapple'])
  const paste = [
    'Name a sound you love',
    'Name something from yesterday',
    'Name a pineapple dish',
    SEED,
    'Name an old queued prompt',
    'Name a thing in your bag',
  ].join('\n')
  const checked = ok<PromptBankCheckRsp>(
    await post(PromptBankEndpoint.Check, {text: paste}),
  )
  assert.equal(checked.accepted, 2)
  assert.equal(checked.queueSize, 1)
  assert.deepEqual(
    checked.lines.map(l => l.status),
    ['ok', 'dup_history', 'custom_blocked', 'dup_seed', 'dup_queue', 'ok'],
  )
  assert.equal(await redis.zCard(K.promptQueue), 1, 'check writes nothing')
  assert.deepEqual((await state()).extras?.[ID] as PromptBankExtras, {
    isMod: true,
    queueSize: 1,
  })

  const queued = ok<PromptBankQueueRsp>(
    await post(PromptBankEndpoint.Queue, {text: paste}),
  )
  assert.equal(queued.queued, 2)
  assert.equal(queued.queueSize, 3)
  assert.deepEqual(
    queued.lines.filter(l => l.status === 'ok').map(l => [l.text, l.position]),
    [
      ['Name a sound you love', 2],
      ['Name a thing in your bag', 3],
    ],
  )
  const again = ok<PromptBankQueueRsp>(
    await post(PromptBankEndpoint.Queue, {text: paste}),
  )
  assert.equal(again.queued, 0)
  assert.equal(again.lines[0]?.status, 'dup_queue')
  assert.equal(again.queueSize, 3)
  // The core rollover pops them in that order.
  assert.equal(
    (await choosePromptForDay(2)).prompt,
    'Name an old queued prompt',
  )
  assert.equal((await choosePromptForDay(3)).prompt, 'Name a sound you love')
  assert.equal((await choosePromptForDay(4)).prompt, 'Name a thing in your bag')
})

test('requests are rate limited per moderator', async () => {
  asMod()
  for (let i = 0; i < 20; i++)
    ok(await post(PromptBankEndpoint.Check, {text: 'Name a fruit'}))
  err(
    await post(PromptBankEndpoint.Check, {text: 'Name a fruit'}),
    429,
    'rate_limited',
  )
})

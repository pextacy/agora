// Feature tests: filter-tester. The rule-by-rule explanation against the real filter and the
// custom blocklist, plus the route end to end through the real router with the in-memory mocks.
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

import '../src/server/features/filter-tester.ts'
import {explain} from '../src/server/features/filter-tester.ts'
import {
  compileEntry,
  saveBlocklist,
} from '../src/server/features/reports-blocklist.ts'
import {filterAnswer} from '../src/server/moderation.ts'
import {
  FilterTesterEndpoint,
  type FilterTestRsp,
} from '../src/shared/features/filter-tester.ts'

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

const ID = 'filter-tester'
const results = (r: FilterTestRsp) => r.rules.map(x => `${x.id}:${x.result}`)
const list = [compileEntry('spoiler')].filter(e => e !== null)

test('explain: an ordinary answer passes every rule', () => {
  const r = explain('  pizza ', list, 30)
  assert.equal(r.verdict, 'allowed')
  assert.equal(r.cleaned, 'Pizza')
  assert.ok(r.groupKey.length > 0)
  assert.deepEqual(results(r), [
    'length:pass',
    'personal_info:pass',
    'blocked_terms:pass',
    'custom_blocklist:pass',
  ])
  assert.match(r.rules[3]?.detail ?? '', /1 entry/)
})

test('explain names the rule that blocks', () => {
  const pii = explain('mail me at a@b.com', list, 30)
  assert.deepEqual(results(pii), [
    'length:pass',
    'personal_info:block',
    'blocked_terms:skip',
    'custom_blocklist:skip',
  ])
  const term = explain('n1gger', list, 30)
  assert.deepEqual(results(term).slice(1, 3), [
    'personal_info:pass',
    'blocked_terms:block',
  ])
  const custom = explain('sp0iler alert', list, 30)
  assert.equal(custom.rules[3]?.result, 'block')
  assert.match(custom.rules[3]?.detail ?? '', /"spoiler"/)
  const long = explain('a very long answer that goes past the limit', list, 30)
  assert.equal(long.verdict, 'blocked')
  assert.deepEqual(results(long), [
    'length:block',
    'personal_info:pass',
    'blocked_terms:pass',
    'custom_blocklist:pass',
  ])
  const empty = explain('!!!', [], 30)
  assert.equal(empty.verdict, 'blocked')
  assert.equal(empty.groupKey, '')
  assert.equal(empty.rules[0]?.result, 'block')
  assert.equal(empty.rules[1]?.result, 'skip')
})

test('explain agrees with filterAnswer on the verdict for short texts', () => {
  for (const t of [
    'pizza',
    'call 555 123 4567',
    'nazi',
    'class',
    'hell yes',
    'u/someone',
  ]) {
    const real = filterAnswer(t, 30).ok
    assert.equal(explain(t, [], 30).verdict === 'allowed', real, t)
  }
})

test('route: mods only, validated, rate limited, reads the blocklist fresh', async () => {
  err(await post(FilterTesterEndpoint.Test, {text: 'pizza'}), 403, 'blocked')
  assert.equal((await state()).extras?.[ID], undefined)
  as(undefined)
  err(
    await post(FilterTesterEndpoint.Test, {text: 'pizza'}),
    401,
    'login_required',
  )
  asMod()
  assert.deepEqual((await state()).extras?.[ID], {isMod: true})
  err(await post(FilterTesterEndpoint.Test, {text: '  '}), 400, 'empty')
  err(
    await post(FilterTesterEndpoint.Test, {text: 'x'.repeat(201)}),
    400,
    'too_long',
  )
  assert.equal(
    ok<FilterTestRsp>(await post(FilterTesterEndpoint.Test, {text: 'Spoilers'}))
      .verdict,
    'allowed',
  )
  await saveBlocklist(['spoil*'])
  const r = ok<FilterTestRsp>(
    await post(FilterTesterEndpoint.Test, {text: 'Spoilers'}),
  )
  assert.equal(r.verdict, 'blocked')
  assert.match(r.rules[3]?.detail ?? '', /spoil\*/)
  for (let i = 0; i < 26; i++)
    await post(FilterTesterEndpoint.Test, {text: 'pizza'})
  err(
    await post(FilterTesterEndpoint.Test, {text: 'pizza'}),
    429,
    'rate_limited',
  )
})

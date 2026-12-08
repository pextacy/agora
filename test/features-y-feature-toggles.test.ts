// Feature tests: feature-toggles. Pure helpers are unit-tested; the mod routes and the state
// extras run end to end through the real router (src/server/server.ts) with the in-memory
// Redis/Reddit mocks. The module is imported for its side-effect registration.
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
import '../src/server/features/feature-toggles.ts'
import {
  CHANGES_PER_MINUTE,
  FTK,
  parseSetBody,
  readDisabled,
} from '../src/server/features/feature-toggles.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  classOwner,
  cleanDisabled,
  FeatureTogglesEndpoint,
  type FeatureTogglesExtras,
  type FeatureTogglesRsp,
  isFeatureId,
  isSwitchable,
  MAX_DISABLED,
} from '../src/shared/features/feature-toggles.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'feature-toggles'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
const mods = new Set<string>()
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}
const MOD = 't2_mod'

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

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  stub(reddit, 'getModerators', (opts: {username?: string}) => ({
    all: async () =>
      opts.username && mods.has(opts.username.toLowerCase())
        ? [{username: opts.username}]
        : [],
  }))
  // Commands / calls other registered features make that the shared mock lacks.
  stub(redis, 'zRemRangeByScore', async () => 0)
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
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
  mods.add(`name_${MOD}`)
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

function ok<T extends object>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const setSwitch = (id: unknown, enabled: unknown) =>
  post<FeatureTogglesRsp | ErrorRsp>(FeatureTogglesEndpoint.Set, {id, enabled})
const extras = async () =>
  ok(await get<StateRsp>(Endpoint.State)).extras?.[ID] as
    | FeatureTogglesExtras
    | undefined

// ------------------------------------------------------------------ pure helpers

test('isFeatureId / isSwitchable', () => {
  assert.equal(isFeatureId('first-finders'), true)
  assert.equal(isFeatureId('a'), true)
  assert.equal(isFeatureId(''), false)
  assert.equal(isFeatureId('-x'), false)
  assert.equal(isFeatureId('Bad'), false)
  assert.equal(isFeatureId('x'.repeat(41)), false)
  assert.equal(isFeatureId('a b'), false)
  assert.equal(isFeatureId(5), false)
  assert.equal(isSwitchable('duels'), true)
  assert.equal(isSwitchable('feature-toggles'), false)
  assert.equal(isSwitchable('hub'), false)
  assert.equal(isSwitchable('settings'), false)
})

test('cleanDisabled sorts, dedupes, drops junk and protected ids', () => {
  assert.deepEqual(cleanDisabled(null), [])
  assert.deepEqual(cleanDisabled('duels'), [])
  assert.deepEqual(
    cleanDisabled([
      'teams',
      'duels',
      'teams',
      'hub',
      'Bad',
      7,
      'feature-toggles',
    ]),
    ['duels', 'teams'],
  )
  const many = Array.from({length: MAX_DISABLED + 10}, (_, i) => `f${i}`)
  assert.equal(cleanDisabled(many).length, MAX_DISABLED)
})

test('classOwner follows the f-<id> naming rule, longest id wins', () => {
  const ids = ['mod', 'mod-polls', 'duels', 'hub']
  assert.equal(classOwner('f-duels', ids), 'duels')
  assert.equal(classOwner('f-duels-card', ids), 'duels')
  assert.equal(classOwner('f-mod-polls-card', ids), 'mod-polls')
  assert.equal(classOwner('f-mod-x', ids), 'mod')
  assert.equal(classOwner('f-duelsx', ids), null)
  assert.equal(classOwner('card', ids), null)
  assert.equal(classOwner('duels', ids), null)
})

test('parseSetBody validates id and flag', () => {
  assert.deepEqual(parseSetBody({id: 'duels', enabled: false}), {
    id: 'duels',
    enabled: false,
  })
  assert.throws(() => parseSetBody({id: 'duels'}))
  assert.throws(() => parseSetBody({id: 'duels', enabled: 'no'}))
  assert.throws(() => parseSetBody({id: '../x', enabled: true}))
  assert.throws(() => parseSetBody({id: 'feature-toggles', enabled: false}))
})

// ------------------------------------------------------------------ routes + extras

test('regular players get no extras while nothing is switched off', async () => {
  assert.equal(await extras(), undefined)
})

test('mods see the isMod hint and an empty list', async () => {
  as(MOD)
  assert.deepEqual(await extras(), {disabled: [], isMod: true})
})

test('set requires login and mod status', async () => {
  as(undefined)
  err(await setSwitch('duels', false), 401, 'login_required')
  as('t2_alice')
  err(await setSwitch('duels', false), 403, 'blocked')
  assert.deepEqual(await readDisabled(), [])
})

test('a mod switches a feature off and on; every player sees it', async () => {
  as(MOD)
  assert.deepEqual(ok(await setSwitch('duels', false)).disabled, ['duels'])
  assert.deepEqual(ok(await setSwitch('teams', false)).disabled, [
    'duels',
    'teams',
  ])
  // Idempotent.
  assert.deepEqual(ok(await setSwitch('teams', false)).disabled, [
    'duels',
    'teams',
  ])
  as('t2_bob')
  assert.deepEqual(await extras(), {disabled: ['duels', 'teams'], isMod: false})
  as(MOD)
  assert.deepEqual(ok(await setSwitch('duels', true)).disabled, ['teams'])
  as('t2_bob')
  assert.deepEqual(await extras(), {disabled: ['teams'], isMod: false})
  // Subreddit config: stored without a TTL.
  assert.ok(mem.hGet(FTK.off, 'teams'))
})

test('set rejects bad input and protected features', async () => {
  as(MOD)
  err(await setSwitch('feature-toggles', false), 400, 'blocked')
  err(await setSwitch('hub', false), 400, 'blocked')
  err(await setSwitch('Not Valid', false), 400, 'empty')
  err(await setSwitch('duels', 'off'), 400, 'empty')
  err(await post(FeatureTogglesEndpoint.Set, []), 400, 'empty')
  assert.deepEqual(await readDisabled(), [])
})

test('reset switches everything back on (mods only)', async () => {
  as(MOD)
  ok(await setSwitch('duels', false))
  ok(await setSwitch('teams', false))
  as('t2_alice')
  err(await post(FeatureTogglesEndpoint.Reset, {}), 403, 'blocked')
  as(MOD)
  assert.deepEqual(
    ok(await post<FeatureTogglesRsp>(FeatureTogglesEndpoint.Reset, {}))
      .disabled,
    [],
  )
  as('t2_alice')
  assert.equal(await extras(), undefined)
})

test('junk fields in the stored hash are ignored', async () => {
  await redis.hSet(FTK.off, {duels: '1', hub: '1', 'Bad Id': '1'})
  as('t2_alice')
  assert.deepEqual(await extras(), {disabled: ['duels'], isMod: false})
})

test('set is rate limited per mod', async () => {
  as(MOD)
  for (let i = 0; i < CHANGES_PER_MINUTE; i++) {
    ok(await setSwitch('duels', i % 2 === 0))
  }
  err(await setSwitch('duels', true), 429, 'rate_limited')
})

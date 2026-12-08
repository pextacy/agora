// Feature tests: avatars. Pure helpers are unit-tested; the routes and the state hook are
// exercised end to end through the real router (src/server/server.ts) with the in-memory
// Redis/Reddit mocks. The feature module is imported for its side-effect registration (the
// registry index does not list it yet). Missing mock calls are patched locally and restored.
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
import '../src/server/features/avatars.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  AVATAR_WRITES_PER_MINUTE,
  AVK,
  avatarFor,
  normaliseUsername,
  parseLookupQuery,
  parseStored,
} from '../src/server/features/avatars.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  AVATAR_LOOKUP_MAX,
  AVATARS,
  type AvatarLookupRsp,
  type AvatarSetRsp,
  AvatarsEndpoint,
  type AvatarsExtras,
  avatarDef,
  isAvatarId,
} from '../src/shared/features/avatars.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'avatars'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, username?: string) {
  ctx = {
    postId: 't3_post1',
    userId,
    username: userId ? (username ?? `Name_${userId}`) : undefined,
  }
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

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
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
  as('t2_alice', 'Alice')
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

const setAvatar = (avatar: unknown) =>
  post<AvatarSetRsp | ErrorRsp>(AvatarsEndpoint.Set, {avatar})
const lookup = (users: string) =>
  get<AvatarLookupRsp | ErrorRsp>(
    `${AvatarsEndpoint.Lookup}?users=${encodeURIComponent(users)}`,
  )
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const xOf = (s: StateRsp) => s.extras?.[ID] as AvatarsExtras | undefined

// ------------------------------------------------------------------ pure helpers

test('the curated set has 24 unique ids and emojis', () => {
  assert.equal(AVATARS.length, 24)
  assert.equal(new Set(AVATARS.map(a => a.id)).size, 24)
  assert.equal(new Set(AVATARS.map(a => a.emoji)).size, 24)
  for (const e of ['🏛️', '🦉', '⚱️', '🍇', '🫒', '⚔️']) {
    assert.ok(
      AVATARS.some(a => a.emoji === e),
      e,
    )
  }
  for (const a of AVATARS) {
    assert.match(a.id, /^[a-z]+$/)
    assert.ok(a.label.length > 0)
  }
})

test('isAvatarId / avatarDef accept only known ids', () => {
  assert.ok(isAvatarId('owl'))
  assert.equal(avatarDef('owl')?.emoji, '🦉')
  for (const v of ['', 'OWL', '🦉', 'toString', '__proto__', null, 3, {}]) {
    assert.ok(!isAvatarId(v), String(v))
    assert.equal(avatarDef(v), null)
  }
})

test('normaliseUsername canonicalises and rejects junk', () => {
  assert.equal(normaliseUsername('Alice'), 'alice')
  assert.equal(normaliseUsername(' u/Bob_1 '), 'bob_1')
  assert.equal(normaliseUsername('/u/x-y'), 'x-y')
  assert.equal(normaliseUsername('U/Caps'), 'caps')
  for (const v of [
    '',
    'u/',
    'a b',
    'a'.repeat(21),
    'a:b',
    'agora:f:x',
    null,
    7,
  ]) {
    assert.equal(normaliseUsername(v), null, String(v))
  }
})

test('parseStored survives garbage', () => {
  assert.equal(parseStored(null), null)
  assert.equal(parseStored(''), null)
  assert.equal(parseStored('{oops'), null)
  assert.equal(parseStored('null'), null)
  assert.equal(parseStored('"owl"'), null)
  assert.equal(parseStored('{"a":"dragon","u":"t2_x"}'), null)
  assert.equal(parseStored('{"a":"owl"}'), null)
  assert.deepEqual(parseStored('{"a":"owl","u":"t2_x","at":"soon"}'), {
    a: 'owl',
    u: 't2_x',
    at: 0,
  })
  assert.deepEqual(parseStored('{"a":"olive","u":"t2_x","at":5}'), {
    a: 'olive',
    u: 't2_x',
    at: 5,
  })
})

test('parseLookupQuery dedupes, drops invalid names and enforces the cap', () => {
  const q = (s: string) => new URLSearchParams(s)
  assert.deepEqual(parseLookupQuery(q('users=Alice,u/bob, ALICE,bad.name!')), [
    'alice',
    'bob',
  ])
  assert.deepEqual(parseLookupQuery(q('users=a&users=b')), ['a', 'b'])
  assert.deepEqual(parseLookupQuery(q('users=!!!')), [])
  assert.throws(
    () => parseLookupQuery(q('')),
    (e: unknown) => e instanceof FeatureError && e.status === 400,
  )
  assert.throws(
    () => parseLookupQuery(q('users=,,')),
    (e: unknown) => e instanceof FeatureError && e.code === 'empty',
  )
  const max = Array.from({length: AVATAR_LOOKUP_MAX}, (_, i) => `u${i}`)
  assert.equal(parseLookupQuery(q(`users=${max.join(',')}`)).length, 50)
  assert.throws(
    () => parseLookupQuery(q(`users=${[...max, 'one_more'].join(',')}`)),
    (e: unknown) => e instanceof FeatureError && e.code === 'too_long',
  )
})

// ------------------------------------------------------------------ routes

test('logged-out players cannot set an avatar but still get empty extras', async () => {
  as(undefined)
  err(await setAvatar('owl'), 401, 'login_required')
  const s = await state()
  assert.deepEqual(xOf(s), {avatar: null})
})

test('a new player has no avatar', async () => {
  assert.deepEqual(xOf(await state()), {avatar: null})
})

test('set stores the avatar with a TTL and state extras return it', async () => {
  const r = ok(await setAvatar('owl'))
  assert.deepEqual(r, {avatar: 'owl'})
  const key = AVK.user('alice')
  const stored = parseStored(mem.get(key))
  assert.equal(stored?.a, 'owl')
  assert.equal(stored?.u, 't2_alice')
  const ttl = mem.ttls.get(key)
  assert.ok(
    ttl !== undefined && ttl > 0 && ttl <= userDataTtlSeconds,
    `ttl ${ttl}`,
  )
  assert.deepEqual(xOf(await state()), {avatar: 'owl'})
  assert.equal(await avatarFor('t2_alice', 'ALICE'), 'owl')

  ok(await setAvatar('olive'))
  assert.deepEqual(xOf(await state()), {avatar: 'olive'})
})

test('set rejects unknown, missing and non-string avatars', async () => {
  for (const v of ['dragon', '🦉', '', 5, {id: 'owl'}, ['owl'], true]) {
    err(await setAvatar(v), 400, 'empty')
  }
  err(await post(AvatarsEndpoint.Set, {}), 400, 'empty')
  err(await post(AvatarsEndpoint.Set, 'owl'), 400, 'empty')
  assert.equal(mem.get(AVK.user('alice')), undefined)
})

test('null clears the avatar', async () => {
  ok(await setAvatar('grapes'))
  assert.deepEqual(ok(await setAvatar(null)), {avatar: null})
  assert.equal(mem.get(AVK.user('alice')), undefined)
  assert.deepEqual(xOf(await state()), {avatar: null})
  // Clearing again is a harmless no-op.
  assert.deepEqual(ok(await setAvatar(null)), {avatar: null})
})

test('writes are rate limited per user', async () => {
  for (let i = 0; i < AVATAR_WRITES_PER_MINUTE; i++) {
    ok(await setAvatar(i % 2 ? 'owl' : 'temple'))
  }
  err(await setAvatar('owl'), 429, 'rate_limited')
  // Another player has their own bucket.
  as('t2_bob', 'Bob')
  ok(await setAvatar('owl'))
})

test('a recycled username does not inherit or clear someone else’s avatar', async () => {
  ok(await setAvatar('swords'))
  as('t2_other', 'alice')
  assert.deepEqual(xOf(await state()), {avatar: null})
  assert.equal(await avatarFor('t2_other', 'alice'), null)
  ok(await setAvatar(null))
  assert.equal(parseStored(mem.get(AVK.user('alice')))?.a, 'swords')
  // Picking takes the name over.
  ok(await setAvatar('owl'))
  assert.deepEqual(xOf(await state()), {avatar: 'owl'})
})

test('state loads re-arm the TTL', async () => {
  ok(await setAvatar('owl'))
  const key = AVK.user('alice')
  mem.expire(key, 60)
  assert.ok((mem.ttls.get(key) ?? 0) <= 60)
  await state()
  assert.ok((mem.ttls.get(key) ?? 0) > 60)
})

test('lookup returns avatars for known users, case-insensitively', async () => {
  ok(await setAvatar('owl'))
  as('t2_bob', 'Bob')
  ok(await setAvatar('amphora'))
  as(undefined)
  const r = ok(await lookup('alice,BOB,u/carol,alice,not valid'))
  assert.deepEqual(r, {
    avatars: {
      alice: {id: 'owl', emoji: '🦉'},
      bob: {id: 'amphora', emoji: '⚱️'},
    },
  })
})

test('lookup validates the list size', async () => {
  err(await get(AvatarsEndpoint.Lookup), 400, 'empty')
  err(await lookup(' , '), 400, 'empty')
  const names = Array.from({length: AVATAR_LOOKUP_MAX + 1}, (_, i) => `n${i}`)
  err(await lookup(names.join(',')), 400, 'too_long')
  const r = ok(await lookup(names.slice(0, AVATAR_LOOKUP_MAX).join(',')))
  assert.deepEqual(r, {avatars: {}})
  assert.deepEqual(ok(await lookup('!!!')), {avatars: {}})
})

test('lookup ignores corrupt records', async () => {
  mem.set(AVK.user('mallory'), '{"a":"<script>","u":"t2_m"}')
  mem.set(AVK.user('eve'), 'not json')
  assert.deepEqual(ok(await lookup('mallory,eve')), {avatars: {}})
})

test('lookup rejects POST', async () => {
  const r = await post(AvatarsEndpoint.Lookup, {users: 'alice'})
  assert.notEqual(r.status, 200)
})

test('state extras survive a redis failure', async () => {
  ok(await setAvatar('owl'))
  const realGet = redis.get.bind(redis)
  stub(redis, 'get', async (key: string) => {
    if (key.startsWith('agora:f:avatars:')) throw Error('redis down')
    return realGet(key)
  })
  try {
    const s = await state()
    assert.deepEqual(xOf(s), {avatar: null})
  } finally {
    restore.pop()?.()
  }
})

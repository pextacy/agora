// Feature tests: mod-welcome. Pure helpers plus the routes and state extras end to end through
// the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks. The feature is
// imported for its side-effect registration (the registry index does not list it yet).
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

import '../src/server/features/mod-welcome.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  MWK,
  parseWelcome,
  validateWelcome,
} from '../src/server/features/mod-welcome.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {
  cleanWelcomeText,
  isModWelcomeExtras,
  ModWelcomeEndpoint,
  type ModWelcomeExtras,
  type ModWelcomeSaveRsp,
  WELCOME_LINES_MAX,
  WELCOME_TEXT_MAX,
  welcomeShapeError,
} from '../src/shared/features/mod-welcome.ts'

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

const ID = 'mod-welcome'
const xOf = (s: StateRsp) => s.extras?.[ID] as ModWelcomeExtras | undefined
const TEXT = 'Hi and welcome. Answer today, guess tomorrow.'

// ------------------------------------------------------------------ pure helpers

test('cleanWelcomeText keeps plain text and a few paragraphs', () => {
  assert.equal(cleanWelcomeText(42), '')
  assert.equal(cleanWelcomeText('  a\u0000b   c ​ '), 'a b c')
  assert.equal(cleanWelcomeText('one\r\n\r\n\ntwo'), 'one\ntwo')
  const many = Array.from({length: 7}, (_, i) => `p${i}`).join('\n')
  const out = cleanWelcomeText(many).split('\n')
  assert.equal(out.length, WELCOME_LINES_MAX)
  assert.equal(out.at(-1), 'p3 p4 p5 p6')
})

test('welcomeShapeError checks length', () => {
  assert.match(welcomeShapeError('') ?? '', /first/)
  assert.match(welcomeShapeError('short') ?? '', /at least/)
  assert.match(
    welcomeShapeError('x'.repeat(WELCOME_TEXT_MAX + 1)) ?? '',
    /or fewer/,
  )
  assert.equal(welcomeShapeError(TEXT), null)
})

test('validateWelcome runs the answer filter', () => {
  assert.equal(validateWelcome(`  ${TEXT}  `), TEXT)
  const code = (raw: unknown) => {
    try {
      validateWelcome(raw)
      return 'ok'
    } catch (e) {
      assert.ok(e instanceof FeatureError)
      return e.code
    }
  }
  assert.equal(code(null), 'too_long')
  assert.equal(code('   '), 'empty')
  assert.equal(code('x'.repeat(WELCOME_TEXT_MAX + 5)), 'too_long')
  assert.equal(code('Welcome, visit www.example.com for more'), 'blocked')
  assert.equal(code('Welcome you nigger to the game'), 'blocked')
})

test('parseWelcome and the extras guard reject malformed data', () => {
  assert.equal(parseWelcome(null), null)
  assert.equal(parseWelcome('{bad'), null)
  assert.equal(
    parseWelcome(JSON.stringify({id: 'a', text: '', updatedAt: 1})),
    null,
  )
  assert.deepEqual(
    parseWelcome(JSON.stringify({id: 'a', text: 't', updatedAt: 1, x: 2})),
    {
      id: 'a',
      text: 't',
      updatedAt: 1,
    },
  )
  assert.equal(isModWelcomeExtras(null), false)
  assert.equal(
    isModWelcomeExtras({isMod: true, welcome: {}, current: null}),
    false,
  )
  assert.equal(
    isModWelcomeExtras({isMod: false, welcome: null, current: null}),
    true,
  )
})

// ------------------------------------------------------------------ routes

test('only moderators can save or clear, and saves are rate limited', async () => {
  as(undefined)
  err(await post(ModWelcomeEndpoint.Save, {text: TEXT}), 401, 'login_required')
  as('t2_alice')
  err(await post(ModWelcomeEndpoint.Save, {text: TEXT}), 403, 'blocked')
  err(await post(ModWelcomeEndpoint.Clear, {}), 403, 'blocked')
  asMod()
  err(await post(ModWelcomeEndpoint.Save, {text: 'hey'}), 400, 'empty')
  err(
    await post(ModWelcomeEndpoint.Save, {text: 'Say hi to u/someone here'}),
    400,
    'blocked',
  )
  const saved = ok<ModWelcomeSaveRsp>(
    await post(ModWelcomeEndpoint.Save, {text: TEXT}),
  )
  assert.equal(saved.welcome.text, TEXT)
  assert.equal(parseWelcome(mem.get(MWK.current))?.id, saved.welcome.id)
  for (let i = 0; i < 10; i++) await post(ModWelcomeEndpoint.Clear, {})
  err(await post(ModWelcomeEndpoint.Save, {text: TEXT}), 429, 'rate_limited')
})

test('first-time players see the welcome until they dismiss it', async () => {
  as('t2_alice')
  assert.equal(xOf(await state()), undefined)
  asMod()
  const saved = ok<ModWelcomeSaveRsp>(
    await post(ModWelcomeEndpoint.Save, {text: `${TEXT}\nSecond line.`}),
  )
  const modView = xOf(await state())
  assert.equal(modView?.isMod, true)
  assert.equal(modView?.welcome, null)
  assert.equal(modView?.current?.id, saved.welcome.id)

  as('t2_alice')
  const first = xOf(await state())
  assert.equal(first?.isMod, false)
  assert.equal(first?.current, null)
  assert.equal(first?.welcome?.text, `${TEXT}\nSecond line.`)

  ok(await post(ModWelcomeEndpoint.Seen, {}))
  assert.equal(mem.ttls.get(MWK.seen('t2_alice')), userDataTtlSeconds)
  assert.equal(xOf(await state())?.welcome, null)

  as(undefined)
  assert.ok(
    xOf(await state())?.welcome,
    'logged-out viewers get it (dismissed on device)',
  )
  err(await post(ModWelcomeEndpoint.Seen, {}), 401, 'login_required')

  as('t2_bob')
  await redis.hSet(K.streak('t2_bob'), {current: '1', best: '1', lastDay: '1'})
  assert.equal(xOf(await state())?.welcome, null, 'returning players skip it')
})

test('clearing removes the welcome for everyone', async () => {
  asMod()
  ok(await post(ModWelcomeEndpoint.Save, {text: TEXT}))
  const c = ok<{cleared: boolean}>(await post(ModWelcomeEndpoint.Clear, {}))
  assert.equal(c.cleared, true)
  assert.equal(
    ok<{cleared: boolean}>(await post(ModWelcomeEndpoint.Clear, {})).cleared,
    false,
  )
  as('t2_alice')
  assert.equal(xOf(await state()), undefined)
})

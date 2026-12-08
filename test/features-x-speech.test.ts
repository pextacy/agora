// Feature test: speech. Pure prefs validation + phrase builders, then the prefs sync routes
// (prefs / save / reset) and the state extras end to end through the real router with the
// in-memory Redis/Reddit mocks.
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
import {userDataTtlSeconds} from '../src/server/config.ts'
import '../src/server/features/speech.ts'
import {
  parseStored,
  SK,
  WRITES_PER_MINUTE,
} from '../src/server/features/speech.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  DEFAULT_SPEECH_PREFS,
  guessPhrase,
  isSpeechSyncView,
  parseSpeechPrefs,
  resultPhrase,
  SPEECH_VOICE_MAX,
  SpeechEndpoint,
  type SpeechPrefs,
  type SpeechSyncView,
  sameSpeechPrefs,
  sanitizeSpeechPrefs,
  speakable,
  strikesPhrase,
} from '../src/shared/features/speech.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'speech'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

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

const devvitCtx = () =>
  ({
    appName: 'agora',
    subredditName: 'testsub',
    subredditId: 't5_test',
    postId: ctx.postId,
    userId: ctx.userId,
    username: ctx.username,
  }) as unknown as Context

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  // Commands other features' hooks may call during api/state that the shared mock lacks.
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hScan', async (key: string) => ({
    cursor: 0,
    fieldValues: Object.entries(mem.hGetAll(key)).map(([field, value]) => ({
      field,
      value,
    })),
  }))
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const drop = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return drop.length > 0 ? mem.zRem(key, drop) : 0
    },
  )
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => ({}))
  stub(settings, 'get', async () => undefined)
  stub(scheduler, 'runJob', async () => 'job1')
  server = createServer(async (req, rsp) => {
    await runWithContext(devvitCtx(), () => onReq(req, rsp))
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

// ------------------------------------------------------------------ http helpers

async function get<T>(path: string): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`)
  return {status: rsp.status, body: (await rsp.json()) as T}
}

async function post<T>(
  path: string,
  body: unknown,
  raw = false,
): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: raw ? (body as string) : JSON.stringify(body),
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

const custom: SpeechPrefs = {
  enabled: true,
  rate: 1.4,
  pitch: 0.8,
  volume: 0.75,
  voice: 'com.apple.voice.Samantha',
  detail: 'brief',
}

const save = (body: unknown) =>
  post<SpeechSyncView | ErrorRsp>(SpeechEndpoint.Save, body)
const read = () => get<SpeechSyncView | ErrorRsp>(SpeechEndpoint.Prefs)
const reset = () => post<{reset: true} | ErrorRsp>(SpeechEndpoint.Reset, {})
const state = async () => ok(await get<StateRsp>(Endpoint.State))

// ------------------------------------------------------------------ fixtures

function view(over: Partial<GuessView> = {}): GuessView {
  return {
    boardDay: 1,
    prompt: 'Name a thing in a bag',
    seeded: false,
    totalAnswers: 100,
    strikesMax: 3,
    strikes: 0,
    status: 'playing',
    score: 0,
    tiles: [
      {rank: 1, label: 'Keys', share: 30, found: false},
      {rank: 2, label: 'Phone', share: 20, found: false},
      {rank: 3, label: null, share: null, found: false},
    ],
    misses: [],
    history: [],
    ...over,
  }
}

// ================================================================== pure helpers

test('sanitizeSpeechPrefs: defaults, clamping, junk', () => {
  assert.deepEqual(sanitizeSpeechPrefs(null), {...DEFAULT_SPEECH_PREFS})
  assert.deepEqual(sanitizeSpeechPrefs('x'), {...DEFAULT_SPEECH_PREFS})
  assert.deepEqual(sanitizeSpeechPrefs([1, 2]), {...DEFAULT_SPEECH_PREFS})
  assert.equal(DEFAULT_SPEECH_PREFS.enabled, false, 'off by default')
  assert.deepEqual(
    sanitizeSpeechPrefs({
      enabled: 'yes',
      rate: 99,
      pitch: -3,
      volume: Number.NaN,
      voice: '  Alex\u0000 ',
      detail: 'loud',
    }),
    {
      enabled: false,
      rate: 2,
      pitch: 0.5,
      volume: 1,
      voice: 'Alex',
      detail: 'full',
    },
  )
  assert.equal(sanitizeSpeechPrefs({rate: 1.23456}).rate, 1.2)
  assert.equal(sanitizeSpeechPrefs({volume: 0.333}).volume, 0.33)
  assert.equal(
    sanitizeSpeechPrefs({voice: 'v'.repeat(SPEECH_VOICE_MAX + 1)}).voice,
    '',
  )
  assert.deepEqual(sanitizeSpeechPrefs(custom), custom)
})

test('parseSpeechPrefs: strict validation', () => {
  assert.deepEqual(parseSpeechPrefs(custom), {ok: true, prefs: custom})
  const bad: [unknown, RegExp][] = [
    [null, /settings/],
    [[], /settings/],
    [{...custom, enabled: 1}, /enabled/],
    [{...custom, rate: 0.4}, /rate/],
    [{...custom, rate: '1'}, /rate/],
    [{...custom, rate: Number.POSITIVE_INFINITY}, /rate/],
    [{...custom, pitch: 2.1}, /pitch/],
    [{...custom, volume: 1.01}, /volume/],
    [{...custom, volume: -0.1}, /volume/],
    [{...custom, voice: 5}, /voice/],
    [{...custom, voice: 'x'.repeat(SPEECH_VOICE_MAX + 1)}, /too long/],
    [{...custom, detail: 'verbose'}, /detail/],
  ]
  for (const [input, re] of bad) {
    const r = parseSpeechPrefs(input)
    assert.equal(r.ok, false, JSON.stringify(input))
    if (!r.ok) assert.match(r.error, re)
  }
  const r = parseSpeechPrefs({...custom, voice: ' a\nb ', rate: 1.04, extra: 1})
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.prefs.voice, 'ab')
    assert.equal(r.prefs.rate, 1)
    assert.equal('extra' in r.prefs, false)
  }
})

test('sameSpeechPrefs / isSpeechSyncView / parseStored', () => {
  assert.equal(sameSpeechPrefs(custom, {...custom}), true)
  assert.equal(sameSpeechPrefs(custom, {...custom, rate: 1.5}), false)
  assert.equal(isSpeechSyncView({prefs: null, updatedAt: null}), true)
  assert.equal(isSpeechSyncView({prefs: custom, updatedAt: 5}), true)
  assert.equal(isSpeechSyncView({prefs: 'x', updatedAt: 5}), false)
  assert.equal(isSpeechSyncView({prefs: null}), false)
  assert.equal(isSpeechSyncView(null), false)

  assert.equal(parseStored(null), null)
  assert.equal(parseStored(''), null)
  assert.equal(parseStored('{nope'), null)
  assert.equal(parseStored('null'), null)
  assert.equal(parseStored(JSON.stringify({at: 1})), null)
  assert.deepEqual(parseStored(JSON.stringify({p: {rate: 9}, at: 'x'})), {
    p: {...DEFAULT_SPEECH_PREFS, rate: 2},
    at: 0,
  })
})

test('speakable strips symbols synthesisers read literally', () => {
  assert.equal(speakable('  *Mac*_and_cheese  '), 'Mac and cheese')
  assert.equal(speakable('a\u0007b <i>c</i>'), 'a b i c /i')
  assert.equal(speakable('Rock & roll'), 'Rock & roll')
})

test('strikesPhrase', () => {
  assert.equal(strikesPhrase(view(), 'full'), '3 strikes left.')
  assert.equal(strikesPhrase(view(), 'brief'), '')
  assert.equal(strikesPhrase(view({strikes: 1}), 'brief'), '2 strikes left.')
  assert.equal(strikesPhrase(view({strikes: 2}), 'full'), 'Last strike left.')
  assert.equal(
    strikesPhrase(view({strikes: 3, status: 'lost'}), 'full'),
    '',
    'nothing once the game is over',
  )
})

test('guessPhrase: hit, miss, repeat, invalid', () => {
  const hitView = view({
    tiles: [
      {rank: 1, label: 'Keys', share: 30, found: true},
      {rank: 2, label: 'Phone', share: 20, found: false},
      {rank: 3, label: null, share: null, found: false},
    ],
  })
  assert.equal(
    guessPhrase('hit', 0, hitView, 'full'),
    'Hit! Keys, number 1, 30 percent. 1 of 3 found. 3 strikes left.',
  )
  assert.equal(guessPhrase('hit', 0, hitView, 'brief'), 'Hit! Keys.')
  assert.equal(guessPhrase('hit', 9, hitView, 'full'), 'Hit! 3 strikes left.')
  assert.equal(guessPhrase('hit', null, hitView, 'brief'), 'Hit!')

  const missView = view({strikes: 1, misses: ['wallet']})
  assert.equal(
    guessPhrase('miss', null, missView, 'full', 'wallet'),
    'Miss. wallet is not on the board. 2 strikes left.',
  )
  assert.equal(
    guessPhrase('miss', null, missView, 'brief', 'wallet'),
    'Miss. 2 strikes left.',
  )
  assert.equal(
    guessPhrase('miss', null, view({strikes: 2}), 'full'),
    'Miss. Last strike left.',
  )
  assert.equal(
    guessPhrase('miss', null, view({strikes: 3, status: 'lost'}), 'full', 'x'),
    'Miss. x is not on the board.',
    'result is said separately',
  )
  assert.equal(guessPhrase('repeat', 0, hitView, 'full'), 'Already found Keys.')
  assert.equal(
    guessPhrase('repeat', null, view(), 'full'),
    'Already tried that.',
  )
  assert.equal(
    guessPhrase('invalid', null, view(), 'full'),
    'That guess doesn’t count.',
  )
})

test('resultPhrase: won, lost, playing', () => {
  const won = view({
    status: 'won',
    score: 50,
    tiles: view().tiles.map(t => ({...t, found: true})),
  })
  assert.equal(
    resultPhrase(won, 45, 'full'),
    'You won! All 3 answers found. Final score 45 points.',
  )
  assert.equal(resultPhrase(won, undefined, 'brief'), 'You won! 50 points.')
  const lost = view({
    status: 'lost',
    strikes: 3,
    score: 1,
    tiles: [
      {rank: 1, label: 'Keys', share: 30, found: true},
      {rank: 2, label: 'Phone', share: 20, found: false},
    ],
  })
  assert.equal(
    resultPhrase(lost, undefined, 'full'),
    'Game over. You found 1 of 2. Final score 1 point.',
  )
  assert.equal(resultPhrase(lost, 12.6, 'brief'), 'Game over. 13 points.')
  assert.equal(resultPhrase(lost, Number.NaN, 'brief'), 'Game over. 1 point.')
  assert.equal(resultPhrase(view(), 10, 'full'), '')
})

// ================================================================== routes

test('logged out: every route needs login, state has no speech extras', async () => {
  as(undefined)
  err(await read(), 401, 'login_required')
  err(await save(custom), 401, 'login_required')
  err(await reset(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
  assert.equal(mem.data.size > 0, true)
  assert.equal(
    [...mem.data.keys()].some(k => k.startsWith('agora:f:speech:')),
    false,
    'logged-out requests write nothing (not even rate buckets)',
  )
})

test('fresh user: empty prefs view, no state extras', async () => {
  assert.deepEqual(ok(await read()), {prefs: null, updatedAt: null})
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('save → read → state extras, with TTL', async () => {
  const before = Date.now()
  const saved = ok(await save(custom)) as SpeechSyncView
  assert.deepEqual(saved.prefs, custom)
  assert.ok(saved.updatedAt !== null && saved.updatedAt >= before)

  const key = SK.prefs('t2_alice')
  assert.ok(key.startsWith('agora:f:speech:'))
  const exp = mem.expiresAt.get(key)
  assert.ok(exp !== undefined, 'prefs expire')
  const ttl = (exp - before) / 1000
  assert.ok(
    ttl > userDataTtlSeconds - 60 && ttl <= userDataTtlSeconds + 60,
    `ttl ${ttl}`,
  )

  assert.deepEqual(ok(await read()), saved)
  const s = await state()
  assert.deepEqual(s.extras?.[ID], saved)

  // Last write wins; the TTL is refreshed.
  const again = ok(await save({...custom, enabled: false, detail: 'full'}))
  assert.equal((again as SpeechSyncView).prefs?.enabled, false)
  assert.equal((again as SpeechSyncView).prefs?.detail, 'full')
})

test('users are isolated', async () => {
  ok(await save(custom))
  as('t2_bob')
  assert.deepEqual(ok(await read()), {prefs: null, updatedAt: null})
  assert.equal((await state()).extras?.[ID], undefined)
  as('t2_alice')
  assert.deepEqual((ok(await read()) as SpeechSyncView).prefs, custom)
})

test('save rejects invalid input and stores nothing', async () => {
  err(await save({...custom, rate: 5}), 400, 'empty')
  err(await save({enabled: true}), 400, 'empty')
  err(
    await save({...custom, voice: 'x'.repeat(SPEECH_VOICE_MAX + 5)}),
    400,
    'empty',
  )
  err(await save({...custom, detail: 7}), 400, 'empty')
  err(await save([custom]), 400, 'empty')
  const malformed = await post<ErrorRsp>(SpeechEndpoint.Save, '{oops', true)
  err(malformed, 400, 'empty')
  assert.equal(mem.get(SK.prefs('t2_alice')), undefined)
})

test('save normalises voice and numbers', async () => {
  const v = ok(
    await save({...custom, voice: ' \u0000Daniel ', rate: 1.04, volume: 0.333}),
  ) as SpeechSyncView
  assert.equal(v.prefs?.voice, 'Daniel')
  assert.equal(v.prefs?.rate, 1)
  assert.equal(v.prefs?.volume, 0.33)
})

test('wrong method is not found', async () => {
  const r = await post<ErrorRsp>(SpeechEndpoint.Prefs, custom)
  assert.equal(r.status, 404)
  const g = await get<ErrorRsp>(SpeechEndpoint.Save)
  assert.equal(g.status, 404)
})

test('reset deletes the stored copy', async () => {
  ok(await save(custom))
  assert.deepEqual(ok(await reset()), {reset: true})
  assert.equal(mem.get(SK.prefs('t2_alice')), undefined)
  assert.deepEqual(ok(await read()), {prefs: null, updatedAt: null})
  assert.equal((await state()).extras?.[ID], undefined)
  // Idempotent.
  assert.deepEqual(ok(await reset()), {reset: true})
})

test('writes are rate-limited per user per minute, with an expiring bucket', async () => {
  for (let i = 0; i < WRITES_PER_MINUTE; i++) {
    ok(await save({...custom, rate: 1 + (i % 10) / 10}))
  }
  err(await save(custom), 429, 'rate_limited')
  err(await reset(), 429, 'rate_limited')
  // The last accepted write is kept.
  const stored = parseStored(mem.get(SK.prefs('t2_alice')))
  assert.ok(stored)
  // Reads are not limited.
  ok(await read())
  const buckets = [...mem.data.keys()].filter(k =>
    k.startsWith('agora:f:speech:rl:t2_alice:'),
  )
  assert.equal(buckets.length >= 1, true)
  for (const b of buckets) assert.ok(mem.expiresAt.has(b), 'bucket expires')
  // Another user is unaffected.
  as('t2_bob')
  ok(await save(custom))
})

test('invalid input does not consume the rate limit', async () => {
  for (let i = 0; i < WRITES_PER_MINUTE + 5; i++) {
    err(await save({...custom, rate: 9}), 400, 'empty')
  }
  ok(await save(custom))
})

test('corrupted stored data reads as empty and never breaks state', async () => {
  mem.set(SK.prefs('t2_alice'), '{not json')
  assert.deepEqual(ok(await read()), {prefs: null, updatedAt: null})
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
  assert.ok(s.ask, 'core state still served')

  mem.set(SK.prefs('t2_alice'), JSON.stringify({p: {rate: 'fast'}, at: 7}))
  assert.deepEqual(ok(await read()), {
    prefs: {...DEFAULT_SPEECH_PREFS},
    updatedAt: 7,
  })
})

test('state survives a redis failure in the speech hook', async () => {
  ok(await save(custom))
  const realGet = redis.get
  stub(redis, 'get', async (key: string) => {
    if (key.startsWith('agora:f:speech:')) throw Error('boom')
    return realGet.call(redis, key)
  })
  try {
    const s = await state()
    assert.equal(s.extras?.[ID], undefined)
    assert.ok(s.ask)
  } finally {
    restore.pop()?.()
  }
})

// Feature tests: popular-misses. Pure helpers are unit-tested; the routes and hooks are exercised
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
import '../src/server/features/popular-misses.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  ACTIONS_PER_MINUTE,
  MAX_MEMBERS,
  mineOf,
  missMember,
  PMK,
  pickTop,
  recordMiss,
  showable,
} from '../src/server/features/popular-misses.ts'
import {saveBlocklist} from '../src/server/features/reports-blocklist.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  normaliseMissText,
  POPULAR_MISSES_MIN_COUNT,
  POPULAR_MISSES_TOP,
  PopularMissesEndpoint,
  type PopularMissesExtras,
  popularMissCountText,
} from '../src/shared/features/popular-misses.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'popular-misses'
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

/** Redis commands this and other registered features call that the shared mock lacks. */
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
  stub(
    redis,
    'zRemRangeByRank',
    async (key: string, start: number, stop: number) => {
      const gone = mem.zRange(key, start, stop).map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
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
  fillerN = 0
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

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const top = () => get<PopularMissesExtras | ErrorRsp>(PopularMissesEndpoint.Top)
const hide = (body: unknown) =>
  post<PopularMissesExtras | ErrorRsp>(PopularMissesEndpoint.Hide, body)

const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as PopularMissesExtras | undefined

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
/** Board day of post 1 (the prologue board). */
const BOARD_DAY = 0

const FILLERS = [
  'Xylophone',
  'Zeppelin',
  'Kazoo',
  'Accordion',
  'Glacier',
  'Harpsichord',
  'Meteorite',
  'Platypus',
  'Trombone',
  'Quicksand',
  'Narwhal',
  'Obelisk',
]
let fillerN = 0
/** Distinct filler misses per call, so they never reach the shown minimum count. */
const uniqueFillers = () =>
  Array.from({length: 3}, () => FILLERS[fillerN++ % FILLERS.length] ?? '')

/** Plays `misses` (each must be a miss), then unique filler misses until lost. */
async function lose(
  misses: readonly string[],
  fillers: readonly string[] = uniqueFillers(),
): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const m of [...misses, ...fillers]) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(m))
    assert.equal(last.result, 'miss', m)
  }
  assert.ok(last)
  assert.equal(last.state.status, 'lost')
  return last
}

/** Each of `users` misses with `text` once (game left in progress). */
async function missAs(users: readonly string[], text: string): Promise<void> {
  for (const u of users) {
    as(u)
    const r = ok(await guess(text))
    assert.equal(r.result, 'miss', `${u}: ${text}`)
  }
}

// ------------------------------------------------------------------ pure helpers

test('normaliseMissText: lowercase, trimmed, single spaces, no control chars', () => {
  assert.equal(normaliseMissText('  Big   RED\tDog  '), 'big red dog')
  assert.equal(normaliseMissText('Ca​t'), 'ca t')
  assert.equal(normaliseMissText(''), '')
  assert.equal(normaliseMissText(42 as unknown as string), '')
})

test('popularMissCountText pluralises', () => {
  assert.equal(popularMissCountText(1), '1 player')
  assert.equal(popularMissCountText(0), '0 players')
  assert.equal(popularMissCountText(12), '12 players')
})

test('missMember: normalises and rejects empty, too long and offensive guesses', () => {
  assert.equal(missMember('  Volcano '), 'volcano')
  assert.equal(missMember('VOLCANO'), 'volcano')
  assert.equal(missMember('   '), null)
  assert.equal(missMember('x'.repeat(200)), null)
  assert.equal(missMember('faggot'), null)
  assert.equal(missMember('mail me at a@b.com'), null)
  assert.equal(showable(''), false)
  assert.equal(showable('volcano'), true)
})

test('pickTop: min count, hidden, blocked, dedupe, ties, limit and mine', () => {
  const members = [
    {member: 'b', score: 5},
    {member: 'a', score: 5},
    {member: 'solo', score: 1},
    {member: 'hidden one', score: 9},
    {member: 'nigger', score: 50},
    {member: 'c', score: 3},
    {member: 'C', score: 2},
    {member: 'weird', score: Number.NaN},
  ]
  const out = pickTop(members, {
    hidden: new Set(['hidden one']),
    mine: new Set(['c']),
  })
  assert.deepEqual(out, [
    {text: 'a', count: 5, mine: false},
    {text: 'b', count: 5, mine: false},
    {text: 'c', count: 3, mine: true},
  ])
  const many = Array.from({length: 30}, (_, i) => ({
    member: `w${String(i).padStart(2, '0')}`,
    score: 100 - i,
  }))
  const limited = pickTop(many)
  assert.equal(limited.length, POPULAR_MISSES_TOP)
  assert.equal(limited[0]?.text, 'w00')
  assert.equal(pickTop(members, {minCount: 1, limit: 100}).length, 5)
  assert.equal(POPULAR_MISSES_MIN_COUNT, 2)
})

test('mineOf normalises a player’s misses', () => {
  assert.deepEqual(
    [...mineOf(['Volcano', ' big  Dog', ''])],
    ['volcano', 'big dog'],
  )
  assert.equal(mineOf(undefined).size, 0)
})

// ------------------------------------------------------------------ recording

test('every miss is counted per board with a TTL; hits and repeats are not', async () => {
  ok(await guess(prologueLabels[0] ?? ''))
  ok(await guess('Volcano'))
  const rep = ok(await guess('volcano'))
  assert.equal(rep.result, 'repeat')
  assert.equal(mem.zScore(PMK.misses(BOARD_DAY), 'volcano'), 1)
  assert.equal(mem.zCard(PMK.misses(BOARD_DAY)), 1)
  assert.equal(mem.get(PMK.total(BOARD_DAY)), '1')
  assert.equal(mem.ttls.get(PMK.misses(BOARD_DAY)), userDataTtlSeconds)
  assert.equal(mem.ttls.get(PMK.total(BOARD_DAY)), userDataTtlSeconds)
  as('t2_bob')
  ok(await guess('  VOLCANO  '))
  assert.equal(mem.zScore(PMK.misses(BOARD_DAY), 'volcano'), 2)
  assert.equal(mem.get(PMK.total(BOARD_DAY)), '2')
})

test('offensive misses are never stored', async () => {
  const r = ok(await guess('faggot'))
  assert.equal(r.result, 'miss')
  assert.equal(mem.zCard(PMK.misses(BOARD_DAY)), 0)
})

test('recordMiss keeps the zset bounded by trimming the rarest texts', async () => {
  const key = PMK.misses(7)
  mem.zAdd(
    key,
    ...Array.from({length: MAX_MEMBERS}, (_, i) => ({
      member: `m${i}`,
      score: i < 10 ? 1 : 3,
    })),
  )
  await recordMiss(7, 'Brand new')
  assert.equal(mem.zCard(key), MAX_MEMBERS)
  assert.equal(mem.zScore(key, 'm10'), 3)
  await recordMiss(-1, 'ignored')
  await recordMiss(7, '')
  assert.equal(mem.zCard(key), MAX_MEMBERS)
})

// ------------------------------------------------------------------ visibility

test('logged-out users get 401 login_required', async () => {
  as(undefined)
  err(await top(), 401, 'login_required')
  err(await hide({text: 'volcano'}), 401, 'login_required')
  const s = await state()
  assert.equal(xOf(s), undefined)
})

test('nothing is shown while the viewer is still playing', async () => {
  await missAs(['t2_bob', 't2_carol'], 'Volcano')
  as('t2_alice')
  const r = ok(await guess('Volcano'))
  assert.equal(xOf(r), undefined)
  assert.equal(xOf(await state()), undefined)
  err(await top(), 409, 'game_over')
})

test('the game-ending miss is counted and the list arrives with it', async () => {
  await missAs(['t2_bob'], 'Kazoo')
  as('t2_alice')
  const last = await lose(['Volcano', 'Dinosaur', 'Kazoo'], [])
  const x = xOf(last)
  assert.ok(x)
  assert.equal(x.boardDay, BOARD_DAY)
  assert.deepEqual(x.entries, [{text: 'kazoo', count: 2, mine: true}])
  assert.equal(x.totalMisses, 4)
  assert.equal(x.isMod, false)

  const s = xOf(await state())
  assert.deepEqual(s, x)
  assert.deepEqual(ok(await top()), x)
})

test('top 10, most common first, single guesses hidden, own misses marked', async () => {
  const words = [
    'Alpha',
    'Bravo',
    'Charlie',
    'Delta',
    'Echo',
    'Foxtrot',
    'Golf',
    'Hotel',
    'India',
    'Juliet',
    'Kilo',
  ]
  // word i is missed by (12 - i) players: alpha 12 ... kilo 2.
  for (const [i, w] of words.entries()) {
    const users = Array.from({length: 12 - i}, (_, k) => `t2_w${i}_${k}`)
    await missAs(users, w)
  }
  as('t2_solo')
  await lose(['Lonely', 'Echo', 'Zulu'], [])
  const x = ok(await top())
  assert.equal(x.entries.length, POPULAR_MISSES_TOP)
  assert.deepEqual(
    x.entries.map(e => e.text),
    words.slice(0, 10).map(w => w.toLowerCase()),
  )
  assert.equal(x.entries[0]?.count, 12)
  assert.equal(x.entries.find(e => e.text === 'echo')?.mine, true)
  assert.equal(x.entries.find(e => e.text === 'echo')?.count, 9)
  assert.ok(!x.entries.some(e => e.text === 'lonely'))
  assert.ok(!x.entries.some(e => e.text === 'zulu'))
})

test('blocked texts already in the zset are filtered at read time', async () => {
  mem.zAdd(
    PMK.misses(BOARD_DAY),
    {member: 'kike', score: 40},
    {member: 'volcano', score: 3},
  )
  await lose([])
  const x = ok(await top())
  assert.deepEqual(
    x.entries.map(e => e.text),
    ['volcano'],
  )
})

test('texts on the moderators’ custom blocklist are filtered at read time', async () => {
  mem.zAdd(
    PMK.misses(BOARD_DAY),
    {member: 'spoilers galore', score: 40},
    {member: 'volcano', score: 3},
  )
  await saveBlocklist(['spoil*'])
  try {
    await lose([])
    const x = ok(await top())
    assert.deepEqual(
      x.entries.map(e => e.text),
      ['volcano'],
    )
  } finally {
    await saveBlocklist([])
  }
})

// ------------------------------------------------------------------ moderation

test('hide: moderators only, validated, hides for everyone, TTL set', async () => {
  await missAs(['t2_bob', 't2_carol'], 'Volcano')
  await missAs(['t2_bob', 't2_carol'], 'Dinosaur')
  as('t2_alice')
  await lose([])
  err(await hide({text: 'volcano'}), 403, 'blocked')

  mods.add('name_t2_mod')
  as('t2_mod')
  err(await hide({text: 'volcano'}), 409, 'game_over')
  await lose([])
  err(await hide({}), 400, 'empty')
  err(await hide({text: 7}), 400, 'empty')
  err(await hide({text: '   '}), 400, 'empty')
  err(await hide({text: 'x'.repeat(500)}), 400, 'empty')
  const before = ok(await top())
  assert.equal(before.isMod, true)
  assert.deepEqual(
    before.entries.map(e => e.text),
    ['dinosaur', 'volcano'],
  )
  const after = ok(await hide({text: '  VOLCANO '}))
  assert.deepEqual(
    after.entries.map(e => e.text),
    ['dinosaur'],
  )
  assert.equal(mem.hGet(PMK.hidden(BOARD_DAY), 'volcano'), 't2_mod')
  assert.equal(mem.ttls.get(PMK.hidden(BOARD_DAY)), userDataTtlSeconds)

  as('t2_alice')
  const s = xOf(await state())
  assert.ok(s)
  assert.equal(s.isMod, false)
  assert.deepEqual(
    s.entries.map(e => e.text),
    ['dinosaur'],
  )
})

test('the list route is rate limited', async () => {
  await lose([])
  // Pin the clock so the per-minute bucket cannot roll over mid-loop (flaky at :59).
  const realNow = Date.now
  const t = realNow()
  Date.now = () => t
  try {
    for (let i = 0; i < ACTIONS_PER_MINUTE; i++) ok(await top())
    err(await top(), 429, 'rate_limited')
  } finally {
    Date.now = realNow
  }
})

test('a redis failure while recording never breaks the guess', async () => {
  const real = redis.zIncrBy
  stub(redis, 'zIncrBy', async () => {
    throw Error('boom')
  })
  const origError = console.error
  console.error = () => {}
  try {
    const r = ok(await guess('Volcano'))
    assert.equal(r.result, 'miss')
  } finally {
    console.error = origError
    stub(redis, 'zIncrBy', real)
  }
})

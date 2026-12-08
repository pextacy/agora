// Feature tests: board-rating. Pure helpers are unit-tested; the routes and hooks are exercised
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
import '../src/server/features/board-rating.ts'
import {getBoard, saveBoard} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  AGG_TTL_SECONDS,
  BRK,
  bucketField,
  buildExtras,
  inRatingWindow,
  parseAgg,
  parseRateBody,
  parseVote,
  RATINGS_PER_MINUTE,
  summaryDays,
  voteDelta,
} from '../src/server/features/board-rating.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  aggregateOf,
  BoardRatingEndpoint,
  type BoardRatingExtras,
  type BoardRatingRateRsp,
  type BoardRatingSummaryRsp,
  isStars,
  RATING_SUMMARY_DAYS,
  RATING_WINDOW_DAYS,
} from '../src/shared/features/board-rating.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'board-rating'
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

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const rate = (body: unknown) =>
  post<BoardRatingRateRsp | ErrorRsp>(BoardRatingEndpoint.Rate, body)
const summary = () =>
  get<BoardRatingSummaryRsp | ErrorRsp>(BoardRatingEndpoint.Summary)

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[] = []): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as BoardRatingExtras | undefined

/** Copies board 0 to `boardDay` (played on post `boardDay + 1`) with another prompt. */
async function cloneBoard(boardDay: number, prompt: string, seeded = false) {
  const b = await getBoard(0)
  assert.ok(b)
  await saveBoard({...b, day: boardDay, prompt, seeded})
}

// ------------------------------------------------------------------ pure helpers

test('shared: isStars and aggregateOf', () => {
  for (const v of [1, 2, 3, 4, 5]) assert.ok(isStars(v))
  for (const v of [0, 6, 2.5, '3', null, undefined, Number.NaN, -1]) {
    assert.ok(!isStars(v), String(v))
  }
  assert.deepEqual(aggregateOf([0, 0, 0, 0, 0]), {
    count: 0,
    average: null,
    distribution: [0, 0, 0, 0, 0],
  })
  const a = aggregateOf([1, 0, 0, 0, 2])
  assert.equal(a.count, 3)
  assert.equal(a.average, 3.67)
  // Garbage buckets are ignored, short arrays padded.
  assert.deepEqual(
    aggregateOf([-3, Number.NaN, 2]).distribution,
    [0, 0, 2, 0, 0],
  )
  assert.equal(aggregateOf([-3, Number.NaN, 2]).average, 3)
})

test('parseAgg / parseVote survive garbage', () => {
  assert.deepEqual(parseAgg(null), [0, 0, 0, 0, 0])
  assert.deepEqual(
    parseAgg({s1: '2', s3: 'x', s4: '-1', s5: '7', s6: '9', foo: '1'}),
    [2, 0, 0, 0, 7],
  )
  assert.equal(parseVote('4'), 4)
  for (const v of [null, undefined, '', '0', '6', '4.5', ' 4', 'abc']) {
    assert.equal(parseVote(v), null, String(v))
  }
})

test('parseRateBody accepts only integer stars 1-5', () => {
  assert.equal(parseRateBody({stars: 3}), 3)
  for (const b of [
    {},
    {stars: 0},
    {stars: 6},
    {stars: 2.5},
    {stars: '4'},
    {stars: null},
    {stars: true},
  ]) {
    assert.throws(
      () => parseRateBody(b as Record<string, unknown>),
      FeatureError,
      JSON.stringify(b),
    )
  }
})

test('voteDelta moves exactly one count', () => {
  assert.deepEqual(voteDelta(null, 4), [{field: 's4', by: 1}])
  assert.deepEqual(voteDelta(4, 4), [])
  assert.deepEqual(voteDelta(2, 5), [
    {field: 's2', by: -1},
    {field: 's5', by: 1},
  ])
  assert.equal(bucketField(1), 's1')
})

test('inRatingWindow and summaryDays', () => {
  assert.ok(inRatingWindow(5, 5))
  assert.ok(inRatingWindow(5, 5 + RATING_WINDOW_DAYS))
  assert.ok(!inRatingWindow(5, 6 + RATING_WINDOW_DAYS))
  assert.ok(!inRatingWindow(6, 5), 'future post')
  assert.ok(!inRatingWindow(0, 0))
  assert.ok(!inRatingWindow(1.5, 3))
  assert.deepEqual(summaryDays(3), [3, 2, 1])
  const many = summaryDays(30)
  assert.equal(many.length, RATING_SUMMARY_DAYS)
  assert.equal(many[0], 30)
  assert.equal(many.at(-1), 30 - RATING_SUMMARY_DAYS + 1)
  assert.deepEqual(summaryDays(0), [])
})

test('buildExtras merges the aggregate with the player fields', () => {
  const x = buildExtras({
    day: 2,
    dist: [0, 1, 0, 0, 1],
    mine: 5,
    canRate: true,
    isMod: false,
  })
  assert.deepEqual(x, {
    count: 2,
    average: 3.5,
    distribution: [0, 1, 0, 0, 1],
    day: 2,
    mine: 5,
    canRate: true,
    isMod: false,
  })
})

// ------------------------------------------------------------------ routes

test('logged-out users get 401 and read-only extras', async () => {
  as(undefined)
  err(await rate({stars: 4}), 401, 'login_required')
  err(await summary(), 401, 'login_required')
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.mine, null)
  assert.equal(x.canRate, false)
  assert.equal(x.isMod, false)
})

test('cannot rate before finishing the game', async () => {
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.canRate, false)
  err(await rate({stars: 4}), 409, 'closed')
  ok(await guess(prologueLabels[0] ?? ''))
  err(await rate({stars: 4}), 409, 'closed')
  assert.equal(mem.get(BRK.vote(1, 't2_alice')), undefined)
})

test('invalid bodies are rejected with 400 and nothing is stored', async () => {
  await play()
  for (const b of [{}, {stars: 0}, {stars: 9}, {stars: '5'}, {stars: 3.2}]) {
    err(await rate(b), 400, 'empty')
  }
  assert.deepEqual(mem.hGetAll(BRK.agg(1)), {})
})

test('finishing sends extras in GuessRsp; rating, changing and re-rating stay consistent', async () => {
  const last = await play([prologueLabels[0] ?? ''])
  const fx = xOf(last)
  assert.ok(fx, 'finish hook extras')
  assert.equal(fx.canRate, true)
  assert.equal(fx.mine, null)
  assert.equal(fx.count, 0)
  assert.equal(fx.day, 1)

  let x = ok(await rate({stars: 4})).extras
  assert.equal(x.mine, 4)
  assert.equal(x.count, 1)
  assert.equal(x.average, 4)

  as('t2_bob')
  await play()
  x = ok(await rate({stars: 2})).extras
  assert.equal(x.count, 2)
  assert.equal(x.average, 3)
  assert.deepEqual(x.distribution, [0, 1, 0, 1, 0])

  as('t2_alice')
  // Change 4 -> 5 moves one count, the total stays 2.
  x = ok(await rate({stars: 5})).extras
  assert.equal(x.count, 2)
  assert.deepEqual(x.distribution, [0, 1, 0, 0, 1])
  assert.equal(x.average, 3.5)
  // Same rating again is a no-op.
  x = ok(await rate({stars: 5})).extras
  assert.equal(x.count, 2)

  const s = xOf(await state())
  assert.ok(s)
  assert.equal(s.mine, 5)
  assert.equal(s.canRate, true)
  assert.equal(s.count, 2)
  assert.equal(s.average, 3.5)

  // TTLs: per-user vote uses the user-data TTL, the aggregate its own.
  assert.equal(mem.ttls.get(BRK.vote(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(mem.ttls.get(BRK.agg(1)), AGG_TTL_SECONDS)
})

test('concurrent double-submits never count twice', async () => {
  await play()
  const results = await Promise.all([
    rate({stars: 3}),
    rate({stars: 3}),
    rate({stars: 3}),
  ])
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body))
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.count, 1)
  assert.deepEqual(x.distribution, [0, 0, 1, 0, 0])

  const mixed = await Promise.all([rate({stars: 1}), rate({stars: 5})])
  assert.ok(mixed.some(r => r.status === 200))
  const y = xOf(await state())
  assert.ok(y)
  assert.equal(y.count, 1, 'still one rating for one player')
  assert.equal(y.distribution[(y.mine ?? 0) - 1], 1)
})

test('writes are rate limited per user', async () => {
  await play()
  for (let i = 0; i < RATINGS_PER_MINUTE; i++) {
    ok(await rate({stars: (i % 5) + 1}))
  }
  err(await rate({stars: 3}), 429, 'rate_limited')
  // Other players are unaffected.
  as('t2_bob')
  await play()
  ok(await rate({stars: 3}))
})

test('ratings close after the window; old ratings are still shown', async () => {
  await play()
  ok(await rate({stars: 4}))
  // Advance the live day past the window; post 1 still resolves to day 1.
  await redis.hSet(K.postDay, {t3_post1: '1'})
  await redis.set(K.currentDay, String(1 + RATING_WINDOW_DAYS + 1))
  err(await rate({stars: 2}), 409, 'closed')
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.mine, 4)
  assert.equal(x.canRate, false)
})

test('a corrupt aggregate never goes negative', async () => {
  await play()
  ok(await rate({stars: 2}))
  // Simulate drift: the bucket the player leaves is already 0.
  await redis.hSet(BRK.agg(1), {s2: '0'})
  const x = ok(await rate({stars: 3})).extras
  assert.deepEqual(x.distribution, [0, 0, 1, 0, 0])
  assert.equal(mem.hGet(BRK.agg(1), 's2'), '0')
})

test('summary is moderator-only and lists per-day averages, newest first', async () => {
  err(await summary(), 403, 'blocked')
  let x = xOf(await state())
  assert.equal(x?.isMod, false)

  mods.add('name_t2_mod')
  as('t2_mod')
  x = xOf(await state())
  assert.equal(x?.isMod, true, 'state hints the hub item')

  // Boards for posts 2 and 3; post 4 has no board.
  await cloneBoard(1, 'Name a fruit')
  await cloneBoard(2, 'Name a colour', true)
  await redis.set(K.currentDay, '4')
  await redis.hSet(BRK.agg(1), {s4: '2'})
  await redis.hSet(BRK.agg(3), {s1: '1', s5: '3'})

  const s = ok(await summary())
  assert.equal(s.currentDay, 4)
  assert.deepEqual(
    s.days.map(d => d.day),
    [3, 2, 1],
  )
  const [d3, d2, d1] = s.days
  assert.equal(d3?.prompt, 'Name a colour')
  assert.equal(d3?.seeded, true)
  assert.equal(d3?.count, 4)
  assert.equal(d3?.average, 4)
  assert.equal(d2?.count, 0)
  assert.equal(d2?.average, null)
  assert.equal(d1?.count, 2)
  assert.equal(d1?.average, 4)
  assert.equal(s.overall.count, 6)
  assert.equal(s.overall.average, 4)
})

test('summary covers at most the last 14 days', async () => {
  mods.add('name_t2_mod')
  as('t2_mod')
  for (let d = 1; d <= 19; d++) await cloneBoard(d, `Prompt ${d}`)
  await redis.set(K.currentDay, '20')
  const s = ok(await summary())
  assert.equal(s.days.length, RATING_SUMMARY_DAYS)
  assert.equal(s.days[0]?.day, 20)
  assert.equal(s.days.at(-1)?.day, 20 - RATING_SUMMARY_DAYS + 1)
})

test('a failing redis read in the state hook never breaks the core state', async () => {
  const real = redis.hGetAll.bind(redis)
  stub(redis, 'hGetAll', async (key: string) => {
    if (key.startsWith('agora:f:board-rating:')) throw Error('boom')
    return real(key)
  })
  try {
    const s = await state()
    assert.equal(s.extras?.[ID], undefined)
    assert.ok(s.guess)
  } finally {
    restore.pop()?.()
  }
})

// Feature tests: first-guess. Pure helpers are unit-tested; recording, extras and the route run
// end to end through the real router (src/server/server.ts) with the in-memory mocks on the
// seeded prologue board. The feature module is imported for its side-effect registration.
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
import '../src/server/features/first-guess.ts'
import {getBoard, removeTile, type StoredBoard} from '../src/server/board.ts'
import {prompts} from '../src/server/config.ts'
import {
  buildCard,
  FGK,
  FIRST_GUESS_READS_PER_MINUTE,
  firstBucket,
  MISS,
  recordFirst,
} from '../src/server/features/first-guess.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  type FirstGuessCardRsp,
  FirstGuessEndpoint,
  type FirstGuessExtras,
  pctOf,
  yoursLine,
} from '../src/shared/features/first-guess.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'first-guess'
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
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', () => ({all: async () => []}))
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
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const g of hits) {
    last = ok(await guess(g))
    assert.equal(last.result, 'hit', g)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const route = () => get<FirstGuessCardRsp | ErrorRsp>(FirstGuessEndpoint.Card)
const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as FirstGuessExtras | undefined
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const label = (i: number) => labels[i] ?? ''

function board(over: Partial<StoredBoard> = {}): StoredBoard {
  return {
    day: 0,
    prompt: 'p',
    seeded: false,
    total: 100,
    tiles: [
      {key: 'a', label: 'A', count: 50, share: 50, aliases: ['a']},
      {key: 'b', label: 'B', count: 30, share: 30, aliases: ['b']},
      {key: 'c', label: 'C', count: 20, share: 20, aliases: ['c']},
    ],
    removed: [],
    ...over,
  }
}

const hist = (n: number) => ({history: new Array(n).fill('hit')}) as GuessView

// ------------------------------------------------------------------ pure helpers

test('pctOf', () => {
  assert.equal(pctOf(0, 0), 0)
  assert.equal(pctOf(1, 3), 33)
  assert.equal(pctOf(5, 0), 0)
})

test('firstBucket only for the first counted guess', () => {
  assert.equal(firstBucket(board(), hist(1), 'hit', 1), 'b')
  assert.equal(firstBucket(board(), hist(1), 'miss', null), MISS)
  assert.equal(firstBucket(board(), hist(2), 'hit', 0), null)
  assert.equal(firstBucket(board(), hist(1), 'repeat', 0), null)
  assert.equal(firstBucket(board(), hist(1), 'invalid', null), null)
  assert.equal(firstBucket(board(), hist(1), 'hit', null), null)
  assert.equal(firstBucket(board(), hist(1), 'hit', 9), null)
  // Index is into visible tiles.
  assert.equal(firstBucket(board({removed: ['a']}), hist(1), 'hit', 0), 'b')
})

test('buildCard: top rows, miss bucket, yours, removed tiles', () => {
  const counts = {a: '5', b: '2', c: '1', [MISS]: '2', junk: 'x'}
  const c = buildCard(board(), counts, 'b')
  assert.equal(c.total, 10)
  assert.deepEqual(
    c.top.map(r => [r.rank, r.label, r.count, r.pct]),
    [
      [1, 'A', 5, 50],
      [2, 'B', 2, 20],
      [3, 'C', 1, 10],
    ],
  )
  assert.deepEqual(c.miss, {rank: null, label: null, count: 2, pct: 20})
  assert.deepEqual(c.yours, {rank: 2, label: 'B', count: 2, pct: 20})
  assert.deepEqual(buildCard(board(), counts, MISS).yours, c.miss)
  assert.equal(buildCard(board(), counts, null).yours, null)

  const hidden = buildCard(board({removed: ['a']}), counts, 'a')
  assert.equal(hidden.yours, null)
  assert.deepEqual(
    hidden.top.map(r => [r.rank, r.label]),
    [
      [1, 'B'],
      [2, 'C'],
    ],
  )
  // Ties keep board order; zero rows are left out.
  const tie = buildCard(board(), {c: '1', a: '1'}, null)
  assert.deepEqual(
    tie.top.map(r => r.label),
    ['A', 'C'],
  )
})

test('yoursLine', () => {
  const base = buildCard(board(), {a: '41', b: '59'}, 'a')
  assert.equal(
    yoursLine(base),
    'Your first guess hit tile #1, like 41% of players.',
  )
  const solo = buildCard(board(), {a: '1', b: '9'}, 'a')
  assert.equal(yoursLine(solo), 'Your first guess hit tile #1.')
  const miss = buildCard(board(), {[MISS]: '3', a: '1'}, MISS)
  assert.equal(yoursLine(miss), 'Your first guess missed, like 75% of players.')
  assert.equal(yoursLine(buildCard(board(), {}, null)), null)
})

test('recordFirst is idempotent per player', async () => {
  assert.equal(await recordFirst(1, 't2_x', 'a'), true)
  assert.equal(await recordFirst(1, 't2_x', 'b'), false)
  assert.equal(mem.hGet(FGK.counts(1), 'a'), '1')
  assert.equal(mem.hGet(FGK.counts(1), 'b'), undefined)
  assert.equal(mem.hGet(FGK.firsts(1), 't2_x'), 'a')
  assert.ok(mem.expiresAt.has(FGK.firsts(1)))
  assert.ok(mem.expiresAt.has(FGK.counts(1)))
})

// ------------------------------------------------------------------ end to end

test('first guesses are recorded and shown only after the game', async () => {
  const b = await getBoard(0)
  assert.ok(b)
  const key0 = b.tiles[0]?.key ?? ''
  // Three players open with tile #1, one with tile #2, one misses.
  for (const u of ['t2_p1', 't2_p2', 't2_p3']) {
    as(u)
    const r = ok(await guess(label(0)))
    assert.equal(xOf(r), undefined, 'nothing while playing')
  }
  as('t2_p4')
  ok(await guess(label(1)))
  as('t2_p5')
  ok(await guess('Volcano'))
  // A second guess never counts.
  ok(await guess(label(0)))
  assert.equal(mem.hGet(FGK.counts(1), key0), '3')
  assert.equal(mem.hGet(FGK.counts(1), MISS), '1')

  as('t2_alice')
  // An invalid / blank guess first does not take the first-guess slot.
  await guess('   ')
  assert.equal(xOf(await state()), undefined)
  err(await route(), 409, 'closed')
  const last = await play([label(0)])
  const card = xOf(last)?.card
  assert.ok(card, JSON.stringify(last.extras))
  assert.equal(card.total, 6)
  assert.deepEqual(card.top[0], {
    rank: 1,
    label: b.tiles[0]?.label,
    count: 4,
    pct: 67,
  })
  assert.equal(card.top[1]?.rank, 2)
  assert.equal(card.miss.count, 1)
  assert.equal(card.yours?.rank, 1)
  assert.equal(
    yoursLine(card),
    'Your first guess hit tile #1, like 67% of players.',
  )
  assert.deepEqual(xOf(await state())?.card, card)
  assert.deepEqual(ok(await route()).card, card)
})

test('a tile hidden by moderators drops off the card', async () => {
  const b = await getBoard(0)
  const key0 = b?.tiles[0]?.key
  assert.ok(key0)
  as('t2_alice')
  await play([label(0)])
  await removeTile(0, key0)
  const card = ok(await route()).card
  assert.equal(card.yours, null)
  assert.ok(!card.top.some(r => r.label === b?.tiles[0]?.label))
})

test('route: login and rate limit', async () => {
  as(undefined)
  err(await route(), 401, 'login_required')
  as('t2_alice')
  await play([])
  for (let i = 0; i < FIRST_GUESS_READS_PER_MINUTE; i++) ok(await route())
  err(await route(), 429, 'rate_limited')
})

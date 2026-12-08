// Feature test: golden-guess. Pure bonus/parse/resolve/extras helpers, then the arm route and
// the guess/score/state hooks end to end through the real router with the in-memory mocks.
// Reddit/realtime/settings/scheduler calls other features might make are stubbed locally.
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
import type {StoredBoard} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import '../src/server/features/golden-guess.ts'
import {
  emptyGolden,
  GK,
  parseGolden,
  resolveGolden,
  type StoredGolden,
  shareOf,
  toExtras,
} from '../src/server/features/golden-guess.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  GOLDEN_BONUS_PERCENT,
  type GoldenArmRsp,
  GoldenGuessEndpoint,
  type GoldenGuessExtras,
  goldenBonus,
} from '../src/shared/features/golden-guess.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'golden-guess'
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

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  // Commands the shared mock lacks that other features' hooks may call during a finish.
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

const guess = async (g: string) =>
  ok(await post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g}))
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const arm = (armed: unknown) =>
  post<GoldenArmRsp | ErrorRsp>(GoldenGuessEndpoint.Arm, {armed})
const goldOf = (x: {extras?: {[k: string]: unknown}}) =>
  x.extras?.[ID] as GoldenGuessExtras | undefined
const record = (userId = 't2_alice') =>
  parseGolden(mem.get(GK.record(1, userId)))
const board = (): StoredBoard => JSON.parse(mem.get(K.board(0)) ?? 'null')

const HITS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']
const hit = (i: number) => HITS[i] ?? ''
const junk = (i: number) => JUNK[i] ?? ''

function fixtureBoard(): StoredBoard {
  const tile = (key: string, share: number) => ({
    key,
    label: key.toUpperCase(),
    count: share,
    share,
    aliases: [key],
  })
  return {
    day: 0,
    prompt: 'p',
    seeded: true,
    total: 100,
    tiles: [tile('a', 30), tile('b', 21), tile('c', 9), tile('gone', 7)],
    removed: ['gone'],
    removedShares: {gone: 7},
  }
}

// ================================================================== pure helpers

test('goldenBonus: half the share, whole points, never negative', () => {
  assert.equal(GOLDEN_BONUS_PERCENT, 50)
  assert.equal(goldenBonus(30), 15)
  assert.equal(goldenBonus(21), 11)
  assert.equal(goldenBonus(1), 1)
  assert.equal(goldenBonus(0), 0)
  assert.equal(goldenBonus(-4), 0)
  assert.equal(goldenBonus(Number.NaN), 0)
  assert.equal(goldenBonus(Number.POSITIVE_INFINITY), 0)
})

test('parseGolden tolerates bad stored data', () => {
  assert.deepEqual(parseGolden(undefined), emptyGolden())
  assert.deepEqual(parseGolden('{'), emptyGolden())
  assert.deepEqual(parseGolden('null'), emptyGolden())
  assert.deepEqual(parseGolden('{"status":"weird"}'), emptyGolden())
  assert.deepEqual(
    parseGolden('{"status":"armed"}'),
    emptyGolden(),
    'armed without armedAt is unusable',
  )
  assert.deepEqual(
    parseGolden('{"status":"armed","armedAt":-1}'),
    emptyGolden(),
  )
  const armed = parseGolden('{"status":"armed","armedAt":2,"bonus":40,"at":5}')
  assert.equal(armed.status, 'armed')
  assert.equal(armed.armedAt, 2)
  assert.equal(armed.bonus, 0, 'bonus only for a hit')
  const h = parseGolden(
    '{"status":"hit","armedAt":0,"tileKey":"a","bonus":9999,"at":1}',
  )
  assert.equal(h.bonus, 100, 'capped')
  assert.equal(h.tileKey, 'a')
  const ready = parseGolden('{"status":"ready","armedAt":3,"tileKey":"x"}')
  assert.equal(ready.armedAt, null)
  assert.equal(ready.tileKey, null)
})

test('shareOf includes tiles removed after publish', () => {
  const b = fixtureBoard()
  assert.equal(shareOf(b, 'a'), 30)
  assert.equal(shareOf(b, 'gone'), 7)
  assert.equal(shareOf(b, 'nope'), 0)
})

test('resolveGolden: waits, then resolves the guess at armedAt', () => {
  const b = fixtureBoard()
  const armed: StoredGolden = {...emptyGolden(), status: 'armed', armedAt: 2}
  assert.equal(
    resolveGolden(emptyGolden(), {found: [], history: []}, b, 1),
    null,
  )
  assert.equal(
    resolveGolden(armed, {found: ['a'], history: ['hit', 'miss']}, b, 1),
    null,
    'golden guess not made yet',
  )
  const miss = resolveGolden(
    armed,
    {found: ['a'], history: ['hit', 'miss', 'miss']},
    b,
    9,
  )
  assert.equal(miss?.status, 'miss')
  assert.equal(miss?.bonus, 0)
  assert.equal(miss?.at, 9)
  // found[hits before armedAt] is the golden tile, even after later hits.
  const h = resolveGolden(
    armed,
    {found: ['a', 'b', 'c'], history: ['hit', 'miss', 'hit', 'hit']},
    b,
    9,
  )
  assert.equal(h?.status, 'hit')
  assert.equal(h?.tileKey, 'b')
  assert.equal(h?.bonus, 11)
  const removed = resolveGolden(
    {...emptyGolden(), status: 'armed', armedAt: 0},
    {found: ['gone'], history: ['hit']},
    b,
    1,
  )
  assert.equal(removed?.bonus, 4, 'removed tile keeps its share')
  const spent = resolveGolden(
    {...emptyGolden(), status: 'hit', armedAt: 0, tileKey: 'a', bonus: 15},
    {found: ['a', 'b'], history: ['hit', 'hit']},
    b,
    1,
  )
  assert.equal(spent, null, 'already spent: no change')
})

test('toExtras: rank/label for hits, toggle only while playing and logged in', () => {
  const b = fixtureBoard()
  const ready = toExtras(emptyGolden(), b, {status: 'playing'}, true)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.canToggle, true)
  assert.equal(ready.playing, true)
  assert.equal(
    toExtras(emptyGolden(), b, {status: 'playing'}, false).canToggle,
    false,
  )
  assert.equal(
    toExtras(emptyGolden(), b, {status: 'won'}, true).canToggle,
    false,
  )
  const h = toExtras(
    {...emptyGolden(), status: 'hit', armedAt: 0, tileKey: 'b', bonus: 11},
    b,
    {status: 'playing'},
    true,
  )
  assert.equal(h.rank, 2)
  assert.equal(h.label, 'B')
  assert.equal(h.bonus, 11)
  assert.equal(h.canToggle, false)
  const g = toExtras(
    {...emptyGolden(), status: 'hit', armedAt: 0, tileKey: 'gone', bonus: 4},
    b,
    null,
    true,
  )
  assert.equal(g.rank, null)
  assert.equal(g.label, null)
})

// ================================================================== routes + hooks

test('arm: login required, body validated, no board', async () => {
  as(undefined)
  err(await arm(true), 401, 'login_required')
  as('t2_alice')
  err(await arm('yes'), 400, 'empty')
  err(await arm(undefined), 400, 'empty')
  mem.del(K.board(0))
  err(await arm(true), 404, 'no_board')
})

test('state extras: logged out sees an unusable charge, logged in a ready one', async () => {
  as(undefined)
  const anon = goldOf(await state())
  assert.ok(anon)
  assert.equal(anon.status, 'ready')
  assert.equal(anon.canToggle, false)
  as('t2_alice')
  const me = goldOf(await state())
  assert.equal(me?.status, 'ready')
  assert.equal(me?.canToggle, true)
  assert.equal(me?.percent, 50)
})

test('arm, disarm, re-arm: idempotent, TTL set, state reflects it', async () => {
  const a = ok(await arm(true))
  assert.equal(a.extras.status, 'armed')
  assert.equal(a.extras.canToggle, true)
  assert.equal(record().armedAt, 0)
  assert.equal(mem.ttls.get(GK.record(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(ok(await arm(true)).extras.status, 'armed', 'idempotent')
  assert.equal(goldOf(await state())?.status, 'armed')
  const d = ok(await arm(false))
  assert.equal(d.extras.status, 'ready')
  assert.equal(record().status, 'ready')
  assert.equal(ok(await arm(false)).extras.status, 'ready')
  // Arming after some guesses points at the next counted guess.
  await guess(hit(0))
  await guess(junk(0))
  ok(await arm(true))
  assert.equal(record().armedAt, 2)
})

test('golden hit: bonus of half the share, charge spent, added to the final score', async () => {
  await guess(hit(0))
  ok(await arm(true))
  const share = board().tiles[1]?.share ?? 0
  const expected = goldenBonus(share)
  assert.ok(expected > 0)
  const r = await guess(hit(1))
  assert.equal(r.result, 'hit')
  const x = goldOf(r)
  assert.equal(x?.status, 'hit')
  assert.equal(x?.bonus, expected)
  assert.equal(x?.rank, 2)
  assert.equal(x?.label, board().tiles[1]?.label)
  assert.equal(x?.canToggle, false)
  // Later guesses keep the outcome.
  const r2 = await guess(hit(2))
  assert.equal(goldOf(r2)?.status, 'hit')
  assert.equal(goldOf(r2)?.bonus, expected)
  // Charge is spent.
  err(await arm(true), 409, 'game_over')
  err(await arm(false), 409, 'game_over')

  // Finish by striking out: final score = found shares + bonus.
  let last: GuessRsp | undefined
  for (let i = 0; i < 5; i++) {
    last = await guess(junk(i))
    if (last.state.status !== 'playing') break
  }
  assert.ok(last)
  assert.equal(last.state.status, 'lost')
  assert.equal(last.finalScore, last.state.score + expected)
  assert.equal(
    mem.zScore(K.leaderboard(1), 't2_alice'),
    last.state.score + expected,
  )
  const s = goldOf(await state())
  assert.equal(s?.status, 'hit')
  assert.equal(s?.playing, false)
})

test('golden miss: no bonus, charge spent; repeats do not spend it', async () => {
  await guess(hit(0))
  ok(await arm(true))
  const rep = await guess(hit(0))
  assert.equal(rep.result, 'repeat')
  assert.equal(goldOf(rep)?.status, 'armed', 'repeat keeps it armed')
  const m = await guess(junk(0))
  assert.equal(m.result, 'miss')
  assert.equal(goldOf(m)?.status, 'miss')
  assert.equal(goldOf(m)?.bonus, 0)
  assert.equal(record().status, 'miss')
  err(await arm(true), 409, 'game_over')
  const h = await guess(hit(1))
  assert.equal(goldOf(h)?.status, 'miss', 'a later hit is not golden')
  let last: GuessRsp | undefined
  for (let i = 1; i < 5; i++) {
    last = await guess(junk(i))
    if (last.state.status !== 'playing') break
  }
  assert.ok(last)
  assert.equal(last.finalScore, last.state.score)
})

test('golden guess that wins the game counts in the final score', async () => {
  for (let i = 0; i < HITS.length - 1; i++) await guess(hit(i))
  ok(await arm(true))
  const lastIdx = HITS.length - 1
  const expected = goldenBonus(board().tiles[lastIdx]?.share ?? 0)
  const r = await guess(hit(lastIdx))
  assert.equal(r.state.status, 'won')
  assert.equal(goldOf(r)?.status, 'hit')
  assert.equal(r.finalScore, r.state.score + expected)
  assert.equal(record().status, 'hit')
})

test('arming after the game is over is refused', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await guess(junk(i))
    if (r.state.status !== 'playing') break
  }
  err(await arm(true), 409, 'game_over')
  const s = goldOf(await state())
  assert.equal(s?.canToggle, false)
  assert.equal(s?.playing, false)
})

test('records are per player and per post', async () => {
  ok(await arm(true))
  as('t2_bob')
  assert.equal(goldOf(await state())?.status, 'ready')
  assert.equal(record('t2_bob').status, 'ready')
  assert.equal(record('t2_alice').status, 'armed')
})

test('arm is rate limited', async () => {
  let limited = false
  for (let i = 0; i < 30; i++) {
    const r = await arm(i % 2 === 0)
    if (r.status === 429) {
      err(r, 429, 'rate_limited')
      limited = true
      break
    }
  }
  assert.ok(limited)
})

test('a stale armed record is resolved by the state hook', async () => {
  await guess(hit(0))
  // Simulate a guess-extras hook that timed out: armed at 0, the hit already happened.
  mem.set(
    GK.record(1, 't2_alice'),
    JSON.stringify({...emptyGolden(), status: 'armed', armedAt: 0, at: 1}),
  )
  const s = goldOf(await state())
  assert.equal(s?.status, 'hit')
  assert.equal(s?.bonus, goldenBonus(board().tiles[0]?.share ?? 0))
  assert.equal(record().status, 'hit')
})

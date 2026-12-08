// Feature tests: rank-order. Pure helpers are unit-tested; routes run end to end through the
// real router with the in-memory mocks. The feature module is imported for its side-effect
// registration.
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
import '../src/server/features/rank-order.ts'
import {answerKey} from '../src/cluster/index.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {seededRandom} from '../src/server/features/higher-lower.ts'
import {
  parseRoSession,
  parseRoStats,
  pickTiles,
  ROK,
  scoreRound,
} from '../src/server/features/rank-order.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  isPermutation,
  RANK_ORDER_SIZE,
  RankOrderEndpoint,
  type RankOrderMeRsp,
  type RankOrderStartRsp,
  type RankOrderSubmitRsp,
  rightPlaces,
  swapPlaces,
} from '../src/shared/features/rank-order.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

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
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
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

function ok<T>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const WORDS = [
  ['Apple', 'Banana', 'Cherry', 'Grape', 'Lemon', 'Mango'],
  ['Hammer', 'Wrench', 'Drill', 'Saw', 'Pliers', 'Chisel'],
  ['Piano', 'Guitar', 'Violin', 'Drums', 'Flute', 'Trumpet'],
  ['Soccer', 'Tennis', 'Hockey', 'Rugby', 'Cricket', 'Boxing'],
  ['Paris', 'London', 'Tokyo', 'Berlin', 'Madrid', 'Rome'],
  ['Robin', 'Eagle', 'Sparrow', 'Pigeon', 'Owl', 'Parrot'],
  ['Shirt', 'Jacket', 'Scarf', 'Gloves', 'Boots', 'Socks'],
  ['Coffee', 'Tea', 'Juice', 'Water', 'Milk', 'Soda'],
  ['Oak', 'Pine', 'Maple', 'Birch', 'Cedar', 'Willow'],
  ['Red', 'Blue', 'Green', 'Yellow', 'Purple', 'Orange'],
]
const SHARES = [30, 25, 15, 12, 10, 8]

function mkBoard(
  day: number,
  words: readonly string[] = WORDS[day % WORDS.length] ?? [],
  shares: readonly number[] = SHARES,
): StoredBoard {
  return {
    day,
    prompt: `Prompt number ${day}`,
    seeded: false,
    total: 100,
    tiles: words.map((w, i) => {
      const key = answerKey(w)
      const share = shares[i] ?? 1
      return {key, label: w, count: share, share, aliases: [key]}
    }),
    removed: [],
  }
}

/** currentDay 10: boards 0..7 are past (eligible), 8 and 9 are too new. */
function seedPast(current = 10, days = current): void {
  mem.set(K.currentDay, String(current))
  for (let d = 0; d < days; d++) mem.set(K.board(d), JSON.stringify(mkBoard(d)))
}

/** Words of boards that are still too new for practice. */
function tooNewWords(current = 10): Set<string> {
  const out = new Set<string>()
  for (let d = current - 2; d < current; d++) {
    for (const w of WORDS[d % WORDS.length] ?? []) out.add(w.toLowerCase())
  }
  return out
}

function clearRates(prefix: string): void {
  for (const k of [...mem.data.keys()]) {
    if (k.startsWith(prefix)) mem.del(k)
  }
}

beforeEach(async () => {
  mem.reset()
  fake.reset()
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

const me = () => get<RankOrderMeRsp | ErrorRsp>(RankOrderEndpoint.Me)
const start = () =>
  post<RankOrderStartRsp | ErrorRsp>(RankOrderEndpoint.Start, {})
const submit = (sessionId: unknown, order: unknown) =>
  post<RankOrderSubmitRsp | ErrorRsp>(RankOrderEndpoint.Submit, {
    sessionId,
    order,
  })

/** The right order (indexes into the shown items), read from the server session. */
function rightOrder(userId = 't2_alice'): number[] {
  const s = parseRoSession(mem.get(ROK.session(userId)))
  assert.ok(s)
  return s.tiles
    .map((t, i) => ({i, share: t.share}))
    .sort((a, b) => b.share - a.share)
    .map(x => x.i)
}

// ------------------------------------------------------------------ pure helpers

test('rightPlaces: exact order, ties may swap', () => {
  assert.deepEqual(rightPlaces([30, 20, 10]), [true, true, true])
  assert.deepEqual(rightPlaces([10, 20, 30]), [false, true, false])
  assert.deepEqual(rightPlaces([20, 20, 10]), [true, true, true])
  assert.deepEqual(rightPlaces([]), [])
})

test('swapPlaces and isPermutation', () => {
  assert.deepEqual(swapPlaces([1, 2, 3], 0, 2), [3, 2, 1])
  assert.deepEqual(swapPlaces([1, 2, 3], 0, 5), [1, 2, 3])
  assert.equal(isPermutation([2, 0, 1], 3), true)
  assert.equal(isPermutation([0, 0, 1], 3), false)
  assert.equal(isPermutation([0, 1], 3), false)
  assert.equal(isPermutation([0, 1, 3], 3), false)
  assert.equal(isPermutation([0, 1, 1.5], 3), false)
  assert.equal(isPermutation('012', 3), false)
})

test('pickTiles takes five of the board; scoreRound scores places', () => {
  const tiles = mkBoard(0).tiles
  const picked = pickTiles(tiles, seededRandom(4))
  assert.equal(picked.length, RANK_ORDER_SIZE)
  assert.equal(new Set(picked.map(t => t.label)).size, RANK_ORDER_SIZE)
  const s = {
    tiles: [
      {label: 'C', share: 10},
      {label: 'A', share: 30},
      {label: 'B', share: 20},
      {label: 'E', share: 5},
      {label: 'D', share: 8},
    ],
  }
  const perfect = scoreRound(s, [1, 2, 0, 4, 3])
  assert.equal(perfect.correct, 5)
  assert.deepEqual(
    perfect.answer.map(a => a.label),
    ['A', 'B', 'C', 'D', 'E'],
  )
  const some = scoreRound(s, [2, 1, 0, 3, 4])
  assert.equal(some.correct, 1)
  assert.deepEqual(
    some.places.map(p => p.right),
    [false, false, true, false, false],
  )
})

test('parse helpers reject junk', () => {
  assert.equal(parseRoSession(null), null)
  assert.equal(
    parseRoSession(
      JSON.stringify({id: 'a'.repeat(32), day: 1, prompt: 'x', tiles: []}),
    ),
    null,
  )
  assert.deepEqual(parseRoStats('{'), {played: 0, perfect: 0, placed: 0})
})

// ------------------------------------------------------------------ routes

test('me and start need past boards; start needs login', async () => {
  mem.set(K.currentDay, '2')
  const m = ok(await me()) as RankOrderMeRsp
  assert.equal(m.available, false)
  err(await start(), 404, 'no_board')
  as(undefined)
  err(await start(), 401, 'login_required')
})

test('start sends labels only, from an old enough board', async () => {
  seedPast()
  const s = ok(await start()) as RankOrderStartRsp
  assert.equal(s.items.length, RANK_ORDER_SIZE)
  assert.ok(!JSON.stringify(s).includes('share'))
  const tooNew = tooNewWords()
  for (const l of s.items) assert.ok(!tooNew.has(l.toLowerCase()))
  const stored = parseRoSession(mem.get(ROK.session('t2_alice')))
  assert.ok(stored && stored.day <= 7)
})

test('boards with fewer than five answers are skipped', async () => {
  mem.set(K.currentDay, '10')
  for (let d = 0; d < 8; d++) {
    mem.set(K.board(d), JSON.stringify(mkBoard(d, ['A', 'B', 'C'])))
  }
  mem.set(K.board(5), JSON.stringify(mkBoard(5)))
  const s = ok(await start()) as RankOrderStartRsp
  const stored = parseRoSession(mem.get(ROK.session('t2_alice')))
  assert.equal(stored?.day, 5)
  assert.equal(s.prompt, 'Prompt number 5')
})

test('submit: perfect order, then the round is closed; stats add up', async () => {
  seedPast()
  const s = ok(await start()) as RankOrderStartRsp
  const r = ok(await submit(s.sessionId, rightOrder())) as RankOrderSubmitRsp
  assert.equal(r.correct, RANK_ORDER_SIZE)
  assert.equal(r.total, RANK_ORDER_SIZE)
  assert.deepEqual(r.stats, {played: 1, perfect: 1, placed: 5})
  err(await submit(s.sessionId, rightOrder()), 404, 'not_found')
  const s2 = ok(await start()) as RankOrderStartRsp
  const reversed = [...rightOrder()].reverse()
  const r2 = ok(await submit(s2.sessionId, reversed)) as RankOrderSubmitRsp
  assert.equal(r2.correct, 1)
  assert.deepEqual(r2.stats, {played: 2, perfect: 1, placed: 6})
  const m = ok(await me()) as RankOrderMeRsp
  assert.deepEqual(m.stats, r2.stats)
})

test('submit validates the order and the session', async () => {
  seedPast()
  const s = ok(await start()) as RankOrderStartRsp
  err(await submit(s.sessionId, [0, 1, 2]), 400, 'empty')
  err(await submit(s.sessionId, [0, 0, 1, 2, 3]), 400, 'empty')
  err(await submit('zz', [0, 1, 2, 3, 4]), 400, 'not_found')
  as('t2_bob')
  err(await submit(s.sessionId, [0, 1, 2, 3, 4]), 404, 'not_found')
})

test('rank-order never touches the daily leaderboard or streak', async () => {
  seedPast()
  const s = ok(await start()) as RankOrderStartRsp
  ok(await submit(s.sessionId, rightOrder()))
  for (const k of mem.data.keys()) {
    assert.ok(!k.includes(':lb'), k)
    assert.ok(!k.startsWith('agora:streak:'), k)
  }
})

test('rank-order start is rate limited', async () => {
  seedPast()
  clearRates('agora:f:rank-order:rl:')
  let last = 200
  for (let i = 0; i < 21; i++) last = (await start()).status
  assert.equal(last, 429)
})

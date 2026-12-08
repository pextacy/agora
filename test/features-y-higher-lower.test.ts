// Feature tests: higher-lower (and the shared practice helpers it exports). Pure helpers are
// unit-tested; routes run end to end through the real router with the in-memory mocks. The
// feature module is imported for its side-effect registration.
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
import '../src/server/features/higher-lower.ts'
import {answerKey} from '../src/cluster/index.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  HLK,
  hashSeed,
  loadPastBoards,
  parseHlSession,
  parseHlStats,
  pickPair,
  seededRandom,
  shuffled,
} from '../src/server/features/higher-lower.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  HigherLowerEndpoint,
  type HigherLowerMeRsp,
  type HigherLowerPickRsp,
  type HigherLowerStartRsp,
  higherLowerSummary,
  higherSide,
} from '../src/shared/features/higher-lower.ts'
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

const me = () => get<HigherLowerMeRsp | ErrorRsp>(HigherLowerEndpoint.Me)
const start = () =>
  post<HigherLowerStartRsp | ErrorRsp>(HigherLowerEndpoint.Start, {})
const pick = (sessionId: unknown, p: unknown) =>
  post<HigherLowerPickRsp | ErrorRsp>(HigherLowerEndpoint.Pick, {
    sessionId,
    pick: p,
  })

/** The right side of the stored round (the test can read the server's session). */
function rightSide(userId = 't2_alice'): 'a' | 'b' {
  const s = parseHlSession(mem.get(HLK.session(userId)))
  assert.ok(s)
  return higherSide(s.a.share, s.b.share)
}

// ------------------------------------------------------------------ pure helpers

test('seededRandom is deterministic and in [0, 1)', () => {
  const a = seededRandom(42)
  const b = seededRandom(42)
  for (let i = 0; i < 50; i++) {
    const x = a()
    assert.equal(x, b())
    assert.ok(x >= 0 && x < 1)
  }
  assert.notEqual(seededRandom(1)(), seededRandom(2)())
  assert.equal(hashSeed('x'), hashSeed('x'))
  assert.notEqual(hashSeed('x'), hashSeed('y'))
})

test('shuffled keeps every item and does not mutate', () => {
  const src = [1, 2, 3, 4, 5, 6]
  const out = shuffled(src, seededRandom(7))
  assert.deepEqual(src, [1, 2, 3, 4, 5, 6])
  assert.deepEqual([...out].sort(), src)
})

test('higherSide and summary', () => {
  assert.equal(higherSide(10, 5), 'a')
  assert.equal(higherSide(5, 10), 'b')
  assert.equal(higherLowerSummary(0), 'No correct picks this time.')
  assert.equal(higherLowerSummary(1), '1 correct pick in a row.')
  assert.equal(higherLowerSummary(4), '4 correct picks in a row.')
})

test('pickPair picks different shares, prefers two boards, avoids recent', () => {
  const boards = [mkBoard(1), mkBoard(2)]
  for (let seed = 0; seed < 30; seed++) {
    const p = pickPair(boards, [], seededRandom(seed))
    assert.ok(p)
    assert.notEqual(p.a.share, p.b.share)
    assert.notEqual(p.a.day, p.b.day)
  }
  // Every answer of board 1 except one is recent: the fresh one must be used.
  const recent = mkBoard(1)
    .tiles.slice(1)
    .map(t => `1:${t.key}`)
  const only = pickPair([mkBoard(1)], recent, seededRandom(3))
  assert.ok(only)
  assert.ok([only.a.key, only.b.key].includes(answerKey('Hammer')))
  // All shares equal: no pair possible.
  assert.equal(pickPair([mkBoard(1, ['A', 'B'], [5, 5])], []), null)
  assert.equal(pickPair([], []), null)
})

test('parseHlSession / parseHlStats reject junk', () => {
  assert.equal(parseHlSession(null), null)
  assert.equal(parseHlSession('{bad'), null)
  assert.equal(parseHlSession(JSON.stringify({id: 'x', streak: 0})), null)
  assert.deepEqual(parseHlStats('nope'), {best: 0, played: 0})
  assert.deepEqual(parseHlStats(JSON.stringify({best: 3, played: -1})), {
    best: 3,
    played: 0,
  })
})

test('loadPastBoards only returns boards old enough, with enough tiles', async () => {
  seedPast()
  mem.set(K.board(3), JSON.stringify(mkBoard(3, ['Solo'])))
  const boards = await loadPastBoards(10, 20, 2)
  const days = boards.map(b => b.day).sort((a, b) => a - b)
  assert.deepEqual(days, [0, 1, 2, 4, 5, 6, 7])
  const excl = await loadPastBoards(10, 20, 2, [0, 1])
  assert.ok(excl.every(b => b.day > 1))
  assert.deepEqual(await loadPastBoards(2, 5, 1), [])
})

// ------------------------------------------------------------------ routes

test('me: logged out and not available', async () => {
  as(undefined)
  const r = ok(await me()) as HigherLowerMeRsp
  assert.equal(r.signedIn, false)
  as('t2_alice')
  mem.set(K.currentDay, '2')
  const r2 = ok(await me()) as HigherLowerMeRsp
  assert.equal(r2.available, false)
})

test('start needs login and past boards', async () => {
  as(undefined)
  err(await start(), 401, 'login_required')
  as('t2_alice')
  mem.set(K.currentDay, '2')
  err(await start(), 404, 'no_board')
})

test('a run: shares hidden until picked, streak grows, wrong pick ends it', async () => {
  seedPast()
  const s = ok(await start()) as HigherLowerStartRsp
  assert.equal(s.streak, 0)
  const json = JSON.stringify(s)
  assert.ok(!json.includes('share'), 'no shares before the pick')
  const tooNew = tooNewWords()
  for (const c of [s.round.a, s.round.b]) {
    assert.ok(c.day <= 7)
    assert.ok(!tooNew.has(c.label.toLowerCase()))
  }
  let streak = 0
  for (let i = 0; i < 3; i++) {
    const r = ok(await pick(s.sessionId, rightSide())) as HigherLowerPickRsp
    streak++
    assert.equal(r.correct, true)
    assert.equal(r.streak, streak)
    assert.equal(r.done, false)
    assert.ok(r.next)
    assert.ok(!JSON.stringify(r.next).includes('share'))
    assert.notEqual(r.shares.a, r.shares.b)
  }
  const wrong = rightSide() === 'a' ? 'b' : 'a'
  const end = ok(await pick(s.sessionId, wrong)) as HigherLowerPickRsp
  assert.equal(end.correct, false)
  assert.equal(end.done, true)
  assert.equal(end.streak, 3)
  assert.equal(end.best, 3)
  assert.equal(end.newBest, true)
  assert.equal(end.next, null)
  // The run is over: no more picks.
  err(await pick(s.sessionId, 'a'), 404, 'not_found')
  const stats = parseHlStats(mem.get(HLK.stats('t2_alice')))
  assert.deepEqual(stats, {best: 3, played: 1})
  assert.equal(mem.ttls.get(HLK.stats('t2_alice')), userDataTtlSeconds)
  const m = ok(await me()) as HigherLowerMeRsp
  assert.equal(m.best, 3)
  assert.equal(m.played, 1)
  // A shorter run keeps the best.
  const s2 = ok(await start()) as HigherLowerStartRsp
  assert.equal(s2.best, 3)
  const w2 = rightSide() === 'a' ? 'b' : 'a'
  const e2 = ok(await pick(s2.sessionId, w2)) as HigherLowerPickRsp
  assert.equal(e2.newBest, false)
  assert.equal(e2.best, 3)
  assert.equal(parseHlStats(mem.get(HLK.stats('t2_alice'))).played, 2)
})

test('pick validates input and session ownership', async () => {
  seedPast()
  const s = ok(await start()) as HigherLowerStartRsp
  err(await pick(s.sessionId, 'c'), 400, 'empty')
  err(await pick('nope', 'a'), 400, 'not_found')
  err(await pick('f'.repeat(32), 'a'), 404, 'not_found')
  as('t2_bob')
  err(await pick(s.sessionId, 'a'), 404, 'not_found')
})

test('practice never touches the daily leaderboard or streak', async () => {
  seedPast()
  const s = ok(await start()) as HigherLowerStartRsp
  await pick(s.sessionId, rightSide() === 'a' ? 'b' : 'a')
  for (const k of mem.data.keys()) {
    assert.ok(!k.includes(':lb'), k)
    assert.ok(!k.startsWith('agora:streak:'), k)
    assert.ok(!k.startsWith('agora:post:'), k)
  }
})

test('start is rate limited', async () => {
  seedPast()
  clearRates('agora:f:higher-lower:rl:')
  let last = 200
  for (let i = 0; i < 14; i++) last = (await start()).status
  assert.equal(last, 429)
})

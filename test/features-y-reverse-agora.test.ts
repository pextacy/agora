// Feature tests: reverse-agora. Pure helpers are unit-tested; routes run end to end through the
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
import '../src/server/features/reverse-agora.ts'
import {answerKey} from '../src/cluster/index.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {
  buildSet,
  getSet,
  parsePicks,
  parseRaStats,
  parseSet,
  publicRound,
  RAK,
  resultsOf,
} from '../src/server/features/reverse-agora.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  REVERSE_AGORA_OPTIONS,
  REVERSE_AGORA_ROUNDS,
  ReverseAgoraEndpoint,
  type ReverseAgoraPickRsp,
  type ReverseAgoraTodayRsp,
  reverseAgoraShare,
} from '../src/shared/features/reverse-agora.ts'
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

const today = () =>
  get<ReverseAgoraTodayRsp | ErrorRsp>(ReverseAgoraEndpoint.Today)
const pick = (round: unknown, choice: unknown) =>
  post<ReverseAgoraPickRsp | ErrorRsp>(ReverseAgoraEndpoint.Pick, {
    round,
    choice,
  })

function storedSet(day = 10) {
  const s = parseSet(mem.get(RAK.set(day)))
  assert.ok(s, 'set cached')
  return s
}

// ------------------------------------------------------------------ pure helpers

test('buildSet: five distinct boards, four distinct options, right answer inside', () => {
  const boards = Array.from({length: 8}, (_, d) => mkBoard(d))
  const set = buildSet(10, boards, 123)
  assert.equal(set.rounds.length, REVERSE_AGORA_ROUNDS)
  const days = new Set(set.rounds.map(r => r.boardDay))
  assert.equal(days.size, REVERSE_AGORA_ROUNDS)
  for (const r of set.rounds) {
    assert.equal(r.options.length, REVERSE_AGORA_OPTIONS)
    assert.equal(new Set(r.options).size, REVERSE_AGORA_OPTIONS)
    assert.equal(r.options[r.answer], `Prompt number ${r.boardDay}`)
    assert.equal(r.tiles.length, 6)
  }
  // Same seed, same set; a different seed changes it.
  assert.deepEqual(buildSet(10, [...boards].reverse(), 123), set)
  assert.notDeepEqual(buildSet(11, boards, 456).rounds, set.rounds)
})

test('buildSet: few boards, duplicate prompts, too few tiles', () => {
  assert.deepEqual(buildSet(1, [mkBoard(0)], 1).rounds, [])
  const twin = {...mkBoard(1), prompt: 'Prompt number 0'}
  assert.deepEqual(buildSet(1, [mkBoard(0), twin], 1).rounds, [])
  const two = buildSet(1, [mkBoard(0), mkBoard(1)], 1)
  assert.equal(two.rounds.length, 2)
  for (const r of two.rounds) assert.equal(r.options.length, 2)
  const thin = mkBoard(2, ['A', 'B'])
  const set = buildSet(1, [mkBoard(0), mkBoard(1), thin], 1)
  assert.ok(set.rounds.every(r => r.boardDay !== 2))
})

test('publicRound hides the answer; parse helpers reject junk', () => {
  const set = buildSet(10, [mkBoard(0), mkBoard(1), mkBoard(2)], 9)
  const r = set.rounds[0]
  assert.ok(r)
  const pub = publicRound(r)
  assert.ok(!('answer' in pub))
  assert.ok(!('boardDay' in pub))
  assert.deepEqual(parseSet(JSON.stringify(set)), set)
  assert.equal(parseSet('{"day":1,"rounds":[{"answer":9}]}'), null)
  assert.deepEqual(parsePicks(JSON.stringify({picks: [0, 99, 1]}), set), [0])
  assert.deepEqual(parsePicks('x', set), [])
  assert.deepEqual(parseRaStats(null), {days: 0, bestScore: 0, perfect: 0})
  const res = resultsOf(set, [r.answer])
  assert.deepEqual(res, [{choice: r.answer, correct: true, answer: r.answer}])
})

test('reverseAgoraShare', () => {
  assert.equal(
    reverseAgoraShare(
      [
        {choice: 0, correct: true, answer: 0},
        {choice: 1, correct: false, answer: 2},
      ],
      5,
    ),
    'Reverse Agora 1/5 🟩⬛',
  )
})

// ------------------------------------------------------------------ routes

test('today: not available without past boards', async () => {
  mem.set(K.currentDay, '2')
  const r = ok(await today()) as ReverseAgoraTodayRsp
  assert.equal(r.available, false)
  assert.deepEqual(r.rounds, [])
})

test('today: no answers sent, same set for everyone, only old boards', async () => {
  seedPast()
  const r = ok(await today()) as ReverseAgoraTodayRsp
  assert.equal(r.available, true)
  assert.equal(r.rounds.length, REVERSE_AGORA_ROUNDS)
  const json = JSON.stringify(r.rounds)
  assert.ok(!json.includes('answer'))
  assert.ok(!json.includes('boardDay'))
  const set = storedSet()
  assert.ok(set.rounds.every(x => x.boardDay <= 7))
  const tooNew = tooNewWords()
  for (const round of r.rounds) {
    for (const t of round.tiles) assert.ok(!tooNew.has(t.label.toLowerCase()))
  }
  as('t2_bob')
  const bob = ok(await today()) as ReverseAgoraTodayRsp
  assert.deepEqual(bob.rounds, r.rounds)
  as(undefined)
  const anon = ok(await today()) as ReverseAgoraTodayRsp
  assert.equal(anon.signedIn, false)
  assert.deepEqual(anon.rounds, r.rounds)
  assert.equal(anon.stats, null)
})

test('a full day: picks in order, score, stats, no replays', async () => {
  seedPast()
  ok(await today())
  const set = storedSet()
  err(await pick(1, 0), 400, 'not_found')
  let expected = 0
  for (const [i, round] of set.rounds.entries()) {
    // Right on even rounds, wrong on odd ones.
    const choice =
      i % 2 === 0 ? round.answer : (round.answer + 1) % round.options.length
    if (i % 2 === 0) expected++
    const r = ok(await pick(i, choice)) as ReverseAgoraPickRsp
    assert.equal(r.result.correct, i % 2 === 0)
    assert.equal(r.result.answer, round.answer)
    assert.equal(r.score, expected)
    assert.equal(r.done, i === set.rounds.length - 1)
    if (r.done) {
      assert.deepEqual(r.stats, {days: 1, bestScore: expected, perfect: 0})
    }
  }
  err(await pick(0, 0), 409, 'game_over')
  const t = ok(await today()) as ReverseAgoraTodayRsp
  assert.equal(t.done, true)
  assert.equal(t.score, expected)
  assert.equal(t.results.length, REVERSE_AGORA_ROUNDS)
  // Bob's progress is his own.
  as('t2_bob')
  const b = ok(await today()) as ReverseAgoraTodayRsp
  assert.equal(b.results.length, 0)
})

test('pick validates input and login', async () => {
  seedPast()
  as(undefined)
  err(await pick(0, 0), 401, 'login_required')
  as('t2_alice')
  err(await pick('0', 0), 400, 'empty')
  err(await pick(0, -1), 400, 'empty')
  err(await pick(0, 9), 400, 'empty')
  err(await pick(99, 0), 404, 'not_found')
})

test('the cached set survives board changes during the day', async () => {
  seedPast()
  const first = ok(await today()) as ReverseAgoraTodayRsp
  for (let d = 0; d < 8; d++) mem.del(K.board(d))
  const again = ok(await today()) as ReverseAgoraTodayRsp
  assert.deepEqual(again.rounds, first.rounds)
  assert.ok(mem.expiresAt.has(RAK.set(10)), 'the cached set expires')
  // The next day builds a new set.
  seedPast(11)
  const next = ok(await today()) as ReverseAgoraTodayRsp
  assert.equal(next.day, 11)
})

test('a tile moderators remove later disappears from the cached set', async () => {
  seedPast()
  const first = ok(await today()) as ReverseAgoraTodayRsp
  const set = await getSet(10)
  const round = set.rounds[0]
  assert.ok(round)
  const board = mkBoard(round.boardDay)
  const gone = board.tiles.find(t => t.label === round.tiles[0]?.label)
  assert.ok(gone)
  mem.set(
    K.board(round.boardDay),
    JSON.stringify({...board, removed: [gone.key]}),
  )
  const again = ok(await today()) as ReverseAgoraTodayRsp
  assert.equal(
    again.rounds[0]?.tiles.length,
    (first.rounds[0]?.tiles.length ?? 0) - 1,
  )
  assert.ok(!again.rounds[0]?.tiles.some(t => t.label === gone.label))
})

test('reverse-agora never touches the daily leaderboard or streak', async () => {
  seedPast()
  ok(await today())
  await pick(0, 0)
  for (const k of mem.data.keys()) {
    assert.ok(!k.includes(':lb'), k)
    assert.ok(!k.startsWith('agora:streak:'), k)
  }
})

test('reverse-agora picks are rate limited', async () => {
  seedPast()
  clearRates('agora:f:reverse-agora:rl:')
  ok(await today())
  let last = 200
  // Out-of-order picks still count toward the limit.
  for (let i = 0; i < 31; i++) last = (await pick(4, 0)).status
  assert.equal(last, 429)
})

// Feature tests: blitz. Pure helpers are unit-tested; routes run end to end through the real
// router with the in-memory mocks. The feature module is imported for its side-effect
// registration (it also loads popular-misses, whose stored misses feed the decoys).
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
import '../src/server/features/blitz.ts'
import {answerKey, matchGuess} from '../src/cluster/index.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {
  applyCall,
  BZK,
  type BzSession,
  buildDeck,
  parseBzSession,
  parseBzStats,
} from '../src/server/features/blitz.ts'
import {seededRandom} from '../src/server/features/higher-lower.ts'
import {PMK} from '../src/server/features/popular-misses.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  BLITZ_DURATION_MS,
  BLITZ_GRACE_MS,
  type BlitzAnswerRsp,
  BlitzEndpoint,
  type BlitzMeRsp,
  type BlitzResult,
  type BlitzStartRsp,
  formatBlitzClock,
} from '../src/shared/features/blitz.ts'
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

const me = () => get<BlitzMeRsp | ErrorRsp>(BlitzEndpoint.Me)
const start = () => post<BlitzStartRsp | ErrorRsp>(BlitzEndpoint.Start, {})
const answer = (sessionId: unknown, index: unknown, onBoard: unknown) =>
  post<BlitzAnswerRsp | ErrorRsp>(BlitzEndpoint.Answer, {
    sessionId,
    index,
    onBoard,
  })
const end = (sessionId: unknown) =>
  post<BlitzResult | ErrorRsp>(BlitzEndpoint.End, {sessionId})

function session(userId = 't2_alice'): BzSession {
  const s = parseBzSession(mem.get(BZK.session(userId)))
  assert.ok(s)
  return s
}

/** Popular wrong guesses for every past board (two players each, so they are shown). */
function seedMisses(): void {
  for (let d = 0; d < 10; d++) {
    mem.zAdd(
      PMK.misses(d),
      {member: 'volcano', score: 5},
      {member: 'zeppelin', score: 3},
      {member: 'apple', score: 4},
      {member: 'rare one', score: 1},
    )
  }
}

// ------------------------------------------------------------------ pure helpers

test('buildDeck: real answers plus misses the matcher rejects, all lower-case', () => {
  const b = mkBoard(0)
  const deck = buildDeck(
    b,
    [
      'Apples',
      'Volcano',
      'volcano',
      'Hammer',
      'Drill',
      'Saw',
      'Owl',
      'Tea',
      'X',
    ],
    seededRandom(1),
  )
  const real = deck.filter(d => d.real)
  const fake = deck.filter(d => !d.real)
  assert.equal(real.length, 6)
  assert.equal(fake.length, 6)
  for (const d of deck) assert.equal(d.text, d.text.toLowerCase())
  for (const d of fake) assert.equal(matchGuess(d.text, b.tiles), -1, d.text)
  // 'Apples' matches Apple (plural); 'volcano' is only kept once.
  assert.ok(!fake.some(d => d.text === 'apples'))
  assert.equal(fake.filter(d => d.text === 'volcano').length, 1)
})

test('applyCall scores only the current card', () => {
  const s: BzSession = {
    id: 'a'.repeat(32),
    day: 0,
    startedAt: 0,
    endsAt: BLITZ_DURATION_MS,
    deck: [
      {text: 'apple', real: true},
      {text: 'volcano', real: false},
    ],
    index: 0,
    score: 0,
    wrong: 0,
    result: null,
  }
  assert.equal(applyCall(s, 1, true), null)
  const a = applyCall(s, 0, true)
  assert.ok(a)
  assert.equal(a.right, true)
  assert.equal(a.truth, true)
  const b = applyCall(a.s, 1, true)
  assert.ok(b)
  assert.equal(b.right, false)
  assert.equal(b.s.score, 1)
  assert.equal(b.s.wrong, 1)
  assert.equal(applyCall(b.s, 2, true), null)
})

test('formatBlitzClock and parse helpers', () => {
  assert.equal(formatBlitzClock(60_000), '1:00')
  assert.equal(formatBlitzClock(9_100), '0:10')
  assert.equal(formatBlitzClock(-5), '0:00')
  assert.equal(parseBzSession('nope'), null)
  assert.deepEqual(parseBzStats(null), {best: 0, played: 0})
})

// ------------------------------------------------------------------ routes

test('start: login, past boards, one card at a time with no truth', async () => {
  as(undefined)
  err(await start(), 401, 'login_required')
  as('t2_alice')
  mem.set(K.currentDay, '2')
  err(await start(), 404, 'no_board')
  seedPast()
  seedMisses()
  const s = ok(await start()) as BlitzStartRsp
  assert.equal(s.item.index, 0)
  assert.ok(!JSON.stringify(s).includes('real'))
  assert.ok(!('tiles' in s))
  const stored = session()
  assert.ok(stored.day <= 7)
  assert.equal(stored.deck[0]?.text, s.item.text)
  assert.equal(s.total, stored.deck.length)
  const board = mkBoard(stored.day)
  for (const d of stored.deck) {
    assert.equal(matchGuess(d.text, board.tiles) >= 0, d.real, d.text)
  }
  assert.ok(stored.deck.some(d => d.text === 'volcano'))
  // A miss guessed by only one player is not used.
  assert.ok(!stored.deck.some(d => d.text === 'rare one'))
})

test('a full round: calls are scored by the server, deck end finishes it', async () => {
  seedPast()
  seedMisses()
  const s = ok(await start()) as BlitzStartRsp
  const deck = session().deck
  let item = s.item
  let last: BlitzAnswerRsp | null = null
  for (let i = 0; i < deck.length; i++) {
    const truth = deck[i]?.real === true
    // Right on all but the first card.
    const call = i === 0 ? !truth : truth
    last = ok(await answer(s.sessionId, item.index, call)) as BlitzAnswerRsp
    assert.equal(last.result, i === 0 ? 'wrong' : 'right')
    assert.equal(last.wasOnBoard, truth)
    if (last.next) {
      assert.equal(last.next.index, i + 1)
      assert.ok(!('real' in last.next))
      item = last.next
    }
  }
  assert.ok(last?.done)
  assert.equal(last.done.reason, 'deck')
  assert.equal(last.done.score, deck.length - 1)
  assert.equal(last.done.wrong, 1)
  assert.equal(last.done.newBest, true)
  assert.equal(last.done.tiles.length, 6)
  assert.deepEqual(last.done.stats, {best: deck.length - 1, played: 1})
  const m = ok(await me()) as BlitzMeRsp
  assert.equal(m.stats.best, deck.length - 1)
  const e = ok(await end(s.sessionId)) as BlitzResult
  assert.equal(e.reason, 'deck')
})

test('the same card cannot be answered twice; late calls expire', async () => {
  seedPast()
  seedMisses()
  const s = ok(await start()) as BlitzStartRsp
  ok(await answer(s.sessionId, 0, true))
  err(await answer(s.sessionId, 0, true), 409, 'game_over')
  const st = session()
  mem.set(
    BZK.session('t2_alice'),
    JSON.stringify({
      ...st,
      startedAt: st.startedAt - BLITZ_DURATION_MS - BLITZ_GRACE_MS - 10,
      endsAt: st.endsAt - BLITZ_DURATION_MS - BLITZ_GRACE_MS - 10,
    }),
  )
  const r = ok(await answer(s.sessionId, 1, true)) as BlitzAnswerRsp
  assert.equal(r.result, 'expired')
  assert.equal(r.wasOnBoard, null)
  assert.ok(r.done)
  assert.equal(r.done.reason, 'time')
  assert.equal(r.done.answered, 1)
})

test('quitting records the round; validation', async () => {
  seedPast()
  seedMisses()
  const s = ok(await start()) as BlitzStartRsp
  err(await answer(s.sessionId, 0, 'yes'), 400, 'empty')
  err(await answer(s.sessionId, -1, true), 400, 'empty')
  err(await answer('x', 0, true), 400, 'not_found')
  ok(await answer(s.sessionId, 0, true))
  const e = ok(await end(s.sessionId)) as BlitzResult
  assert.equal(e.reason, 'quit')
  assert.equal(parseBzStats(mem.get(BZK.stats('t2_alice'))).played, 1)
  as('t2_bob')
  err(await end(s.sessionId), 404, 'not_found')
})

test('without popular misses, other past boards supply the decoys', async () => {
  seedPast()
  const s = ok(await start()) as BlitzStartRsp
  const st = session()
  const fakes = st.deck.filter(d => !d.real)
  assert.ok(fakes.length >= 2)
  const own = new Set(mkBoard(st.day).tiles.map(t => t.key))
  for (const f of fakes) assert.ok(!own.has(answerKey(f.text)))
  assert.ok(s.total >= 8)
})

test('blitz never touches the daily leaderboard or streak', async () => {
  seedPast()
  const s = ok(await start()) as BlitzStartRsp
  ok(await answer(s.sessionId, 0, true))
  ok(await end(s.sessionId))
  for (const k of mem.data.keys()) {
    assert.ok(!k.includes(':lb'), k)
    assert.ok(!k.startsWith('agora:streak:'), k)
    assert.ok(!k.startsWith('agora:post:'), k)
  }
})

test('blitz start is rate limited and never uses boards that are too new', async () => {
  seedPast()
  clearRates('agora:f:blitz:rl:')
  const tooNew = tooNewWords()
  let last = 200
  for (let i = 0; i < 13; i++) {
    const r = await start()
    last = r.status
    if (r.status !== 200) continue
    for (const d of session().deck.filter(x => x.real)) {
      assert.ok(!tooNew.has(d.text), d.text)
    }
  }
  assert.equal(last, 429)
})

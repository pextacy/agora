// Feature tests: survival. Pure helpers are unit-tested; routes run end to end through the real
// router with the in-memory mocks. The feature module is imported for its side-effect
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
import '../src/server/features/survival.ts'
import {answerKey} from '../src/cluster/index.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {
  advance,
  applySurvivalGuess,
  boardView,
  isBoardCleared,
  parseSvSession,
  parseSvStats,
  SVK,
  type SvSession,
} from '../src/server/features/survival.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  isBetterSurvival,
  SURVIVAL_STRIKES,
  SurvivalEndpoint,
  type SurvivalGuessRsp,
  type SurvivalMeRsp,
  type SurvivalResult,
  type SurvivalStartRsp,
} from '../src/shared/features/survival.ts'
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

const me = () => get<SurvivalMeRsp | ErrorRsp>(SurvivalEndpoint.Me)
const start = () =>
  post<SurvivalStartRsp | ErrorRsp>(SurvivalEndpoint.Start, {})
const guess = (sessionId: unknown, g: unknown) =>
  post<SurvivalGuessRsp | ErrorRsp>(SurvivalEndpoint.Guess, {
    sessionId,
    guess: g,
  })
const end = (sessionId: unknown) =>
  post<SurvivalResult | ErrorRsp>(SurvivalEndpoint.End, {sessionId})

function session(userId = 't2_alice'): SvSession {
  const s = parseSvSession(mem.get(SVK.session(userId)))
  assert.ok(s)
  return s
}

/** Labels of the board the stored run is on. */
function currentWords(): string[] {
  return WORDS[session().day % WORDS.length] ?? []
}

const mkSession = (over: Partial<SvSession> = {}): SvSession => ({
  id: 'a'.repeat(32),
  day: 1,
  found: [],
  missKeys: [],
  strikesLeft: SURVIVAL_STRIKES,
  cleared: 0,
  tilesFound: 0,
  guesses: 0,
  used: [1],
  result: null,
  ...over,
})

// ------------------------------------------------------------------ pure helpers

test('applySurvivalGuess: hits, misses cost a strike, repeats are free', () => {
  const b = mkBoard(1)
  let s = mkSession()
  let r = applySurvivalGuess(b, s, 'hammer')
  assert.equal(r.result, 'hit')
  s = r.s
  assert.equal(s.tilesFound, 1)
  r = applySurvivalGuess(b, s, 'Hammer')
  assert.equal(r.result, 'repeat')
  assert.equal(r.s, s)
  r = applySurvivalGuess(b, s, 'Volcano')
  assert.equal(r.result, 'miss')
  assert.equal(r.s.strikesLeft, SURVIVAL_STRIKES - 1)
  const again = applySurvivalGuess(b, r.s, 'volcano')
  assert.equal(again.result, 'repeat')
  assert.equal(applySurvivalGuess(b, s, '   ').result, 'invalid')
})

test('boardView hides unfound tiles unless revealed; clear + advance', () => {
  const b = mkBoard(1)
  const key = answerKey('Hammer')
  const v = boardView(b, [key], false)
  assert.equal(v.tiles[0]?.label, 'Hammer')
  assert.equal(v.tiles[1]?.label, null)
  assert.equal(v.tiles[1]?.share, null)
  assert.ok(boardView(b, [], true).tiles.every(t => t.label !== null))
  assert.equal(isBoardCleared(b, [key]), false)
  assert.equal(
    isBoardCleared(
      b,
      b.tiles.map(t => t.key),
    ),
    true,
  )
  const next = advance(mkSession({found: [key], missKeys: ['x']}), mkBoard(2))
  assert.equal(next.day, 2)
  assert.equal(next.cleared, 1)
  assert.deepEqual(next.found, [])
  assert.deepEqual(next.missKeys, [])
  assert.deepEqual(next.used, [1, 2])
})

test('isBetterSurvival and parse helpers', () => {
  assert.equal(
    isBetterSurvival({cleared: 2, tiles: 0}, {cleared: 1, tiles: 9}),
    true,
  )
  assert.equal(
    isBetterSurvival({cleared: 1, tiles: 5}, {cleared: 1, tiles: 5}),
    false,
  )
  assert.equal(
    isBetterSurvival({cleared: 1, tiles: 6}, {cleared: 1, tiles: 5}),
    true,
  )
  assert.equal(parseSvSession('junk'), null)
  assert.deepEqual(parseSvStats(null), {best: 0, bestTiles: 0, played: 0})
  const s = parseSvSession(JSON.stringify({...mkSession(), strikesLeft: 99}))
  assert.equal(s?.strikesLeft, SURVIVAL_STRIKES)
})

// ------------------------------------------------------------------ routes

test('start: login, past boards, hidden tiles only', async () => {
  as(undefined)
  err(await start(), 401, 'login_required')
  as('t2_alice')
  mem.set(K.currentDay, '2')
  err(await start(), 404, 'no_board')
  seedPast()
  const s = ok(await start()) as SurvivalStartRsp
  assert.equal(s.strikesLeft, SURVIVAL_STRIKES)
  assert.ok(s.board.day <= 7)
  assert.ok(s.board.tiles.every(t => t.label === null && t.share === null))
  const json = JSON.stringify(s)
  for (const w of WORDS.flat()) assert.ok(!json.includes(w), w)
})

test('clearing a board moves on; misses share one pool; strikes end the run', async () => {
  seedPast()
  const s = ok(await start()) as SurvivalStartRsp
  const firstDay = session().day
  // One miss on board one.
  let r = ok(await guess(s.sessionId, 'Volcano')) as SurvivalGuessRsp
  assert.equal(r.result, 'miss')
  assert.equal(r.strikesLeft, 2)
  // Clear board one.
  const words = currentWords()
  for (const [i, w] of words.entries()) {
    r = ok(await guess(s.sessionId, w)) as SurvivalGuessRsp
    assert.equal(r.result, 'hit')
    if (i < words.length - 1) {
      assert.equal(r.clearedBoard, null)
      // Only found tiles are labelled.
      assert.equal(r.board.tiles.filter(t => t.label !== null).length, i + 1)
    }
  }
  assert.ok(r.clearedBoard)
  assert.equal(r.clearedBoard.day, firstDay)
  assert.equal(r.cleared, 1)
  assert.notEqual(r.board.day, firstDay)
  assert.ok(r.board.day <= 7)
  assert.ok(r.board.tiles.every(t => t.label === null))
  // Strikes carry over: two more misses end the run.
  r = ok(await guess(s.sessionId, 'Zeppelin')) as SurvivalGuessRsp
  assert.equal(r.strikesLeft, 1)
  assert.equal(r.done, null)
  r = ok(await guess(s.sessionId, 'Xylophone')) as SurvivalGuessRsp
  assert.equal(r.strikesLeft, 0)
  assert.ok(r.done)
  assert.equal(r.done.reason, 'strikes')
  assert.equal(r.done.cleared, 1)
  assert.equal(r.done.tilesFound, 6)
  assert.equal(r.done.newBest, true)
  assert.ok(r.done.lastBoard.tiles.every(t => t.label !== null))
  assert.deepEqual(r.done.stats, {best: 1, bestTiles: 6, played: 1})
  err(await guess(s.sessionId, 'apple'), 404, 'not_found')
  // End is idempotent and returns the same result.
  const e = ok(await end(s.sessionId)) as SurvivalResult
  assert.equal(e.reason, 'strikes')
  const m = ok(await me()) as SurvivalMeRsp
  assert.deepEqual(m.stats, {best: 1, bestTiles: 6, played: 1})
})

test('clearing every past board ends the run with reason all', async () => {
  mem.set(K.currentDay, '5')
  for (let d = 0; d < 3; d++) mem.set(K.board(d), JSON.stringify(mkBoard(d)))
  // Day 3 and 4 too new; only days 0..2 are playable.
  const s = ok(await start()) as SurvivalStartRsp
  let r: SurvivalGuessRsp | null = null
  for (let i = 0; i < 2; i++) {
    for (const w of currentWords()) {
      r = ok(await guess(s.sessionId, w)) as SurvivalGuessRsp
    }
    assert.equal(r?.done, null)
  }
  for (const w of currentWords()) {
    r = ok(await guess(s.sessionId, w)) as SurvivalGuessRsp
  }
  assert.ok(r?.done)
  assert.equal(r.done.reason, 'all')
  assert.equal(r.done.cleared, 3)
})

test('quitting counts the run; a new start ends the old one', async () => {
  seedPast()
  const s = ok(await start()) as SurvivalStartRsp
  ok(await guess(s.sessionId, currentWords()[0]))
  const s2 = ok(await start()) as SurvivalStartRsp
  assert.notEqual(s2.sessionId, s.sessionId)
  assert.equal(parseSvStats(mem.get(SVK.stats('t2_alice'))).played, 1)
  const e = ok(await end(s2.sessionId)) as SurvivalResult
  assert.equal(e.reason, 'quit')
  // No guesses: nothing recorded.
  assert.equal(parseSvStats(mem.get(SVK.stats('t2_alice'))).played, 1)
})

test('guess validation', async () => {
  seedPast()
  const s = ok(await start()) as SurvivalStartRsp
  err(await guess(s.sessionId, ''), 400, 'empty')
  err(await guess(s.sessionId, 5), 400, 'empty')
  err(await guess(s.sessionId, 'x'.repeat(201)), 400, 'too_long')
  err(await guess('bad', 'apple'), 400, 'not_found')
  as('t2_bob')
  err(await guess(s.sessionId, 'apple'), 404, 'not_found')
})

test('survival never touches the daily leaderboard or streak', async () => {
  seedPast()
  const s = ok(await start()) as SurvivalStartRsp
  ok(await guess(s.sessionId, 'Volcano'))
  ok(await end(s.sessionId))
  for (const k of mem.data.keys()) {
    assert.ok(!k.includes(':lb'), k)
    assert.ok(!k.startsWith('agora:streak:'), k)
    assert.ok(!k.startsWith('agora:post:'), k)
  }
})

test('survival start is rate limited and never uses boards that are too new', async () => {
  seedPast()
  clearRates('agora:f:survival:rl:')
  let last = 200
  for (let i = 0; i < 13; i++) {
    const r = await start()
    last = r.status
    if (r.status === 200) {
      const words = currentWords().map(w => w.toLowerCase())
      assert.ok(words.every(w => !tooNewWords().has(w)))
    }
  }
  assert.equal(last, 429)
})

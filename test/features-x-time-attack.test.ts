// Feature tests: time-attack. Pure helpers are unit-tested; the routes are exercised end to end
// through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks. The
// feature module is imported for its side-effect registration (the registry index does not list
// it yet). Redis/reddit calls the shared mock lacks are patched locally and restored afterwards.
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
import '../src/server/features/time-attack.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  acceptsGuesses,
  applyAttackGuess,
  bestOf,
  buildResult,
  GUESSES_PER_MINUTE,
  isSessionId,
  MISS_KEYS_MAX,
  newSessionId,
  parseBests,
  parseDay,
  parseSession,
  randomDays,
  recordBest,
  SESSION_TTL_SECONDS,
  type StoredSession,
  scoreOf,
  TK,
  tileViews,
} from '../src/server/features/time-attack.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  formatClearTime,
  formatClock,
  isBetterRun,
  newestTimeAttackDay,
  TIME_ATTACK_BESTS_MAX,
  TIME_ATTACK_DURATION_MS,
  TIME_ATTACK_GRACE_MS,
  type TimeAttackBest,
  TimeAttackEndpoint,
  type TimeAttackGuessRsp,
  type TimeAttackMeRsp,
  type TimeAttackResult,
  type TimeAttackStartRsp,
} from '../src/shared/features/time-attack.ts'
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

/** Redis commands other registered features may call that the shared mock lacks. */
function patchMissingRedis(): void {
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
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

/** Board 0 (the seeded prologue) as stored by install. */
function board0(): StoredBoard {
  const raw = mem.get(K.board(0))
  assert.ok(raw, 'install stored board 0')
  return JSON.parse(raw) as StoredBoard
}

/** Makes days 0..3 playable past boards with currentDay 6 (newest eligible board = 3). */
function seedPast(): void {
  const b = board0()
  mem.set(K.currentDay, '6')
  for (const d of [1, 2, 3]) {
    mem.set(
      K.board(d),
      JSON.stringify({...b, day: d, prompt: `${b.prompt} (${d})`}),
    )
  }
  // Too new for time attack (still worth leaderboard credit / live).
  mem.set(K.board(4), JSON.stringify({...b, day: 4}))
  mem.set(K.board(5), JSON.stringify({...b, day: 5}))
}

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

const me = () => get<TimeAttackMeRsp | ErrorRsp>(TimeAttackEndpoint.Me)
const start = (body: unknown = {}) =>
  post<TimeAttackStartRsp | ErrorRsp>(TimeAttackEndpoint.Start, body)
const guess = (sessionId: string, g: unknown) =>
  post<TimeAttackGuessRsp | ErrorRsp>(TimeAttackEndpoint.Guess, {
    sessionId,
    guess: g,
  })
const finish = (sessionId: unknown) =>
  post<TimeAttackResult | ErrorRsp>(TimeAttackEndpoint.Finish, {sessionId})

const JUNK = [
  'Volcano',
  'Dinosaur',
  'Spaceship',
  'Xylophone',
  'Zeppelin',
  'Tuba',
]
const LABELS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Drops every rate-limit bucket (for tests that start many runs). */
function clearRates(): void {
  for (const k of [...mem.data.keys()]) {
    if (k.startsWith('agora:f:time-attack:rl:')) mem.del(k)
  }
}

function session(userId = 't2_alice'): StoredSession {
  const s = parseSession(mem.get(TK.session(userId)))
  assert.ok(s, 'session stored')
  return s
}

/** Moves the stored run's clock back by `ms`. */
function backdate(ms: number, userId = 't2_alice'): void {
  const s = session(userId)
  mem.set(
    TK.session(userId),
    JSON.stringify({...s, startedAt: s.startedAt - ms, endsAt: s.endsAt - ms}),
  )
}

// ------------------------------------------------------------------ pure helpers

const mkBoard = (): StoredBoard => ({
  day: 7,
  prompt: 'Pets',
  seeded: false,
  total: 100,
  tiles: [
    {key: 'dog', label: 'Dog', count: 50, share: 50, aliases: ['dog']},
    {key: 'cat', label: 'Cat', count: 30, share: 30, aliases: ['cat']},
    {key: 'fish', label: 'Fish', count: 10, share: 10, aliases: ['fish']},
  ],
  removed: [],
})

const mkSession = (over: Partial<StoredSession> = {}): StoredSession => ({
  id: 'a'.repeat(32),
  day: 7,
  startedAt: 1_000,
  endsAt: 1_000 + TIME_ATTACK_DURATION_MS,
  found: [],
  foundAt: [],
  misses: 0,
  missKeys: [],
  guesses: 0,
  result: null,
  ...over,
})

const mkBest = (over: Partial<TimeAttackBest> = {}): TimeAttackBest => ({
  day: 1,
  prompt: 'p',
  score: 10,
  found: 1,
  tiles: 8,
  maxScore: 90,
  clearMs: null,
  at: 1,
  ...over,
})

test('formatClock / formatClearTime / newestTimeAttackDay', () => {
  assert.equal(formatClock(60_000), '1:00')
  assert.equal(formatClock(42_100), '0:43', 'rounds up')
  assert.equal(formatClock(1), '0:01')
  assert.equal(formatClock(0), '0:00')
  assert.equal(formatClock(-5), '0:00')
  assert.equal(formatClock(Number.NaN), '0:00')
  assert.equal(formatClearTime(12_399), '12.3s')
  assert.equal(formatClearTime(null), 'No time')
  assert.equal(formatClearTime(-1), 'No time')
  assert.equal(newestTimeAttackDay(6), 3)
  assert.equal(newestTimeAttackDay(1), -2)
})

test('isBetterRun: score, then tiles, then a faster clear', () => {
  const a = {score: 10, found: 2, clearMs: null}
  assert.equal(isBetterRun(a, null), true)
  assert.equal(isBetterRun(a, {score: 9, found: 5, clearMs: 1}), true)
  assert.equal(isBetterRun(a, {score: 11, found: 1, clearMs: null}), false)
  assert.equal(isBetterRun(a, {score: 10, found: 1, clearMs: null}), true)
  assert.equal(isBetterRun(a, {...a}), false, 'a tie keeps the old best')
  const c = {score: 90, found: 8, clearMs: 30_000}
  assert.equal(isBetterRun(c, {...c, clearMs: null}), true)
  assert.equal(isBetterRun(c, {...c, clearMs: 20_000}), false)
  assert.equal(isBetterRun(c, {...c, clearMs: 40_000}), true)
})

test('parseDay / session ids', () => {
  assert.equal(parseDay(3), 3)
  assert.equal(parseDay('12'), 12)
  for (const bad of [-1, 1.5, 'x', '1e3', null, {}, Number.NaN]) {
    assert.equal(parseDay(bad), null, String(bad))
  }
  const id = newSessionId()
  assert.equal(isSessionId(id), true)
  assert.notEqual(newSessionId(), id)
  assert.equal(isSessionId('abc'), false)
  assert.equal(isSessionId(`${'A'.repeat(32)}`), false)
  assert.equal(isSessionId(42), false)
})

test('parseSession / parseBests survive garbage', () => {
  assert.equal(parseSession(undefined), null)
  assert.equal(parseSession('{{'), null)
  assert.equal(parseSession('{"id":"x","day":1}'), null)
  const s = parseSession(
    JSON.stringify({
      ...mkSession(),
      found: ['dog', 3, 'cat'],
      foundAt: [5],
      misses: -2,
      missKeys: ['a', 1],
      guesses: 'x',
    }),
  )
  assert.ok(s)
  assert.deepEqual(s.found, ['dog', 'cat'])
  assert.deepEqual(s.foundAt, [5, 0])
  assert.equal(s.misses, 0)
  assert.deepEqual(s.missKeys, ['a'])
  assert.equal(s.guesses, 0)

  assert.deepEqual(parseBests(null), {boards: {}, played: 0})
  assert.deepEqual(parseBests('nope'), {boards: {}, played: 0})
  const b = parseBests(
    JSON.stringify({
      played: 4,
      boards: {
        '1': mkBest(),
        '2': mkBest({day: 3}),
        '5': {day: 5, prompt: 1},
        '6': mkBest({day: 6, clearMs: -4}),
      },
    }),
  )
  assert.deepEqual(Object.keys(b.boards).sort(), ['1', '6'])
  assert.equal(b.boards['6']?.clearMs, null)
  assert.equal(b.played, 4)
})

test('applyAttackGuess: hits, unlimited misses, free repeats', () => {
  const board = mkBoard()
  let s = mkSession()
  let out = applyAttackGuess(board, s, '  dogs ', 6_000)
  assert.equal(out.result, 'hit')
  assert.equal(out.tileIndex, 0)
  s = out.s
  assert.deepEqual(s.found, ['dog'])
  assert.deepEqual(s.foundAt, [5_000])
  assert.equal(s.guesses, 1)

  out = applyAttackGuess(board, s, 'Dog', 7_000)
  assert.equal(out.result, 'repeat')
  assert.equal(out.s, s, 'repeats change nothing')

  for (const [i, w] of ['zebra', 'llama', 'parrot', 'snake'].entries()) {
    out = applyAttackGuess(board, s, w, 8_000)
    assert.equal(out.result, 'miss')
    s = out.s
    assert.equal(s.misses, i + 1, 'no strike limit')
  }
  out = applyAttackGuess(board, s, 'Zebras', 9_000)
  assert.equal(out.result, 'repeat', 'similar to an earlier miss')
  assert.equal(out.s, s)

  assert.equal(applyAttackGuess(board, s, '   ', 1).result, 'invalid')
  assert.equal(applyAttackGuess(board, s, 'x'.repeat(41), 1).result, 'invalid')

  const many = mkSession({
    missKeys: Array.from({length: MISS_KEYS_MAX}, (_, i) => `m${i}`),
  })
  const capped = applyAttackGuess(board, many, 'giraffe', 2_000).s
  assert.equal(capped.missKeys.length, MISS_KEYS_MAX)
  assert.equal(capped.missKeys.at(-1), 'giraffe')
})

test('scoring, views and results honour mod-removed tiles', () => {
  const board: StoredBoard = {
    ...mkBoard(),
    tiles: mkBoard().tiles.filter(t => t.key !== 'cat'),
    removed: ['cat'],
    removedShares: {cat: 30},
  }
  assert.equal(scoreOf(board, ['dog', 'cat']), 80)
  const views = tileViews(board, ['dog'], false)
  assert.deepEqual(views, [
    {rank: 1, label: 'Dog', share: 50, found: true},
    {rank: 2, label: null, share: null, found: false},
  ])
  assert.equal(tileViews(board, [], true)[1]?.label, 'Fish')

  const s = mkSession({found: ['dog', 'fish'], foundAt: [4_000, 9_500]})
  const r = buildResult(board, s, 'cleared', 99_999, null)
  assert.equal(r.elapsedMs, 9_500, 'clear time is the last find, not the call')
  assert.equal(r.score, 60)
  assert.equal(r.maxScore, 60)
  assert.equal(r.found, 2)
  assert.equal(r.total, 2)
  assert.ok(r.tiles.every(t => t.label !== null))
  assert.equal(buildResult(board, s, 'time', 0, null).elapsedMs, 60_000)
  assert.equal(buildResult(board, s, 'quit', 21_000, null).elapsedMs, 20_000)
  assert.equal(bestOf(r, 5).clearMs, 9_500)
  assert.equal(bestOf({...r, reason: 'time'}, 5).clearMs, null)

  assert.equal(acceptsGuesses(s, s.endsAt + TIME_ATTACK_GRACE_MS), true)
  assert.equal(acceptsGuesses(s, s.endsAt + TIME_ATTACK_GRACE_MS + 1), false)
})

test('recordBest keeps the better run, trims and counts plays', () => {
  let bests = parseBests(null)
  let out = recordBest(bests, mkBest({score: 20, at: 10}))
  assert.equal(out.newBest, true)
  bests = out.bests
  out = recordBest(bests, mkBest({score: 5, at: 20}))
  assert.equal(out.newBest, false)
  assert.equal(out.best.score, 20)
  assert.equal(out.best.at, 20, 'recency is refreshed')
  assert.equal(out.bests.played, 2)
  out = recordBest(out.bests, mkBest({score: 0, found: 0, day: 2, at: 21}))
  assert.equal(out.newBest, false, 'an empty run is never a best')
  bests = out.bests
  for (let d = 10; d < 10 + TIME_ATTACK_BESTS_MAX + 5; d++) {
    bests = recordBest(bests, mkBest({day: d, at: 100 + d})).bests
  }
  assert.equal(Object.keys(bests.boards).length, TIME_ATTACK_BESTS_MAX)
  assert.equal(bests.boards['1'], undefined, 'oldest dropped')
})

test('randomDays: distinct, in range, avoids exclude', () => {
  assert.deepEqual(randomDays(-1, null, 5), [])
  let seed = 0
  const seq = () => {
    seed = (seed * 9301 + 49297) % 233280
    return seed / 233280
  }
  const days = randomDays(20, 4, 10, seq)
  assert.equal(new Set(days).size, days.length)
  assert.ok(days.every(d => d >= 0 && d <= 20 && d !== 4))
  assert.deepEqual(
    randomDays(0, 0, 5, () => 0.5),
    [0],
    'only board left',
  )
  assert.deepEqual(
    randomDays(1, 1, 5, () => 0.99),
    [],
    'excluded only',
  )
  assert.deepEqual(
    randomDays(1, 1, 5, () => 0.1),
    [0],
  )
})

// ------------------------------------------------------------------ routes

test('logged out: me is public, play needs login', async () => {
  seedPast()
  as(undefined)
  const m = ok(await me())
  assert.deepEqual(m, {signedIn: false, available: true, bests: [], played: 0})
  err(await start(), 401, 'login_required')
  err(await guess('a'.repeat(32), 'Phone'), 401, 'login_required')
  err(await finish('a'.repeat(32)), 401, 'login_required')
})

test('no past boards yet: unavailable, start is 404', async () => {
  const m = ok(await me())
  assert.equal(m.available, false)
  err(await start(), 404, 'no_board')
})

test('start validates the requested day', async () => {
  seedPast()
  err(await start({day: 4}), 403, 'closed')
  err(await start({day: 5}), 403, 'closed')
  err(await start({day: 'x'}), 400, 'not_found')
  err(await start({day: -1}), 400, 'not_found')
  mem.del(K.board(2))
  err(await start({day: 2}), 404, 'no_board')
  const r = ok(await start({day: 3}))
  assert.equal(r.day, 3)
})

test('random start: past board only, hidden tiles, honours exclude', async () => {
  seedPast()
  const seen = new Set<number>()
  for (let i = 0; i < 12; i++) {
    clearRates()
    const r = ok(await start({exclude: 1}))
    seen.add(r.day)
    assert.ok(r.day >= 0 && r.day <= 3, `day ${r.day}`)
    assert.notEqual(r.day, 1)
    assert.equal(r.tiles.length, 8)
    assert.ok(r.tiles.every(t => t.label === null && t.share === null))
    assert.equal(r.durationMs, TIME_ATTACK_DURATION_MS)
    assert.equal(r.remainingMs, TIME_ATTACK_DURATION_MS)
    assert.equal(r.best, null)
    assert.equal(isSessionId(r.sessionId), true)
    assert.equal(r.seeded, true)
  }
  assert.ok(seen.size > 1, 'boards vary')
  const ttl = mem.ttls.get(TK.session('t2_alice'))
  assert.equal(ttl, SESSION_TTL_SECONDS)
  // Only the excluded board left: it is still played.
  for (const d of [0, 2, 3]) mem.del(K.board(d))
  assert.equal(ok(await start({exclude: 1})).day, 1)
})

test('guesses: hit reveals, misses unlimited, repeats free; core game untouched', async () => {
  seedPast()
  const r = ok(await start({day: 2}))
  const id = r.sessionId
  let g = ok(await guess(id, 'keys'))
  assert.equal(g.result, 'hit')
  assert.equal(g.tileIndex, 1)
  assert.deepEqual(g.tile, {
    rank: 2,
    label: 'Keys',
    share: g.tile?.share,
    found: true,
  })
  assert.ok((g.score ?? 0) > 0)
  assert.equal(g.found, 1)
  assert.equal(g.done, null)
  assert.ok(g.remainingMs > 50_000)

  for (const w of JUNK) {
    g = ok(await guess(id, w))
    assert.equal(g.result, 'miss', w)
  }
  assert.equal(g.misses, 6)
  assert.equal(g.done, null, 'misses never end the run')
  g = ok(await guess(id, 'Keys'))
  assert.equal(g.result, 'repeat')
  assert.equal(g.tile?.label, 'Keys')
  g = ok(await guess(id, '   '))
  assert.equal(g.result, 'invalid')
  assert.equal(session().guesses, 7)

  err(await guess(id, 42), 400, 'empty')
  err(await guess(id, 'x'.repeat(201)), 400, 'too_long')
  err(await guess('not-an-id', 'Phone'), 400, 'not_found')
  err(await guess('b'.repeat(32), 'Phone'), 404, 'not_found')

  // Practice only: no guess state, leaderboard or streak written.
  for (let d = 0; d <= 7; d++) {
    assert.equal(mem.get(K.guess(d, 't2_alice')), undefined)
    assert.equal(mem.zCard(K.leaderboard(d)), 0)
  }
  assert.deepEqual(mem.hGetAll(K.streak('t2_alice')), {})

  // Another player cannot use alice's run.
  as('t2_bob')
  err(await guess(id, 'Phone'), 404, 'not_found')
})

test('clearing the board ends the run and records a personal best', async () => {
  seedPast()
  const r = ok(await start({day: 3}))
  let g: TimeAttackGuessRsp | undefined
  for (const l of LABELS) {
    g = ok(await guess(r.sessionId, l))
    assert.equal(g.result, 'hit', l)
  }
  assert.ok(g?.done)
  const done = g.done
  assert.equal(done.reason, 'cleared')
  assert.equal(done.found, 8)
  assert.equal(done.total, 8)
  assert.equal(done.score, done.maxScore)
  assert.equal(done.newBest, true)
  assert.equal(done.previousBest, null)
  assert.ok(done.best?.clearMs !== null && (done.best?.clearMs ?? -1) >= 0)
  assert.equal(g.remainingMs, 0)

  // Later calls see the same, stored result.
  const again = ok(await guess(r.sessionId, 'Phone'))
  assert.equal(again.result, 'expired')
  assert.deepEqual(again.done, done)
  assert.deepEqual(ok(await finish(r.sessionId)), done)

  assert.equal(mem.ttls.get(TK.bests('t2_alice')), userDataTtlSeconds)
  const m = ok(await me())
  assert.equal(m.signedIn, true)
  assert.equal(m.played, 1)
  assert.equal(m.bests.length, 1)
  assert.equal(m.bests[0]?.day, 3)
  assert.equal(m.bests[0]?.found, 8)

  // Replaying the board shows the best; a worse run keeps it.
  const r2 = ok(await start({day: 3}))
  assert.equal(r2.best?.score, done.score)
  ok(await guess(r2.sessionId, 'Phone'))
  const res = ok(await finish(r2.sessionId))
  assert.equal(res.reason, 'quit')
  assert.equal(res.newBest, false)
  assert.equal(res.best?.score, done.score)
  assert.equal(res.previousBest?.score, done.score)
  assert.equal(ok(await me()).played, 2)
})

test('time up: late guesses end the run, grace-window guesses still count', async () => {
  seedPast()
  let r = ok(await start({day: 1}))
  ok(await guess(r.sessionId, 'Phone'))
  backdate(TIME_ATTACK_DURATION_MS + TIME_ATTACK_GRACE_MS + 500)
  let g = ok(await guess(r.sessionId, 'Keys'))
  assert.equal(g.result, 'expired')
  assert.ok(g.done)
  assert.equal(g.done.reason, 'time')
  assert.equal(g.done.found, 1, 'the late guess did not count')
  assert.equal(g.done.elapsedMs, TIME_ATTACK_DURATION_MS)
  assert.equal(g.done.newBest, true)
  assert.ok(
    g.done.tiles.every(t => t.label !== null),
    'board revealed',
  )

  r = ok(await start({day: 1}))
  backdate(TIME_ATTACK_DURATION_MS + 500)
  g = ok(await guess(r.sessionId, 'Phone'))
  assert.equal(g.result, 'hit', 'inside the grace window')
  assert.ok(g.done)
  assert.equal(g.done.reason, 'time')
  assert.equal(g.done.found, 1)
  assert.equal(g.done.newBest, false, 'a tie is not a new best')
})

test('finish: quit early, idempotent, unknown runs are 404', async () => {
  seedPast()
  err(await finish('x'), 400, 'not_found')
  err(await finish('c'.repeat(32)), 404, 'not_found')
  const r = ok(await start({day: 0}))
  const res = ok(await finish(r.sessionId))
  assert.equal(res.reason, 'quit')
  assert.equal(res.found, 0)
  assert.equal(res.newBest, false)
  assert.equal(
    ok(await me()).played,
    0,
    'a run without guesses records nothing',
  )
  assert.deepEqual(ok(await finish(r.sessionId)), res)
  const g = ok(await guess(r.sessionId, 'Phone'))
  assert.equal(g.result, 'expired')
})

test('starting a new run closes the old one and keeps its best', async () => {
  seedPast()
  const r1 = ok(await start({day: 2}))
  ok(await guess(r1.sessionId, 'Phone'))
  ok(await guess(r1.sessionId, 'Wallet'))
  const r2 = ok(await start({day: 3}))
  assert.notEqual(r2.sessionId, r1.sessionId)
  err(await guess(r1.sessionId, 'Keys'), 404, 'not_found')
  const m = ok(await me())
  assert.equal(m.bests.length, 1)
  assert.equal(m.bests[0]?.day, 2)
  assert.equal(m.bests[0]?.found, 2)
})

test('concurrent guesses are all recorded', async () => {
  seedPast()
  const r = ok(await start({day: 1}))
  const out = await Promise.all(
    ['Phone', 'Keys', 'Wallet', 'Lunch'].map(l => guess(r.sessionId, l)),
  )
  for (const o of out) assert.equal(ok(o).result, 'hit')
  assert.equal(session().found.length, 4)
})

test('a mod removing the last missing tile lets finish report a clear', async () => {
  seedPast()
  const r = ok(await start({day: 1}))
  for (const l of LABELS.slice(0, 7)) ok(await guess(r.sessionId, l))
  const b = JSON.parse(mem.get(K.board(1)) ?? '{}') as StoredBoard
  const last = b.tiles[7]
  assert.ok(last)
  mem.set(
    K.board(1),
    JSON.stringify({
      ...b,
      tiles: b.tiles.slice(0, 7),
      removed: [last.key],
      removedShares: {[last.key]: last.share},
    }),
  )
  const res = ok(await finish(r.sessionId))
  assert.equal(res.reason, 'cleared')
  assert.equal(res.total, 7)
})

test('rate limits guesses and starts', async () => {
  seedPast()
  const r = ok(await start({day: 1}))
  const minute = Math.floor(Date.now() / 60_000)
  mem.set(TK.rate('guess', 't2_alice', minute), String(GUESSES_PER_MINUTE))
  mem.set(TK.rate('guess', 't2_alice', minute + 1), String(GUESSES_PER_MINUTE))
  err(await guess(r.sessionId, 'Phone'), 429, 'rate_limited')
  assert.equal(session().guesses, 0)
  mem.set(TK.rate('start', 't2_alice', minute), '999')
  mem.set(TK.rate('start', 't2_alice', minute + 1), '999')
  err(await start(), 429, 'rate_limited')
})

test('a corrupt session is treated as gone', async () => {
  seedPast()
  const r = ok(await start({day: 1}))
  mem.set(TK.session('t2_alice'), '{oops')
  err(await guess(r.sessionId, 'Phone'), 404, 'not_found')
  err(await finish(r.sessionId), 404, 'not_found')
  ok(await start({day: 1}))
})

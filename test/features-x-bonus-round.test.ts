// Feature test: bonus-round. Pure pick/judge/record helpers, then the guess route and the state /
// finish hooks end to end through the real router with the in-memory Redis/Reddit mocks. The
// feature module is imported for its side-effect registration (the registry index does not list
// it yet). Reddit/realtime/settings/scheduler calls other features might make are stubbed locally.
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
import {seedBoard} from '../src/cluster/index.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {limits, userDataTtlSeconds} from '../src/server/config.ts'
import '../src/server/features/bonus-round.ts'
import {
  applyShot,
  BK,
  BONUS_WRITES_PER_MINUTE,
  candidateDays,
  hash32,
  judgeGuess,
  MAX_PROBES,
  MIN_POOL_FOR_SKIP,
  NONE_PICK_TTL_SECONDS,
  PICK_TTL_SECONDS,
  parseAttempt,
  parseRecord,
  RECENT_SKIP,
  recordView,
  type StoredRecord,
  usableBoard,
} from '../src/server/features/bonus-round.ts'
import {visibleTiles} from '../src/server/guess.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  BONUS_GUESS_MAX_LENGTH,
  type BonusGuessRsp,
  BonusRoundEndpoint,
  type BonusRoundExtras,
  emptyBonusRecord,
  isBonusRoundExtras,
} from '../src/shared/features/bonus-round.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'bonus-round'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

/** Unmapped post id: the server treats it as the current day's post. */
const TODAY_POST = 't3_today'
let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = TODAY_POST) {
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

// ------------------------------------------------------------------ fixtures

const TODAY = 5
/** Past boards (days 0..3): prompt + seed answers, most popular first. */
const PAST: [string, [string, number][]][] = [
  [
    'Name a pizza topping',
    [
      ['Pepperoni', 40],
      ['Mushrooms', 20],
      ['Olives', 10],
    ],
  ],
  [
    'Name a morning drink',
    [
      ['Coffee', 50],
      ['Tea', 30],
      ['Orange juice', 10],
    ],
  ],
  [
    'Name an instrument',
    [
      ['Guitar', 45],
      ['Piano', 35],
      ['Drums', 12],
    ],
  ],
  [
    'Name something you carry in the rain',
    [
      ['Umbrella', 60],
      ['Raincoat', 15],
      ['Boots', 9],
    ],
  ],
]

function makeBoard(
  day: number,
  prompt: string,
  seed: [string, number][],
): StoredBoard {
  const built = seedBoard(seed, limits.boardSize)
  return {
    day,
    prompt,
    seeded: true,
    total: built.total,
    tiles: built.tiles,
    removed: [],
  }
}

const todayBoard = () =>
  makeBoard(TODAY - 1, 'Name a fruit', [
    ['Apple', 40],
    ['Banana', 30],
    ['Cherry', 20],
  ])

function putBoard(b: StoredBoard): void {
  mem.set(K.board(b.day), JSON.stringify(b))
}

/** Moves the install to day TODAY with past boards 0..3 and today's board on day 4. */
function setupDays(): void {
  PAST.forEach(([prompt, seed], day) => {
    putBoard(makeBoard(day, prompt, seed))
  })
  putBoard(todayBoard())
  const meta = mem.hGetAll(K.dayMeta(1))
  mem.hSet(K.dayMeta(TODAY), {...meta, postId: ''})
  mem.set(K.currentDay, String(TODAY))
}

/** The past board the deterministic pick lands on for `postDay` (all fixtures usable). */
const expectedSource = (postDay = TODAY) => candidateDays(postDay)[0] ?? -1

beforeEach(async () => {
  mem.reset()
  fake.reset()
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  setupDays()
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
const bonus = (g: unknown) =>
  post<BonusGuessRsp | ErrorRsp>(BonusRoundEndpoint.Guess, {guess: g})
const xOf = (x: {extras?: {[k: string]: unknown}}) =>
  x.extras?.[ID] as BonusRoundExtras | undefined

/** Loses today's game with three clear misses; returns the finishing response. */
async function finishToday(): Promise<GuessRsp> {
  await guess('Volcano')
  await guess('Trombone')
  return guess('Glacier')
}

const pastTop = (day: number) => PAST[day]?.[1][0]?.[0] ?? ''
const pastSecond = (day: number) => PAST[day]?.[1][1]?.[0] ?? ''

// ================================================================== pure helpers

test('shared constants match the core limits', () => {
  assert.equal(BONUS_GUESS_MAX_LENGTH, limits.guessMaxLength)
  assert.ok(
    isBonusRoundExtras({
      available: true,
      unlocked: false,
      record: emptyBonusRecord(),
    }),
  )
  for (const v of [
    null,
    1,
    {},
    {available: true},
    {available: 1, unlocked: true, record: {}},
  ]) {
    assert.ok(!isBonusRoundExtras(v), JSON.stringify(v))
  }
})

test('hash32 is a stable FNV-1a hash', () => {
  assert.equal(hash32(''), 0x811c9dc5)
  assert.equal(hash32('a'), 0xe40c292c)
  assert.equal(hash32('agora-bonus:5'), hash32('agora-bonus:5'))
  assert.notEqual(hash32('agora-bonus:5'), hash32('agora-bonus:6'))
})

test('candidateDays: past boards only, deterministic, wraps, skips recent with a long history', () => {
  assert.deepEqual(candidateDays(0), [])
  assert.deepEqual(candidateDays(1), [])
  assert.deepEqual(candidateDays(Number.NaN), [])
  assert.deepEqual(candidateDays(2), [0], 'day 2: only the prologue board')
  const five = candidateDays(5)
  assert.equal(five.length, 4)
  assert.deepEqual([...five].sort(), [0, 1, 2, 3], "never today's board (4)")
  assert.deepEqual(candidateDays(5), five, 'deterministic')
  for (let i = 1; i < five.length; i++) {
    assert.equal(five[i], ((five[i - 1] ?? 0) + 1) % 4, 'consecutive, wrapping')
  }
  const big = candidateDays(40)
  assert.equal(big.length, MAX_PROBES)
  const newest = 40 - 2
  for (const d of big) {
    assert.ok(d >= 0 && d <= newest - RECENT_SKIP, `day ${d} is old enough`)
  }
  // At the threshold the skip kicks in.
  const pool = MIN_POOL_FOR_SKIP
  for (const d of candidateDays(pool + 1, 100)) {
    assert.ok(d < pool - RECENT_SKIP)
  }
  assert.equal(candidateDays(pool + 1, 100).length, pool - RECENT_SKIP)
  // The pick changes across days.
  const firsts = new Set(
    Array.from({length: 20}, (_, i) => candidateDays(30 + i)[0]),
  )
  assert.ok(firsts.size > 3, 'daily picks vary')
})

test('usableBoard rejects missing, empty, prompt-less and same-prompt boards', () => {
  const today = todayBoard()
  const past = makeBoard(0, 'Name a pizza topping', PAST[0]?.[1] ?? [])
  assert.ok(usableBoard(past, today))
  assert.ok(usableBoard(past, null))
  assert.ok(!usableBoard(null, today))
  assert.ok(!usableBoard({...past, prompt: '  '}, today))
  assert.ok(!usableBoard({...past, prompt: ' NAME A FRUIT '}, today))
  assert.ok(
    !usableBoard({...past, removed: past.tiles.map(t => t.key)}, today),
    'every tile removed by mods',
  )
})

test('judgeGuess uses the core matcher against visible tiles', () => {
  const b = makeBoard(1, 'Name a morning drink', PAST[1]?.[1] ?? [])
  assert.deepEqual(judgeGuess(b, 'Coffee'), {
    correct: true,
    rank: 1,
    answer: 'Coffee',
    share: 56,
  })
  assert.equal(judgeGuess(b, 'coffees').correct, true, 'plural')
  assert.equal(judgeGuess(b, 'Cofee').correct, true, 'typo')
  const tea = judgeGuess(b, 'tea')
  assert.equal(tea.correct, false)
  assert.equal(tea.rank, 2)
  assert.equal(tea.answer, 'Coffee')
  const none = judgeGuess(b, 'Lemonade')
  assert.equal(none.correct, false)
  assert.equal(none.rank, null)
  // A mod removed the #1 tile: the next visible tile is #1 now.
  const top = b.tiles[0]?.key ?? ''
  const removed = {...b, removed: [top]}
  assert.equal(visibleTiles(removed).length, 2)
  assert.equal(judgeGuess(removed, 'Tea').correct, true)
  assert.equal(judgeGuess(removed, 'Coffee').correct, false)
  assert.throws(() => judgeGuess({...b, tiles: []}, 'x'))
})

test('parseRecord / parseAttempt tolerate bad stored data', () => {
  const empty = {...emptyBonusRecord(), lastWinDay: 0, lastDay: 0}
  for (const v of [undefined, null, '', '{', 'null', '7', '"x"']) {
    assert.deepEqual(parseRecord(v), empty, String(v))
  }
  assert.deepEqual(
    parseRecord(
      '{"badges":-3,"plays":2.7,"streak":4,"best":1,"lastWinDay":"x"}',
    ),
    {badges: 0, plays: 2, streak: 4, best: 4, lastWinDay: 0, lastDay: 0},
  )
  for (const v of [
    undefined,
    '',
    '{',
    'null',
    '{"guess":1}',
    '{"guess":"a","correct":"yes","answer":"b"}',
  ]) {
    assert.equal(parseAttempt(v), null, String(v))
  }
  assert.deepEqual(
    parseAttempt(
      '{"guess":"a","correct":false,"answer":"B","rank":0,"share":12,"at":5,"sourceDay":2}',
    ),
    {
      guess: 'a',
      correct: false,
      answer: 'B',
      rank: null,
      share: 12,
      at: 5,
      sourceDay: 2,
    },
  )
})

test('applyShot counts badges, plays and consecutive-day streaks once per day', () => {
  let r: StoredRecord = parseRecord(null)
  r = applyShot(r, 5, true)
  assert.deepEqual(r, {
    badges: 1,
    plays: 1,
    streak: 1,
    best: 1,
    lastWinDay: 5,
    lastDay: 5,
  })
  assert.equal(applyShot(r, 5, true), r, 'same day is not counted twice')
  assert.equal(applyShot(r, 4, false), r, 'older day is ignored')
  r = applyShot(r, 6, true)
  assert.equal(r.streak, 2)
  assert.equal(r.badges, 2)
  r = applyShot(r, 8, true)
  assert.equal(r.streak, 1, 'a skipped day restarts the streak')
  assert.equal(r.best, 2)
  r = applyShot(r, 9, false)
  assert.deepEqual(r, {
    badges: 3,
    plays: 4,
    streak: 0,
    best: 2,
    lastWinDay: 8,
    lastDay: 9,
  })
})

test('recordView hides a stale streak', () => {
  const r = {badges: 3, plays: 4, streak: 2, best: 2, lastWinDay: 6, lastDay: 6}
  assert.equal(recordView(r, 6).streak, 2)
  assert.equal(recordView(r, 7).streak, 2, 'alive until tomorrow')
  assert.equal(recordView(r, 8).streak, 0)
  assert.equal(recordView(r, 8).best, 2)
  assert.equal(recordView(r, 8).badges, 3)
})

// ================================================================== routes + hooks

test('logged-out players get 401 and no extras', async () => {
  as(undefined)
  err(await bonus('Coffee'), 401, 'login_required')
  const s = await state()
  assert.equal(xOf(s), undefined)
})

test('locked until today is finished; the route refuses early shots', async () => {
  const s = await state()
  const x = xOf(s)
  assert.ok(x)
  assert.equal(x.available, true)
  assert.equal(x.unlocked, false)
  assert.equal(x.round, null, 'prompt stays hidden until unlocked')
  assert.equal(x.attempt, null)
  assert.deepEqual(x.record, emptyBonusRecord())
  err(await bonus('Coffee'), 409, 'closed')
  await guess('Volcano')
  err(await bonus('Coffee'), 409, 'closed')
  assert.equal(mem.get(BK.attempt(TODAY, 't2_alice')), undefined)
})

test('finishing unlocks the round in the finish extras and state', async () => {
  const fin = await finishToday()
  assert.equal(fin.state.status, 'lost')
  const fx = xOf(fin)
  assert.ok(fx, 'finish hook extras')
  assert.equal(fx.unlocked, true)
  const src = expectedSource()
  assert.equal(fx.round?.sourceDay, src)
  assert.equal(fx.round?.prompt, PAST[src]?.[0])
  assert.equal(fx.round?.postDay, TODAY)
  assert.equal(fx.round?.tiles, 3)
  assert.equal(fx.round?.seeded, true)
  const sx = xOf(await state())
  assert.deepEqual(sx?.round, fx.round)
  assert.equal(sx?.unlocked, true)
  // The round never leaks the answers.
  assert.ok(!JSON.stringify(sx).includes(pastTop(src)))
  // The pick is cached with a TTL.
  assert.equal(mem.get(BK.pick(TODAY)), String(src))
  assert.equal(mem.ttls.get(BK.pick(TODAY)), PICK_TTL_SECONDS)
})

test('a correct shot earns a badge, is final, and shows in state', async () => {
  await finishToday()
  const src = expectedSource()
  const r = ok(await bonus(`  ${pastTop(src).toLowerCase()}  `))
  assert.equal(r.badgeEarned, true)
  assert.equal(r.attempt.correct, true)
  assert.equal(r.attempt.rank, 1)
  assert.equal(r.attempt.answer, pastTop(src))
  assert.equal(r.attempt.guess.toLowerCase(), pastTop(src).toLowerCase())
  assert.equal(r.extras.record.badges, 1)
  assert.equal(r.extras.record.plays, 1)
  assert.equal(r.extras.record.streak, 1)
  assert.ok(r.extras.attempt)
  // Stored with a TTL (user data).
  assert.equal(mem.ttls.get(BK.attempt(TODAY, 't2_alice')), userDataTtlSeconds)
  assert.equal(mem.ttls.get(BK.record('t2_alice')), userDataTtlSeconds)
  // One shot only.
  err(await bonus(pastTop(src)), 409, 'game_over')
  err(await bonus('anything else'), 409, 'game_over')
  const x = xOf(await state())
  assert.equal(x?.attempt?.correct, true)
  assert.equal(x?.record.badges, 1)
  assert.equal(x?.record.plays, 1)
})

test('a wrong shot reveals the #1 and the rank the guess hit', async () => {
  await finishToday()
  const src = expectedSource()
  const r = ok(await bonus(pastSecond(src)))
  assert.equal(r.badgeEarned, false)
  assert.equal(r.attempt.correct, false)
  assert.equal(r.attempt.rank, 2)
  assert.equal(r.attempt.answer, pastTop(src))
  assert.equal(r.extras.record.badges, 0)
  assert.equal(r.extras.record.plays, 1)
  assert.equal(r.extras.record.streak, 0)
})

test('input validation and moderation never consume the shot', async () => {
  await finishToday()
  for (const v of [undefined, null, 42, {}, ['x']]) {
    err(await bonus(v), 400, 'empty')
  }
  err(await bonus('   '), 400, 'empty')
  err(await bonus('!!!'), 400, 'empty')
  err(await bonus('x'.repeat(BONUS_GUESS_MAX_LENGTH + 1)), 400, 'too_long')
  err(await bonus('mail me a@b.com'), 400, 'blocked')
  assert.equal(mem.get(BK.attempt(TODAY, 't2_alice')), undefined)
  ok(await bonus(pastTop(expectedSource())))
})

test('everyone gets the same round; the cached pick wins over later board changes', async () => {
  await finishToday()
  const first = xOf(await state())?.round
  as('t2_bob')
  await finishToday()
  const bobRound = xOf(await state())?.round
  assert.deepEqual(bobRound, first)
  // The cached pick is what counts, not a fresh probe.
  const src = expectedSource()
  const other = (src + 1) % PAST.length
  mem.set(BK.pick(TODAY), String(other))
  assert.equal(xOf(await state())?.round?.sourceDay, other)
  const r = ok(await bonus(pastTop(other)))
  assert.equal(r.attempt.correct, true)
})

test('unusable candidates are skipped (emptied, same prompt as today)', async () => {
  const order = candidateDays(TODAY)
  const [a, b, c] = order
  assert.ok(a !== undefined && b !== undefined && c !== undefined)
  const ba = makeBoard(a, PAST[a]?.[0] ?? '', PAST[a]?.[1] ?? [])
  putBoard({...ba, removed: ba.tiles.map(t => t.key)})
  putBoard(makeBoard(b, 'name a FRUIT', PAST[b]?.[1] ?? []))
  await finishToday()
  const x = xOf(await state())
  assert.equal(x?.round?.sourceDay, c)
  ok(await bonus(pastTop(c)))
})

test('a picked board that loses all its tiles ends the round', async () => {
  await finishToday()
  const src = expectedSource()
  const b = makeBoard(src, PAST[src]?.[0] ?? '', PAST[src]?.[1] ?? [])
  putBoard({...b, removed: b.tiles.map(t => t.key)})
  const x = xOf(await state())
  assert.equal(x?.available, false)
  assert.equal(x?.round, null)
  err(await bonus(pastTop(src)), 404, 'no_board')
})

test('no past board: round unavailable, cached briefly', async () => {
  mem.reset()
  as(undefined)
  ok(await post<object>(Endpoint.OnAppInstall, {}))
  as('t2_alice')
  // Day 1 of a fresh install: the prologue board is today's, so nothing is older.
  await finishToday()
  const x = xOf(await state())
  assert.equal(x?.available, false)
  assert.equal(x?.unlocked, true)
  assert.equal(x?.round, null)
  assert.equal(mem.get(BK.pick(1)), '-1')
  assert.equal(mem.ttls.get(BK.pick(1)), NONE_PICK_TTL_SECONDS)
  err(await bonus('anything'), 404, 'no_board')
})

test("an older day's post has no bonus round", async () => {
  as('t2_alice', 't3_post1')
  const s = await state()
  assert.equal(s.day, 1)
  assert.equal(xOf(s), undefined)
  err(await bonus('Coffee'), 409, 'closed')
})

test('a double submit claims exactly one shot', async () => {
  await finishToday()
  const src = expectedSource()
  const results = await Promise.all([
    bonus(pastTop(src)),
    bonus(pastSecond(src)),
    bonus(pastTop(src)),
  ])
  const wins = results.filter(r => r.status === 200)
  assert.equal(wins.length, 1, JSON.stringify(results))
  for (const r of results) if (r.status !== 200) err(r, 409, 'game_over')
  const x = xOf(await state())
  assert.equal(x?.record.plays, 1)
})

test('requests are rate limited per user', async () => {
  for (let i = 0; i < BONUS_WRITES_PER_MINUTE; i++) {
    err(await bonus('Coffee'), 409, 'closed')
  }
  err(await bonus('Coffee'), 429, 'rate_limited')
  as('t2_bob')
  err(await bonus('Coffee'), 409, 'closed')
})

test('badges and streak carry across days', async () => {
  await finishToday()
  ok(await bonus(pastTop(expectedSource())))
  // Next day: today's board becomes a past board, a new board for day 5.
  putBoard(
    makeBoard(TODAY, 'Name a colour', [
      ['Blue', 50],
      ['Red', 30],
      ['Green', 10],
    ]),
  )
  const meta = mem.hGetAll(K.dayMeta(TODAY))
  mem.hSet(K.dayMeta(TODAY + 1), meta)
  mem.set(K.currentDay, String(TODAY + 1))
  await finishToday()
  const x = xOf(await state())
  assert.ok(x?.round)
  assert.equal(x.record.streak, 1, 'yesterday’s win still counts')
  const src = x.round.sourceDay
  const top =
    src === TODAY - 1 ? 'Apple' : src < PAST.length ? pastTop(src) : ''
  assert.ok(top, `source ${src}`)
  const r = ok(await bonus(top))
  assert.equal(r.attempt.correct, true)
  assert.equal(r.extras.record.badges, 2)
  assert.equal(r.extras.record.streak, 2)
  assert.equal(r.extras.record.best, 2)
  // Redis record agrees.
  const stored = parseRecord(await redis.get(BK.record('t2_alice')))
  assert.equal(stored.lastWinDay, TODAY + 1)
})

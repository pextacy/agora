// Feature test: daily-wager. Pure helpers (points, parse, settle, ledger, extras), then the place
// and record routes plus the finish/guess/state hooks end to end through the real router with the
// in-memory mocks. Reddit/realtime/settings/scheduler calls other features might make are stubbed.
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
import '../src/server/features/daily-wager.ts'
import {
  applyToLedger,
  foundCount,
  fromView,
  parseLedger,
  parseWager,
  parseWagerInput,
  type StoredWager,
  settle,
  toExtras,
  untouched,
  visibleCount,
  WK,
} from '../src/server/features/daily-wager.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
  type TileView,
} from '../src/shared/api.ts'
import {
  DailyWagerEndpoint,
  type DailyWagerExtras,
  emptyTotals,
  laurelPoints,
  WAGER_MAX,
  WAGER_RECENT_MAX,
  type WagerPlaceRsp,
  type WagerRecordRsp,
  wagerMax,
} from '../src/shared/features/daily-wager.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'daily-wager'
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
const place = (wager: unknown) =>
  post<WagerPlaceRsp | ErrorRsp>(DailyWagerEndpoint.Place, {wager})
const recordRoute = () =>
  get<WagerRecordRsp | ErrorRsp>(DailyWagerEndpoint.Record)
const wagerOf = (x: {extras?: {[k: string]: unknown}}) =>
  x.extras?.[ID] as DailyWagerExtras | undefined
const stored = (userId = 't2_alice', day = 1) =>
  parseWager(mem.get(WK.record(day, userId)))
const ledger = (userId = 't2_alice') => parseLedger(mem.get(WK.ledger(userId)))

const HITS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']
const hit = (i: number) => HITS[i] ?? ''
const junk = (i: number) => JUNK[i] ?? ''

/** Strikes out; returns the finishing response. */
async function strikeOut(): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (let i = 0; i < JUNK.length; i++) {
    last = await guess(junk(i))
    if (last.state.status !== 'playing') break
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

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

const tiles = (found: number, total = 3): TileView[] =>
  Array.from({length: total}, (_, i) => ({
    rank: i + 1,
    label: null,
    share: null,
    found: i < found,
  }))

const placed = (wager: number): StoredWager => ({
  wager,
  status: 'placed',
  found: 0,
  earned: 0,
  at: 1,
  settledAt: null,
})

// ================================================================== pure helpers

test('laurelPoints: wager squared, 0 for anything out of range', () => {
  assert.equal(laurelPoints(1), 1)
  assert.equal(laurelPoints(5), 25)
  assert.equal(laurelPoints(8), 64)
  assert.equal(laurelPoints(0), 0)
  assert.equal(laurelPoints(9), 0)
  assert.equal(laurelPoints(2.5), 0)
  assert.equal(laurelPoints(Number.NaN), 0)
})

test('wagerMax: capped at WAGER_MAX and the board size', () => {
  assert.equal(wagerMax(8), WAGER_MAX)
  assert.equal(wagerMax(20), WAGER_MAX)
  assert.equal(wagerMax(3), 3)
  assert.equal(wagerMax(0), 0)
  assert.equal(wagerMax(Number.NaN), 0)
})

test('parseWagerInput: integers in range or null', () => {
  assert.equal(parseWagerInput(null, 8), null)
  assert.equal(parseWagerInput(1, 8), 1)
  assert.equal(parseWagerInput(8, 8), 8)
  for (const bad of [0, 9, 4.5, '3', undefined, true, {}, -1]) {
    assert.throws(
      () => parseWagerInput(bad, 8),
      (e: unknown) => e instanceof FeatureError && e.status === 400,
      String(bad),
    )
  }
  assert.throws(() => parseWagerInput(4, 3), FeatureError, 'over the board')
})

test('parseWager: tolerant, recomputes earned, rejects bad wagers', () => {
  assert.equal(parseWager(null), null)
  assert.equal(parseWager('nope{'), null)
  assert.equal(parseWager('null'), null)
  assert.equal(parseWager(JSON.stringify({wager: 0})), null)
  assert.equal(parseWager(JSON.stringify({wager: 12})), null)
  const p = parseWager(JSON.stringify({wager: 3, status: 'weird', found: 7}))
  assert.deepEqual(p, {...placed(3), at: 0})
  const w = parseWager(
    JSON.stringify({
      wager: 4,
      status: 'won',
      found: 5,
      earned: 9999,
      at: 5,
      settledAt: 6,
    }),
  )
  assert.equal(w?.earned, 16, 'earned never trusts the stored number')
  assert.equal(w?.found, 5)
  assert.equal(w?.settledAt, 6)
  const l = parseWager(
    JSON.stringify({wager: 4, status: 'lost', found: 2, earned: 16}),
  )
  assert.equal(l?.earned, 0)
})

test('parseLedger: tolerant, drops malformed entries, caps recent', () => {
  assert.deepEqual(parseLedger(undefined), {totals: emptyTotals(), recent: []})
  assert.deepEqual(parseLedger('{oops'), {totals: emptyTotals(), recent: []})
  const raw = JSON.stringify({
    totals: {points: 10, wagers: 2, won: 1, lost: 1, bestWin: 3, streak: -4},
    recent: [
      {day: 3, wager: 3, found: 4, won: true, points: 9},
      {day: 2, wager: 99, found: 1, won: false, points: 0},
      null,
      ...Array.from({length: 30}, (_, i) => ({
        day: 100 + i,
        wager: 1,
        found: 0,
        won: false,
        points: 0,
      })),
    ],
  })
  const l = parseLedger(raw)
  assert.equal(l.totals.points, 10)
  assert.equal(l.totals.streak, 0)
  assert.equal(l.recent.length, WAGER_RECENT_MAX)
  assert.equal(l.recent[0]?.day, 3)
})

test('untouched / fromView / foundCount / visibleCount', () => {
  assert.equal(untouched(null), true)
  const g = {found: [], misses: [], history: [], status: 'playing' as const}
  assert.equal(untouched(g), true)
  assert.equal(untouched({...g, history: ['miss']}), false)
  assert.equal(untouched({...g, found: ['a']}), false)
  assert.equal(untouched({...g, status: 'lost'}), false)
  const view = {
    tiles: tiles(2),
    misses: ['x'],
    history: ['hit' as const, 'miss' as const, 'hit' as const],
    status: 'playing' as const,
  }
  assert.equal(foundCount(view), 2)
  assert.equal(untouched(fromView(view)), false)
  assert.equal(
    untouched(
      fromView({tiles: tiles(0), misses: [], history: [], status: 'playing'}),
    ),
    true,
  )
  assert.equal(visibleCount(fixtureBoard()), 3)
})

test('settle: found >= wager wins wager², short costs nothing, only once', () => {
  assert.equal(settle(null, 5, 1), null)
  const won = settle(placed(3), 3, 9)
  assert.equal(won?.status, 'won')
  assert.equal(won?.earned, 9)
  assert.equal(won?.settledAt, 9)
  assert.equal(settle(placed(3), 8, 9)?.earned, 9)
  const lost = settle(placed(5), 4, 9)
  assert.equal(lost?.status, 'lost')
  assert.equal(lost?.earned, 0)
  assert.equal(lost?.found, 4)
  assert.equal(settle(won as StoredWager, 3, 10), null, 'already settled')
})

test('applyToLedger: totals, best win, streak, recent newest first', () => {
  let l = parseLedger(null)
  l = applyToLedger(l, settle(placed(3), 4, 1) as StoredWager, 1)
  l = applyToLedger(l, settle(placed(5), 6, 2) as StoredWager, 2)
  assert.deepEqual(l.totals, {
    points: 34,
    wagers: 2,
    won: 2,
    lost: 0,
    bestWin: 5,
    streak: 2,
  })
  l = applyToLedger(l, settle(placed(8), 2, 3) as StoredWager, 3)
  assert.equal(l.totals.points, 34)
  assert.equal(l.totals.lost, 1)
  assert.equal(l.totals.streak, 0)
  assert.equal(l.totals.bestWin, 5)
  assert.deepEqual(
    l.recent.map(e => e.day),
    [3, 2, 1],
  )
  assert.deepEqual(l.recent[0], {
    day: 3,
    wager: 8,
    found: 2,
    won: false,
    points: 0,
  })
})

test('toExtras: statuses and the change window', () => {
  const board = fixtureBoard()
  const fresh = {found: [], misses: [], history: [], status: 'playing' as const}
  const totals = emptyTotals()
  const base = {board, eligible: true, totals}
  const open = toExtras({
    ...base,
    rec: null,
    view: {status: 'playing', tiles: tiles(0)},
    g: fresh,
  })
  assert.equal(open.status, 'open')
  assert.equal(open.canChange, true)
  assert.equal(open.max, 3, 'capped by visible tiles')
  const anon = toExtras({
    ...base,
    totals: null,
    rec: null,
    view: null,
    g: null,
  })
  assert.equal(anon.loggedIn, false)
  assert.equal(anon.status, 'none')
  assert.equal(anon.canChange, false)
  const old = toExtras({
    ...base,
    eligible: false,
    rec: null,
    view: null,
    g: null,
  })
  assert.equal(old.status, 'none')
  const locked = toExtras({
    ...base,
    rec: placed(2),
    view: {status: 'playing', tiles: tiles(1)},
    g: {...fresh, found: ['a'], history: ['hit']},
  })
  assert.equal(locked.status, 'placed')
  assert.equal(locked.canChange, false)
  assert.equal(locked.found, 1)
  assert.equal(locked.potential, 4)
  const won = toExtras({
    ...base,
    rec: settle(placed(2), 3, 1),
    view: {status: 'lost', tiles: tiles(3)},
    g: null,
  })
  assert.equal(won.status, 'won')
  assert.equal(won.earned, 4)
  assert.equal(won.playing, false)
})

// ================================================================== routes + hooks

test('place: login required, body validated, no board', async () => {
  as(undefined)
  err(await place(3), 401, 'login_required')
  err(await recordRoute(), 401, 'login_required')
  as('t2_alice')
  err(await place('3'), 400, 'empty')
  err(await place(0), 400, 'empty')
  err(await place(WAGER_MAX + 1), 400, 'empty')
  err(await place(2.5), 400, 'empty')
  err(await post(DailyWagerEndpoint.Place, {}), 400, 'empty')
  mem.del(K.board(0))
  err(await place(3), 404, 'no_board')
})

test('state extras: logged out sees no window, logged in an open one', async () => {
  as(undefined)
  const anon = wagerOf(await state())
  assert.ok(anon)
  assert.equal(anon.loggedIn, false)
  assert.equal(anon.canChange, false)
  assert.equal(anon.totals, null)
  as('t2_alice')
  const me = wagerOf(await state())
  assert.equal(me?.status, 'open')
  assert.equal(me?.canChange, true)
  assert.equal(me?.max, WAGER_MAX)
  assert.deepEqual(me?.totals, emptyTotals())
})

test('place, change, withdraw before the first guess; TTL set', async () => {
  const a = ok(await place(3))
  assert.equal(a.extras.status, 'placed')
  assert.equal(a.extras.wager, 3)
  assert.equal(a.extras.potential, 9)
  assert.equal(a.extras.canChange, true)
  assert.equal(stored()?.wager, 3)
  assert.equal(mem.ttls.get(WK.record(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(ok(await place(3)).extras.wager, 3, 'idempotent')
  assert.equal(ok(await place(6)).extras.wager, 6)
  assert.equal(wagerOf(await state())?.wager, 6)
  const w = ok(await place(null))
  assert.equal(w.extras.status, 'open')
  assert.equal(w.extras.wager, null)
  assert.equal(stored(), null)
  assert.equal(wagerOf(await state())?.status, 'open')
  ok(await place(2))
  assert.equal(stored()?.wager, 2)
})

test('the wager locks with the first counted guess (hit or miss)', async () => {
  ok(await place(4))
  const r = await guess(junk(0))
  const x = wagerOf(r)
  assert.equal(x?.status, 'placed')
  assert.equal(x?.canChange, false)
  err(await place(1), 409, 'closed')
  err(await place(null), 409, 'closed')
  assert.equal(stored()?.wager, 4)
  const s = wagerOf(await state())
  assert.equal(s?.canChange, false)
  // No wager, first guess made: the window is gone.
  as('t2_bob')
  await guess(hit(0))
  err(await place(1), 409, 'closed')
  assert.equal(wagerOf(await state())?.status, 'none')
})

test('won wager: found >= wager pays wager² laurels, not leaderboard score', async () => {
  ok(await place(3))
  for (let i = 0; i < 3; i++) await guess(hit(i))
  const last = await strikeOut()
  const x = wagerOf(last)
  assert.equal(x?.status, 'won')
  assert.equal(x?.found, 3)
  assert.equal(x?.earned, 9)
  assert.equal(x?.totals?.points, 9)
  assert.equal(last.finalScore, last.state.score, 'score untouched')
  assert.equal(mem.zScore(K.leaderboard(1), 't2_alice'), last.state.score)
  assert.equal(stored()?.status, 'won')
  assert.equal(ledger().totals.points, 9)
  assert.equal(mem.ttls.get(WK.ledger('t2_alice')), userDataTtlSeconds)
  // State does not pay twice.
  const s = wagerOf(await state())
  assert.equal(s?.status, 'won')
  assert.equal(s?.totals?.points, 9)
  await state()
  assert.equal(ledger().totals.points, 9)
  assert.equal(ledger().totals.wagers, 1)
  err(await place(2), 409, 'game_over')
  const rec = ok(await recordRoute())
  assert.equal(rec.totals.points, 9)
  assert.deepEqual(rec.recent, [
    {day: 1, wager: 3, found: 3, won: true, points: 9},
  ])
})

test('lost wager: falling short costs nothing', async () => {
  // Seed a prior record to prove nothing is deducted.
  mem.set(
    WK.ledger('t2_alice'),
    JSON.stringify({
      totals: {points: 20, wagers: 1, won: 1, lost: 0, bestWin: 4, streak: 1},
      recent: [],
    }),
  )
  ok(await place(5))
  await guess(hit(0))
  const last = await strikeOut()
  const x = wagerOf(last)
  assert.equal(x?.status, 'lost')
  assert.equal(x?.found, 1)
  assert.equal(x?.earned, 0)
  assert.equal(ledger().totals.points, 20)
  assert.equal(ledger().totals.lost, 1)
  assert.equal(ledger().totals.streak, 0)
})

test('winning the whole board with the max wager pays 64', async () => {
  ok(await place(WAGER_MAX))
  let r: GuessRsp | undefined
  for (let i = 0; i < HITS.length; i++) r = await guess(hit(i))
  assert.equal(r?.state.status, 'won')
  assert.equal(wagerOf(r as GuessRsp)?.earned, 64)
  assert.equal(ledger().totals.points, 64)
})

test('no wager: finishing writes nothing', async () => {
  await strikeOut()
  assert.equal(mem.get(WK.ledger('t2_alice')), undefined)
  assert.equal(wagerOf(await state())?.status, 'none')
  const rec = ok(await recordRoute())
  assert.deepEqual(rec.totals, emptyTotals())
  assert.deepEqual(rec.recent, [])
})

test('a placed wager left unsettled (finish hook timed out) is settled by state', async () => {
  ok(await place(2))
  await guess(hit(0))
  await guess(hit(1))
  await strikeOut()
  // Simulate the finish hook never landing: wager still placed, ledger empty.
  mem.set(WK.record(1, 't2_alice'), JSON.stringify(placed(2)))
  mem.del(WK.ledger('t2_alice'))
  const s = wagerOf(await state())
  assert.equal(s?.status, 'won')
  assert.equal(s?.earned, 4)
  assert.equal(ledger().totals.points, 4)
  await state()
  assert.equal(ledger().totals.wagers, 1, 'settled exactly once')
})

test('older posts take no wagers', async () => {
  mem.set(K.currentDay, '2')
  err(await place(2), 409, 'closed')
  const s = wagerOf(await state())
  assert.equal(s?.eligible, false)
  assert.equal(s?.canChange, false)
  assert.equal(s?.status, 'none')
})

test('records are per player', async () => {
  ok(await place(3))
  as('t2_bob')
  assert.equal(wagerOf(await state())?.status, 'open')
  assert.equal(stored('t2_bob'), null)
  assert.equal(stored('t2_alice')?.wager, 3)
})

test('place is rate limited', async () => {
  let limited = false
  for (let i = 0; i < 30; i++) {
    const r = await place((i % 3) + 1)
    if (r.status === 429) {
      err(r, 429, 'rate_limited')
      limited = true
      break
    }
  }
  assert.ok(limited)
})

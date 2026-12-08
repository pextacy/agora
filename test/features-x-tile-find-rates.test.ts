// Feature test: tile-find-rates. Pure helpers (misses-to-find, counts parsing, view building),
// the idempotent counter and backfill, then the finish/state hooks and the Today route end to end
// through the real router with the in-memory Redis/Reddit mocks. Calls other features might make
// are stubbed locally.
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
import {getBoard, type StoredBoard} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import '../src/server/features/tile-find-rates.ts'
import {
  backfill,
  buildView,
  countFinish,
  foundFromView,
  missesBeforeFinds,
  parseCounts,
  readCounts,
  TFK,
} from '../src/server/features/tile-find-rates.ts'
import {toGuessView} from '../src/server/guess.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  findRateText,
  isRare,
  percentOf,
  RARE_FIND_PERCENT,
  summaryText,
  TileFindRatesEndpoint,
  type TileFindRatesRsp,
  type TileFindRatesView,
} from '../src/shared/features/tile-find-rates.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'tile-find-rates'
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
const ratesOf = (x: {extras?: {[k: string]: unknown}}) =>
  x.extras?.[ID] as TileFindRatesView | undefined

const HITS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

/** Plays the current user's game to the end: optional misses first, then hits, then junk. */
async function play(hits: string[], missesFirst = 0): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const j of JUNK.slice(0, missesFirst)) last = await guess(j)
  for (const h of hits) last = await guess(h)
  for (const j of JUNK.slice(missesFirst)) {
    if (last && last.state.status !== 'playing') break
    last = await guess(j)
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

function tileBoard(n = 4): StoredBoard {
  return {
    day: 0,
    prompt: 'p',
    seeded: true,
    total: 100,
    tiles: Array.from({length: n}, (_, i) => ({
      key: `k${i}`,
      label: `Label ${i}`,
      count: 10,
      share: 40 - i * 5,
      aliases: [`k${i}`],
    })),
    removed: [],
  }
}

// ================================================================== pure helpers

test('percentOf / isRare / wording', () => {
  assert.equal(percentOf(1, 3), 33)
  assert.equal(percentOf(2, 0), 0)
  assert.equal(percentOf(5, 4), 100)
  assert.equal(percentOf(Number.NaN, 4), 0)
  assert.equal(RARE_FIND_PERCENT, 25)
  assert.equal(isRare(1, 4), false, '25% is not under 25%')
  assert.equal(isRare(1, 5), true)
  assert.equal(isRare(0, 0), false)
  assert.equal(isRare(24, 100), true)
  assert.equal(isRare(25, 100), false)
  const t = {
    rank: 1,
    label: 'X',
    share: 10,
    finds: 3,
    percent: 30,
    mine: true,
    rare: false,
    avgMissesBefore: null,
  }
  assert.equal(findRateText(t, 10), 'found by 30% of players')
  assert.equal(findRateText({...t, finds: 0}, 10), 'found by nobody yet')
  assert.equal(findRateText(t, 1), 'found by you so far')
  assert.equal(findRateText({...t, mine: false}, 1), 'not found yet')
})

test('missesBeforeFinds aligns hits with found keys, rejects mismatches', () => {
  const m = missesBeforeFinds({
    found: ['a', 'b', 'c'],
    history: ['miss', 'hit', 'hit', 'miss', 'miss', 'hit'],
  })
  assert.deepEqual(
    [...m.entries()],
    [
      ['a', 1],
      ['b', 1],
      ['c', 3],
    ],
  )
  assert.equal(
    missesBeforeFinds({found: ['a', 'b'], history: ['hit']}).size,
    0,
    'auto-win / legacy mismatch dropped',
  )
  assert.equal(
    missesBeforeFinds({
      found: [0 as unknown as string],
      history: ['hit'],
    }).size,
    0,
    'legacy index entries dropped',
  )
  assert.equal(missesBeforeFinds(null).size, 0)
  assert.equal(missesBeforeFinds({found: 'x', history: []} as never).size, 0)
})

test('parseCounts drops malformed fields', () => {
  const c = parseCounts({
    _finishers: '7',
    'f:a': '3',
    'f:b': '-1',
    'f:c': 'x',
    'm:a': '4',
    'n:a': '2',
    'f:': '9',
    'zz:q': '1',
    'f:with:colon': '2',
  })
  assert.equal(c.finishers, 7)
  assert.deepEqual([...c.finds.entries()].sort(), [
    ['a', 3],
    ['with:colon', 2],
  ])
  assert.equal(c.missSum.get('a'), 4)
  assert.equal(c.missN.get('a'), 2)
  assert.equal(parseCounts(undefined).finishers, 0)
  assert.equal(parseCounts({_finishers: '1.5'}).finishers, 0)
})

test('buildView: percents, rare finds, averages, removed tiles, self', () => {
  const board = {...tileBoard(4), removed: ['k3']}
  const counts = parseCounts({
    _finishers: '10',
    'f:k0': '9',
    'f:k1': '2',
    'f:k2': '0',
    'f:k3': '1',
    'm:k1': '3',
    'n:k1': '2',
    'n:k0': '9',
  })
  const v = buildView(4, board, counts, new Set(['k1', 'k0']))
  assert.equal(v.postDay, 4)
  assert.equal(v.finishers, 10)
  assert.equal(v.tiles.length, 3, 'removed tile hidden')
  assert.deepEqual(
    v.tiles.map(t => [t.rank, t.finds, t.percent, t.mine, t.rare]),
    [
      [1, 9, 90, true, false],
      [2, 2, 20, true, true],
      [3, 0, 0, false, false],
    ],
  )
  assert.equal(v.tiles[0]?.avgMissesBefore, 0)
  assert.equal(v.tiles[1]?.avgMissesBefore, 1.5)
  assert.equal(v.tiles[2]?.avgMissesBefore, null)
  assert.equal(v.rareCount, 1)
  assert.equal(v.rareThreshold, RARE_FIND_PERCENT)
  assert.match(
    summaryText(v),
    /1 rare find: you found an answer fewer than 25%/,
  )

  // Not counted yet: the owner is added on the fly.
  const lag = buildView(4, board, parseCounts({}), new Set(['k2']), true)
  assert.equal(lag.finishers, 1)
  assert.equal(lag.tiles[2]?.finds, 1)
  assert.equal(lag.tiles[2]?.percent, 100)
  assert.equal(lag.rareCount, 0)
  assert.match(summaryText(lag), /first to finish/)

  // Counts never exceed finishers; your own find is at least 1.
  const odd = buildView(
    4,
    board,
    parseCounts({_finishers: '2', 'f:k0': '5'}),
    new Set(['k1']),
  )
  assert.equal(odd.tiles[0]?.finds, 2)
  assert.equal(odd.tiles[1]?.finds, 1)

  const none = buildView(4, board, parseCounts({_finishers: '5'}), new Set())
  assert.match(summaryText(none), /Here is what everyone found/)
  const noRare = buildView(
    4,
    board,
    parseCounts({_finishers: '5', 'f:k0': '5'}),
    new Set(['k0']),
  )
  assert.match(summaryText(noRare), /No rare finds/)
})

test('foundFromView maps visible tiles to keys', () => {
  const board = {...tileBoard(4), removed: ['k1']}
  const view = toGuessView(board, {
    found: ['k0', 'k3', 'k1'],
    misses: ['a', 'b', 'c'],
    missKeys: ['a', 'b', 'c'],
    history: ['hit', 'hit', 'miss', 'miss', 'miss'],
    status: 'lost',
    finishedAt: 1,
  })
  assert.deepEqual(foundFromView(board, view), ['k0', 'k3'])
})

// ================================================================== redis helpers

test('countFinish counts each player once, atomically, with TTLs', async () => {
  const m = new Map([
    ['a', 2],
    ['b', 0],
  ])
  assert.equal(await countFinish(5, 't2_bob', ['a', 'b', 'a'], m), true)
  assert.equal(await countFinish(5, 't2_bob', ['a', 'c']), false, 'idempotent')
  await Promise.all(
    Array.from({length: 6}, () => countFinish(5, 't2_carol', ['a'])),
  )
  await countFinish(5, 't2_dave', [])
  const c = await readCounts(5)
  assert.equal(c.finishers, 3)
  assert.equal(c.finds.get('a'), 2)
  assert.equal(c.finds.get('b'), 1)
  assert.equal(c.finds.get('c'), undefined)
  assert.equal(c.missSum.get('a'), 2)
  assert.equal(c.missN.get('a'), 1)
  assert.equal(c.missN.get('b'), 1)
  assert.equal(c.missSum.get('b'), undefined)
  assert.equal(mem.ttls.get(TFK.counts(5)), userDataTtlSeconds)
  assert.equal(mem.ttls.get(TFK.counted(5)), userDataTtlSeconds)
  assert.ok(TFK.counts(5).startsWith('agora:f:tile-find-rates:'))
  assert.ok(TFK.counted(5).startsWith('agora:f:tile-find-rates:'))
  assert.ok(TFK.rate('u', 1).startsWith('agora:f:tile-find-rates:'))
})

test('backfill counts finished leaderboard players from their stored guesses', async () => {
  const board = tileBoard(3)
  const done = (found: string[], history: ('hit' | 'miss')[]) =>
    JSON.stringify({
      found,
      misses: [],
      missKeys: [],
      history,
      status: 'lost',
      finishedAt: 1,
    })
  mem.set(K.guess(7, 't2_a'), done(['k0'], ['hit']))
  mem.set(K.guess(7, 't2_b'), done(['k1', 'k0'], ['miss', 'hit', 'hit']))
  mem.set(
    K.guess(7, 't2_c'),
    JSON.stringify({
      found: ['k2'],
      misses: [],
      missKeys: [],
      history: ['hit'],
      status: 'playing',
      finishedAt: null,
    }),
  )
  mem.zAdd(
    K.leaderboard(7),
    {member: 't2_a', score: 20},
    {member: 't2_b', score: 45},
    {member: 't2_c', score: 1},
    {member: 't2_gone', score: 3},
  )
  await countFinish(7, 't2_a', ['k0'])
  assert.equal(await backfill(board, 7), 1)
  assert.equal(await backfill(board, 7), 0, 'nothing new to reconcile')
  const c = await readCounts(7)
  assert.equal(c.finishers, 2)
  assert.equal(c.finds.get('k0'), 2)
  assert.equal(c.finds.get('k1'), 1)
  assert.equal(c.missSum.get('k1'), 1)
  assert.equal(c.missSum.get('k0'), 1)
  assert.equal(c.finds.get('k2'), undefined, 'unfinished guesses skipped')
})

// ================================================================== end to end

test('no rates while playing or logged out', async () => {
  assert.equal(ratesOf(await state()), undefined)
  const r = await guess(HITS[0] ?? '')
  assert.equal(r.result, 'hit')
  assert.equal(ratesOf(r), undefined, 'not on an in-progress guess')
  as(undefined)
  assert.equal(ratesOf(await state()), undefined)
})

test('finishing returns rates; rare finds appear as more players finish', async () => {
  const board = await getBoard(0)
  assert.ok(board)
  const rare = HITS[5] ?? ''
  // Alice finds #1, #2 and a rarely found answer, after one miss.
  const a = await play([HITS[0] ?? '', HITS[1] ?? '', rare], 1)
  const ax = ratesOf(a)
  assert.ok(ax, 'finish extras present')
  assert.equal(ax.postDay, 1)
  assert.equal(ax.finishers, 1)
  assert.equal(ax.tiles.length, board.tiles.length)
  assert.equal(ax.tiles.filter(t => t.mine).length, 3)
  assert.equal(ax.rareCount, 0, 'nothing is rare with one finisher')
  assert.equal(ax.tiles[0]?.avgMissesBefore, 1)
  assert.equal(ax.tiles[0]?.label, board.tiles[0]?.label)

  // Four more players find only #1.
  for (const u of ['t2_b', 't2_c', 't2_d', 't2_e']) {
    as(u)
    const r = await play([HITS[0] ?? ''])
    const x = ratesOf(r)
    assert.ok(x)
    assert.equal(x.tiles[0]?.mine, true)
    assert.equal(x.tiles[0]?.avgMissesBefore !== null, true)
  }

  as('t2_alice')
  const s = ratesOf(await state())
  assert.ok(s)
  assert.equal(s.finishers, 5)
  assert.equal(s.tiles[0]?.finds, 5)
  assert.equal(s.tiles[0]?.percent, 100)
  assert.equal(s.tiles[0]?.avgMissesBefore, 0.2)
  assert.equal(s.tiles[1]?.percent, 20)
  assert.equal(s.tiles[1]?.rare, true)
  assert.equal(s.tiles[5]?.rare, true)
  assert.equal(s.tiles[2]?.finds, 0)
  assert.equal(s.tiles[2]?.rare, false)
  assert.equal(s.rareCount, 2)
  assert.match(summaryText(s), /2 rare finds/)

  const route = ok(await get<TileFindRatesRsp>(TileFindRatesEndpoint.Today))
  assert.deepEqual(route.rates, s)
  // Reloading never double counts.
  await state()
  assert.equal((await readCounts(1)).finishers, 5)
})

test('counts come from server state, never the client', async () => {
  await play([HITS[0] ?? ''])
  const r = ok(
    await get<TileFindRatesRsp>(
      `${TileFindRatesEndpoint.Today}?finds=99&mine=k1`,
    ),
  )
  assert.equal(r.rates.finishers, 1)
  assert.equal(r.rates.tiles.filter(t => t.mine).length, 1)
  assert.equal(mem.hGet(TFK.counted(1), 't2_alice'), '1')
})

test('today route: login required, unfinished players, rate limit', async () => {
  as(undefined)
  err(await get(TileFindRatesEndpoint.Today), 401, 'login_required')
  as('t2_alice')
  err(await get(TileFindRatesEndpoint.Today), 404, 'not_found')
  await guess(HITS[0] ?? '')
  err(await get(TileFindRatesEndpoint.Today), 404, 'not_found')
  let limited = false
  for (let i = 0; i < 40 && !limited; i++) {
    const r = await get<ErrorRsp>(TileFindRatesEndpoint.Today)
    if (r.status === 429) {
      err(r, 429, 'rate_limited')
      limited = true
    }
  }
  assert.ok(limited)
})

test('route self-heals finishes the hook never counted (backfill)', async () => {
  await play([HITS[0] ?? '', HITS[1] ?? ''])
  as('t2_bob')
  await play([HITS[1] ?? ''])
  // Simulate finishes recorded before the feature existed / a timed-out hook.
  mem.del(TFK.counted(1), TFK.counts(1))
  as('t2_alice')
  const r = ok(await get<TileFindRatesRsp>(TileFindRatesEndpoint.Today))
  assert.equal(r.rates.finishers, 2)
  assert.equal(r.rates.tiles[0]?.finds, 1)
  assert.equal(r.rates.tiles[1]?.finds, 2)
  const again = ok(await get<TileFindRatesRsp>(TileFindRatesEndpoint.Today))
  assert.equal(again.rates.finishers, 2, 'no double counting')
})

test('a broken counts hash never breaks the game', async () => {
  mem.set(TFK.counts(1), 'not a hash')
  const a = await play([HITS[0] ?? ''])
  assert.notEqual(a.state.status, 'playing')
  assert.equal(ratesOf(a), undefined, 'hook failed quietly')
  const s = await state()
  assert.notEqual(s.guess?.status, 'playing')
  mem.del(TFK.counts(1))
  const healed = ratesOf(await state())
  assert.ok(healed)
  assert.equal(healed.finishers >= 1, true)
})

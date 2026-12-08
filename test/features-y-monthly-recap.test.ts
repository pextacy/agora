// Feature tests: monthly-recap. Pure helpers (month keys, recap building, share text) are
// unit-tested; the route and hooks run end to end through src/server/server.ts with the
// in-memory mocks. The module is imported for its side-effect registration.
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
import '../src/server/features/monthly-recap.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildRecap,
  type FinishFacts,
  MRK,
  recordGame,
} from '../src/server/features/monthly-recap.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  dateKey,
  dayLabel,
  isMonthKey,
  isMonthlyRecapExtras,
  type MonthlyRecap,
  MonthlyRecapEndpoint,
  type MonthlyRecapRsp,
  monthKey,
  monthLabel,
  previousMonthKey,
  recapShareText,
} from '../src/shared/features/monthly-recap.ts'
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
  const rankRange = redis.zRange.bind(redis)
  stub(
    redis,
    'zRange',
    async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: {by: 'score' | 'lex' | 'rank'; reverse?: boolean},
    ) => {
      if (opts?.by !== 'score') return rankRange(key, start, stop, opts)
      const lo = start === '-inf' ? -Infinity : Number(start)
      const hi = stop === '+inf' || stop === 'inf' ? Infinity : Number(stop)
      const all = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= lo && m.score <= hi)
      return opts.reverse ? all.reverse() : all
    },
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

beforeEach(async () => {
  mem.reset()
  fake.reset()
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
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

function ok<T extends object>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const state = async () => ok(await get<StateRsp>(Endpoint.State))

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const ID = 'monthly-recap'
const recap = () => get<MonthlyRecapRsp | ErrorRsp>(MonthlyRecapEndpoint.Recap)
const utc = (y: number, m: number, d: number, hr = 12) =>
  Date.UTC(y, m - 1, d, hr)

const facts = (over: Partial<FinishFacts>): FinishFacts => ({
  postDay: 1,
  tiles: 4,
  score: 50,
  perfect: false,
  streak: 1,
  theme: null,
  at: utc(2026, 11, 3),
  ...over,
})

// ------------------------------------------------------------------ pure helpers

test('month and date keys are UTC', () => {
  assert.equal(monthKey(utc(2026, 12, 8)), '2026-12')
  assert.equal(monthKey(Date.UTC(2026, 11, 31, 23, 59)), '2026-12')
  assert.equal(previousMonthKey(utc(2026, 12, 1, 0)), '2026-11')
  assert.equal(previousMonthKey(utc(2027, 1, 15)), '2026-12')
  assert.equal(previousMonthKey(utc(2026, 3, 31)), '2026-02')
  assert.ok(isMonthKey('2026-01'))
  assert.ok(!isMonthKey('2026-13'))
  assert.ok(!isMonthKey('2026-1'))
  assert.equal(monthLabel('2026-11'), 'November 2026')
  assert.equal(monthLabel('bad'), 'bad')
  assert.equal(dateKey(utc(2026, 2, 5)), '2026-02-05')
  assert.equal(dayLabel('2026-11-08'), '8 November')
  assert.equal(dayLabel('x'), 'x')
})

test('buildRecap totals, best day, favourite theme and best streak', () => {
  assert.equal(buildRecap('2026-11', {}), null)
  const r = buildRecap('2026-11', {
    games: '4',
    tiles: '20',
    score: '210',
    perfect: '1',
    'g:1': '1',
    'ds:2026-11-02': '60',
    'dt:2026-11-02': '5',
    'ds:2026-11-03': '90',
    'dt:2026-11-03': '7',
    'ds:2026-11-04': '60',
    'dt:2026-11-04': '8',
    'sk:2026-11-02': '3',
    'sk:2026-11-04': '5',
    't:food': '1',
    't:home': '3',
    't:work': '3',
    'ds:bad': '999',
  })
  assert.ok(r)
  assert.equal(r.label, 'November 2026')
  assert.equal(r.daysPlayed, 3)
  assert.equal(r.games, 4)
  assert.equal(r.tilesFound, 20)
  assert.equal(r.totalScore, 210)
  assert.equal(r.perfect, 1)
  assert.deepEqual(r.bestDay, {date: '2026-11-03', score: 90, tiles: 7})
  assert.equal(r.favouriteTheme?.id, 'home')
  assert.equal(r.favouriteTheme?.games, 3)
  assert.equal(r.favouriteTheme?.emoji, '🏠')
  assert.equal(r.bestStreak, 5)
})

test('recapShareText is spoiler-free and plain', () => {
  const r: MonthlyRecap = {
    month: '2026-11',
    label: 'November 2026',
    daysPlayed: 12,
    games: 12,
    tilesFound: 70,
    totalScore: 900,
    perfect: 2,
    bestDay: {date: '2026-11-03', score: 90, tiles: 7},
    favouriteTheme: {id: 'food', label: 'Food', emoji: '🍕', games: 4},
    bestStreak: 9,
  }
  const t = recapShareText(r, 'testsub')
  assert.equal(
    t,
    '🏛️ My November 2026 in the Agora in r/testsub\n12 days played · 70 answers found\n2 perfect boards\nBest streak: 9 days\nFavourite theme: 🍕 Food',
  )
  assert.ok(!/[—!]/.test(t))
  const lean = recapShareText(
    {
      ...r,
      daysPlayed: 1,
      tilesFound: 1,
      perfect: 0,
      bestStreak: 1,
      favouriteTheme: null,
    },
    '',
  )
  assert.equal(
    lean,
    '🏛️ My November 2026 in the Agora\n1 day played · 1 answer found',
  )
})

test('recordGame counts each post once per month', async () => {
  assert.equal(await recordGame('t2_x', facts({theme: 'food'})), true)
  assert.equal(await recordGame('t2_x', facts({theme: 'food'})), false)
  await recordGame(
    't2_x',
    facts({
      postDay: 2,
      score: 80.6,
      tiles: 8,
      perfect: true,
      streak: 2,
      at: utc(2026, 11, 4),
    }),
  )
  const key = MRK.month('t2_x', '2026-11')
  assert.equal(mem.ttls.get(key), userDataTtlSeconds)
  const r = buildRecap('2026-11', mem.hGetAll(key))
  assert.ok(r)
  assert.equal(r.games, 2)
  assert.equal(r.tilesFound, 12)
  assert.equal(r.totalScore, 131)
  assert.equal(r.perfect, 1)
  assert.equal(r.daysPlayed, 2)
  assert.equal(r.bestStreak, 2)
  assert.equal(r.bestDay?.date, '2026-11-04')
  assert.equal(r.favouriteTheme?.id, 'food')
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 and no extras', async () => {
  as(undefined)
  err(await recap(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('nothing to show before any game', async () => {
  const s = await state()
  const x = s.extras?.[ID]
  assert.ok(isMonthlyRecapExtras(x))
  assert.equal(x.month, previousMonthKey(Date.now()))
  assert.equal(x.available, false)
  assert.deepEqual(ok(await recap()), {previous: null, current: null})
})

test('a finished game shows in this month so far', async () => {
  const last = await play(labels)
  const r = ok(await recap())
  assert.equal(r.previous, null)
  assert.ok(r.current)
  assert.equal(r.current.month, monthKey(Date.now()))
  assert.equal(r.current.games, 1)
  assert.equal(r.current.tilesFound, 8)
  assert.equal(r.current.perfect, 1)
  assert.equal(r.current.totalScore, last.finalScore)
  assert.equal(r.current.bestStreak, 1)
  assert.equal(r.current.favouriteTheme?.id, 'home')
})

test('last month is available from the 1st', async () => {
  const d = new Date()
  const lastMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 10, 12)
  await recordGame('t2_alice', facts({at: lastMonth, postDay: 9, tiles: 6}))
  const s = await state()
  const x = s.extras?.[ID]
  assert.ok(isMonthlyRecapExtras(x))
  assert.equal(x.available, true)
  const r = ok(await recap())
  assert.equal(r.previous?.month, previousMonthKey(Date.now()))
  assert.equal(r.previous?.tilesFound, 6)
  as('t2_bob')
  assert.deepEqual(ok(await recap()), {previous: null, current: null})
})

test('the route is rate-limited', async () => {
  for (let i = 0; i < 30; i++) ok(await recap())
  err(await recap(), 429, 'rate_limited')
})

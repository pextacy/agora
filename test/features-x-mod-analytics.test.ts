// Feature test: mod-analytics. Pure stat/CSV/chart helpers are unit-tested; the finish, answer,
// rollover and state hooks plus the mods-only summary route run end to end through the real
// router (src/server/server.ts) with the in-memory Redis/Reddit mocks. The feature module is
// imported for its side-effect registration (the registry index does not list it yet).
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
import '../src/server/features/mod-analytics.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {prompts} from '../src/server/config.ts'
import {
  AK,
  buildSummary,
  COUNTERS_TTL_SECONDS,
  MEMBERS_TTL_SECONDS,
  READS_PER_MINUTE,
  recordFinish,
} from '../src/server/features/mod-analytics.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  ANALYTICS_DAYS_MAX,
  ANALYTICS_DAYS_MIN,
  analyticsCsv,
  CSV_HEADER,
  chartGeometry,
  clampWindow,
  counterOf,
  type DayStat,
  isModAnalyticsExtras,
  isoDate,
  ModAnalyticsEndpoint,
  type ModAnalyticsExtras,
  type ModAnalyticsRsp,
  parseCounters,
  toDayStat,
  totalsOf,
} from '../src/shared/features/mod-analytics.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'mod-analytics'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
const mods = new Set<string>()
const MOD = 't2_mod'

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

/** Records expire() calls so TTLs can be asserted. */
const expires = new Map<string, number>()

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  const realExpire = redis.expire.bind(redis)
  stub(redis, 'expire', async (key: string, seconds: number) => {
    expires.set(key, seconds)
    return realExpire(key, seconds)
  })
  // Commands other registered features may call that the shared mock lacks.
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
  stub(reddit, 'getModerators', (opts: {username?: string}) => ({
    all: async () =>
      opts.username && mods.has(opts.username.toLowerCase())
        ? [{username: opts.username}]
        : [],
  }))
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
  expires.clear()
  mods.clear()
  mods.add(`name_${MOD}`)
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
const summary = (days?: string) =>
  get<ModAnalyticsRsp | ErrorRsp>(
    days === undefined
      ? ModAnalyticsEndpoint.Summary
      : `${ModAnalyticsEndpoint.Summary}?days=${days}`,
  )

const HITS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

async function play(hits: number): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of HITS.slice(0, hits)) {
    last = await guess(h)
    if (last.state.status !== 'playing') return last
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = await guess(j)
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const stat = (over: Partial<DayStat> = {}): DayStat => ({
  day: 1,
  date: null,
  finishers: 0,
  answers: 0,
  avgScore: null,
  winRate: null,
  retained: 0,
  retentionRate: null,
  ...over,
})

// ================================================================== pure helpers

test('counterOf / parseCounters never trust stored junk', () => {
  assert.equal(counterOf('5'), 5)
  assert.equal(counterOf(3.7), 3)
  assert.equal(counterOf('-2'), 0)
  assert.equal(counterOf('abc'), 0)
  assert.equal(counterOf(undefined), 0)
  assert.deepEqual(parseCounters(undefined), {
    finishers: 0,
    wins: 0,
    scoreSum: 0,
    submitted: 0,
    answersFinal: null,
    retained: 0,
  })
  const c = parseCounters({
    finishers: '4',
    wins: '9',
    scoreSum: '200',
    submitted: 'x',
    answersFinal: '12',
    retained: '7',
  })
  assert.equal(c.wins, 4, 'wins capped at finishers')
  assert.equal(c.retained, 4, 'retained capped at finishers')
  assert.equal(c.submitted, 0)
  assert.equal(c.answersFinal, 12)
})

test('isoDate / clampWindow', () => {
  assert.equal(isoDate(Date.UTC(2026, 11, 6, 15)), '2026-12-06')
  assert.equal(isoDate(0), null)
  assert.equal(isoDate(Number.NaN), null)
  assert.equal(isoDate(undefined), null)
  assert.equal(clampWindow(undefined), ANALYTICS_DAYS_MAX)
  assert.equal(clampWindow('abc'), ANALYTICS_DAYS_MAX)
  assert.equal(clampWindow('14'), 14)
  assert.equal(clampWindow(2), ANALYTICS_DAYS_MIN)
  assert.equal(clampWindow(999), ANALYTICS_DAYS_MAX)
  assert.equal(clampWindow(10.9), 10)
})

test('toDayStat derives averages, win and retention rates', () => {
  const s = toDayStat(
    5,
    {
      finishers: 3,
      wins: 1,
      scoreSum: 100,
      submitted: 9,
      answersFinal: null,
      retained: 2,
    },
    4,
    '2026-12-01',
  )
  assert.deepEqual(s, {
    day: 5,
    date: '2026-12-01',
    finishers: 3,
    answers: 9,
    avgScore: 33.3,
    winRate: 33.3,
    retained: 2,
    retentionRate: 50,
  })
  const empty = toDayStat(
    6,
    parseCounters({answersFinal: '4', submitted: '6'}),
    0,
    null,
  )
  assert.equal(empty.answers, 4, 'final count wins over live counter')
  assert.equal(empty.avgScore, null)
  assert.equal(empty.winRate, null)
  assert.equal(empty.retentionRate, null)
})

test('totalsOf weights by finishers and averages retention', () => {
  const t = totalsOf([
    stat({finishers: 1, answers: 2, avgScore: 10, winRate: 100}),
    stat({
      finishers: 3,
      answers: 0,
      avgScore: 50,
      winRate: 0,
      retentionRate: 40,
    }),
    stat({retentionRate: 60}),
  ])
  assert.equal(t.finishers, 4)
  assert.equal(t.answers, 2)
  assert.equal(t.avgScore, 40)
  assert.equal(t.winRate, 25)
  assert.equal(t.retentionRate, 50)
  assert.equal(t.activeDays, 2)
  assert.deepEqual(totalsOf([]), {
    finishers: 0,
    answers: 0,
    avgScore: null,
    winRate: null,
    retentionRate: null,
    activeDays: 0,
  })
})

test('analyticsCsv writes header + rows with empty cells for n/a', () => {
  const csv = analyticsCsv([
    stat({
      day: 1,
      date: '2026-12-01',
      finishers: 2,
      answers: 5,
      avgScore: 12.5,
      winRate: 50,
    }),
    stat({day: 2}),
  ])
  const lines = csv.trimEnd().split('\n')
  assert.equal(lines[0], CSV_HEADER.join(','))
  assert.equal(lines[1], '1,2026-12-01,2,5,12.5,50,0,')
  assert.equal(lines[2], '2,,0,0,,,0,')
  assert.ok(csv.endsWith('\n'))
})

test('chartGeometry maps values into the box and breaks at gaps', () => {
  const g = chartGeometry([0, 10, null, 5], 110, 60, 5, 1)
  assert.equal(g.max, 10)
  assert.deepEqual(g.points[0], {x: 5, y: 55, value: 0})
  assert.deepEqual(g.points[1], {x: 38.33, y: 5, value: 10})
  assert.equal(g.points[2], null)
  assert.deepEqual(g.points[3], {x: 105, y: 30, value: 5})
  assert.equal(g.path, 'M5 55L38.33 5M105 30')
  const flat = chartGeometry([0, 0], 100, 50, 0, 100)
  assert.equal(flat.max, 100)
  assert.equal(flat.path, 'M0 50L100 50')
  const one = chartGeometry([3], 100, 50, 0)
  assert.equal(one.points[0]?.x, 50)
  assert.equal(chartGeometry([null, null], 100, 50).path, '')
})

test('isModAnalyticsExtras', () => {
  assert.equal(isModAnalyticsExtras({isMod: true}), true)
  assert.equal(isModAnalyticsExtras({isMod: 'yes'}), false)
  assert.equal(isModAnalyticsExtras(null), false)
})

// ================================================================== collection

test('recordFinish is idempotent per day and user, with TTLs', async () => {
  assert.equal(await recordFinish(3, 't2_a', 40, true), true)
  assert.equal(await recordFinish(3, 't2_a', 90, false), false)
  assert.equal(await recordFinish(3, 't2_b', 20.4, false), true)
  assert.equal(await recordFinish(0, 't2_c', 10, true), false)
  assert.equal(await recordFinish(3, '', 10, true), false)
  const c = parseCounters(mem.hGetAll(AK.day(3)))
  assert.equal(c.finishers, 2)
  assert.equal(c.wins, 1)
  assert.equal(c.scoreSum, 60)
  assert.equal(expires.get(AK.day(3)), COUNTERS_TTL_SECONDS)
  assert.equal(expires.get(AK.players(3)), MEMBERS_TTL_SECONDS)
  assert.ok(MEMBERS_TTL_SECONDS <= 30 * 86400)
})

test('recordFinish clamps hostile scores', async () => {
  await recordFinish(4, 't2_a', Number.POSITIVE_INFINITY, false)
  await recordFinish(4, 't2_b', -50, false)
  await recordFinish(4, 't2_c', 1e12, false)
  const c = parseCounters(mem.hGetAll(AK.day(4)))
  assert.equal(c.finishers, 3)
  assert.equal(c.scoreSum, 100_000)
})

test('retention counts each consecutive-day pair once, in either order', async () => {
  await recordFinish(5, 't2_a', 10, true)
  await recordFinish(6, 't2_a', 10, true)
  // Late archive play of day 5 after day 6.
  await recordFinish(6, 't2_b', 10, true)
  await recordFinish(5, 't2_b', 10, true)
  // Only day 6.
  await recordFinish(6, 't2_c', 10, true)
  // Re-recording does not double count.
  await recordFinish(6, 't2_a', 10, true)
  assert.equal(parseCounters(mem.hGetAll(AK.day(6))).retained, 2)
  assert.equal(parseCounters(mem.hGetAll(AK.day(5))).retained, 0)
  const s = await buildSummary(6, 7, 1)
  const d6 = s.days.find(d => d.day === 6)
  assert.equal(d6?.retentionRate, 100)
  assert.equal(d6?.finishers, 3)
})

test('buildSummary spans the window and starts at day 1', async () => {
  await recordFinish(1, 't2_a', 30, true)
  const s = await buildSummary(3, 30, 42)
  assert.deepEqual(
    s.days.map(d => d.day),
    [1, 2, 3],
  )
  assert.equal(s.window, 30)
  assert.equal(s.generatedAt, 42)
  assert.equal(s.days[0]?.finishers, 1)
  assert.ok(s.days[0]?.date, 'day 1 has a start date from its meta')
  const long = await buildSummary(40, 7, 1)
  assert.deepEqual(
    long.days.map(d => d.day),
    [34, 35, 36, 37, 38, 39, 40],
  )
})

// ================================================================== end to end

test('state extras: isMod only for logged-in users', async () => {
  as(undefined)
  assert.equal((await state()).extras?.[ID], undefined)
  as('t2_alice')
  assert.deepEqual((await state()).extras?.[ID] as ModAnalyticsExtras, {
    isMod: false,
  })
  as(MOD)
  assert.deepEqual((await state()).extras?.[ID] as ModAnalyticsExtras, {
    isMod: true,
  })
})

test('summary: logged-out 401, non-mod 403', async () => {
  as(undefined)
  err(await summary(), 401, 'login_required')
  as('t2_alice')
  err(await summary(), 403, 'blocked')
})

test('finishing a game and answering show up in the summary', async () => {
  as('t2_alice')
  const won = await play(8)
  assert.equal(won.state.status, 'won')
  as('t2_bob')
  const lost = await play(0)
  assert.equal(lost.state.status, 'lost')
  as('t2_carol')
  ok(await post(Endpoint.Answer, {answer: 'Keys'}))
  as('t2_dave')
  ok(await post(Endpoint.Answer, {answer: 'Phone'}))

  as(MOD)
  const s = ok(await summary())
  assert.equal(s.currentDay, 1)
  const d1 = s.days[s.days.length - 1]
  assert.ok(d1)
  assert.equal(d1.day, 1)
  assert.equal(d1.finishers, 2)
  assert.equal(d1.winRate, 50)
  assert.equal(d1.answers, 2)
  assert.ok(d1.avgScore !== null && d1.avgScore > 0)
  assert.equal(s.totals.finishers, 2)
  assert.equal(s.totals.activeDays, 1)

  // Re-reading state after finishing does not double count.
  as('t2_alice')
  await state()
  assert.equal(parseCounters(mem.hGetAll(AK.day(1))).finishers, 2)
})

test('rollover stores the closed day final answer count', async () => {
  as('t2_carol')
  ok(await post(Endpoint.Answer, {answer: 'Keys'}))
  as('t2_dave')
  ok(await post(Endpoint.Answer, {answer: 'Phone'}))
  // Inflate the live counter: the final count must win.
  mem.hSet(AK.day(1), {submitted: '9'})
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  assert.equal(parseCounters(mem.hGetAll(AK.day(1))).answersFinal, 2)
  as(MOD, 't3_post2')
  const s = ok(await summary('7'))
  assert.equal(s.currentDay, 2)
  assert.equal(s.days.find(d => d.day === 1)?.answers, 2)
})

test('summary window query is clamped', async () => {
  as(MOD)
  assert.equal(ok(await summary('3')).window, ANALYTICS_DAYS_MIN)
  assert.equal(ok(await summary('14')).window, 14)
  assert.equal(ok(await summary('junk')).window, ANALYTICS_DAYS_MAX)
})

test('summary is rate limited per moderator', async () => {
  as(MOD)
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await summary('7'))
  err(await summary('7'), 429, 'rate_limited')
})

test('a failing redis write in the finish hook never breaks the game', async () => {
  const realZAdd = redis.zAdd
  stub(redis, 'zAdd', async (key: string, ...members: never[]) => {
    if (key.startsWith('agora:f:mod-analytics:')) throw Error('boom')
    return realZAdd.call(redis, key, ...members)
  })
  const origError = console.error
  console.error = () => {}
  try {
    as('t2_erin')
    const r = await play(8)
    assert.equal(r.state.status, 'won')
  } finally {
    console.error = origError
    Object.defineProperty(redis, 'zAdd', {
      value: realZAdd,
      configurable: true,
      writable: true,
    })
  }
  assert.equal(parseCounters(mem.hGetAll(AK.day(1))).finishers, 0)
})

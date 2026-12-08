// Feature tests: weekday-stats. Pure helpers (time bucketing, local-time folding, parsing) are
// unit-tested; the finish hook and the routes run end to end through the real router
// (src/server/server.ts) with the in-memory mocks on the seeded prologue board. The feature module
// is imported for its side-effect registration.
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
import '../src/server/features/weekday-stats.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  parseCells,
  WEEKDAY_READS_PER_MINUTE,
  WEEKDAY_RESETS_PER_MINUTE,
  WSK,
} from '../src/server/features/weekday-stats.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type GuessRsp} from '../src/shared/api.ts'
import {
  aggregate,
  HOURS_PER_WEEK,
  hourOfWeek,
  shiftHours,
  WeekdayStatsEndpoint,
  type WeekdayStatsResetRsp,
  type WeekdayStatsRsp,
} from '../src/shared/features/weekday-stats.ts'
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
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const gone = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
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
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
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

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const g of hits) {
    last = ok(await guess(g))
    assert.equal(last.result, 'hit', g)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const me = () => get<WeekdayStatsRsp | ErrorRsp>(WeekdayStatsEndpoint.Me)
const reset = (body: unknown) =>
  post<WeekdayStatsResetRsp | ErrorRsp>(WeekdayStatsEndpoint.Reset, body)
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

function cells(
  entries: [how: number, games: number, score: number, wins: number][],
): WeekdayStatsRsp {
  const games = new Array<number>(HOURS_PER_WEEK).fill(0)
  const scores = new Array<number>(HOURS_PER_WEEK).fill(0)
  const wins = new Array<number>(HOURS_PER_WEEK).fill(0)
  for (const [how, g, s, w] of entries) {
    games[how] = g
    scores[how] = s
    wins[how] = w
  }
  return {games, scores, wins}
}

// ------------------------------------------------------------------ pure helpers

test('hourOfWeek: Sunday 00:00 UTC is 0', () => {
  assert.equal(hourOfWeek(Date.UTC(2026, 11, 6, 0, 30)), 0) // Sunday
  assert.equal(hourOfWeek(Date.UTC(2026, 11, 7, 13, 0)), 24 + 13) // Monday
  assert.equal(hourOfWeek(Date.UTC(2026, 11, 12, 23, 59)), 167) // Saturday
})

test('shiftHours rounds and clamps', () => {
  assert.equal(shiftHours(0), 0)
  assert.equal(shiftHours(180), 3)
  assert.equal(shiftHours(330), 6) // +5:30 rounds to the nearest hour
  assert.equal(shiftHours(-300), -5)
  assert.equal(shiftHours(2000), 14)
  assert.equal(shiftHours(-2000), -12)
  assert.equal(shiftHours(Number.NaN), 0)
})

test('aggregate folds UTC cells into local weekdays and hour buckets', () => {
  // Monday 13:00 UTC: 2 games, 100 points, 1 win. Sunday 23:00 UTC: 1 game, 30 points.
  const rsp = cells([
    [24 + 13, 2, 100, 1],
    [23, 1, 30, 0],
  ])
  const utc = aggregate(rsp, 0)
  assert.equal(utc.total, 3)
  assert.deepEqual(utc.weekdays[0], {label: 'Mon', games: 2, avg: 50, wins: 1})
  assert.deepEqual(utc.weekdays[6], {label: 'Sun', games: 1, avg: 30, wins: 0})
  assert.equal(utc.hours[3]?.games, 2) // 12-16h
  assert.equal(utc.hours[5]?.games, 1) // 20-24h
  assert.equal(utc.bestWeekday, 0)
  assert.equal(utc.bestHours, 3)

  // UTC+3: Sunday 23:00 UTC is Monday 02:00 local; Monday 13:00 UTC is 16:00 local.
  const east = aggregate(rsp, 180)
  assert.equal(east.weekdays[0]?.games, 3)
  assert.equal(east.weekdays[6]?.games, 0)
  assert.equal(east.weekdays[6]?.avg, null)
  assert.equal(east.hours[0]?.games, 1)
  assert.equal(east.hours[4]?.games, 2)

  // UTC-5 wraps backwards past Sunday 00:00.
  const west = aggregate(cells([[2, 1, 10, 0]]), -300)
  assert.equal(
    west.weekdays[5]?.games,
    1,
    'Sunday 02:00 UTC is Saturday 21:00 local',
  )
  assert.equal(west.hours[5]?.games, 1)
  // One game is not enough for a "best".
  assert.equal(west.bestWeekday, null)
  assert.equal(west.bestHours, null)
})

test('aggregate ignores junk values and caps wins at games', () => {
  const rsp = cells([[0, 1, 10, 5]])
  rsp.games[1] = Number.NaN
  rsp.scores[2] = -5
  const v = aggregate(rsp, 0)
  assert.equal(v.total, 1)
  assert.equal(v.weekdays[6]?.wins, 1)
  assert.equal(aggregate({games: [], scores: [], wins: []}, 0).total, 0)
})

test('parseCells reads only well-formed fields', () => {
  const c = parseCells({
    'g:5': '2',
    's:5': '90',
    'w:5': '7',
    'g:168': '1',
    'x:1': '1',
    'g:abc': '1',
    'g:6': '-1',
  })
  assert.equal(c.games[5], 2)
  assert.equal(c.scores[5], 90)
  assert.equal(c.wins[5], 2)
  assert.equal(c.games.length, HOURS_PER_WEEK)
  assert.equal(
    c.games.reduce((a, b) => a + b, 0),
    2,
  )
  assert.deepEqual(parseCells(null).games.length, HOURS_PER_WEEK)
})

// ------------------------------------------------------------------ end to end

test('a finish is recorded in the current UTC hour of week', async () => {
  const before = hourOfWeek(Date.now())
  const last = await play(labels)
  assert.equal(last.state.status, 'won')
  const after = hourOfWeek(Date.now())
  const out = ok(await me())
  const how = out.games[before] ? before : after
  assert.equal(out.games[how], 1)
  assert.equal(out.wins[how], 1)
  assert.ok((out.scores[how] ?? 0) > 0)
  assert.equal(
    out.games.reduce((a, b) => a + b, 0),
    1,
  )
  assert.equal(mem.ttls.get(WSK.user('t2_alice')), userDataTtlSeconds)

  // Another player only ever sees their own record.
  as('t2_bob')
  assert.equal(
    ok(await me()).games.reduce((a, b) => a + b, 0),
    0,
  )
})

test('reset needs confirm and clears the record', async () => {
  await play([])
  as('t2_alice')
  err(await reset({}), 400, 'not_found')
  err(await reset({confirm: 'yes'}), 400, 'not_found')
  assert.ok(mem.hLen(WSK.user('t2_alice')) > 0)
  assert.deepEqual(ok(await reset({confirm: true})), {ok: true})
  assert.equal(mem.hLen(WSK.user('t2_alice')), 0)
  for (let i = 1; i < WEEKDAY_RESETS_PER_MINUTE; i++) {
    ok(await reset({confirm: true}))
  }
  err(await reset({confirm: true}), 429, 'rate_limited')
})

test('routes need login; reads are rate limited', async () => {
  as(undefined)
  err(await me(), 401, 'login_required')
  err(await reset({confirm: true}), 401, 'login_required')
  as('t2_alice')
  for (let i = 0; i < WEEKDAY_READS_PER_MINUTE; i++) ok(await me())
  err(await me(), 429, 'rate_limited')
})

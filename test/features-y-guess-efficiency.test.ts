// Feature tests: guess-efficiency. Pure helpers are unit-tested; the trend route and the finish
// hook run end to end through the real router (src/server/server.ts) with the in-memory
// Redis/Reddit mocks. The module is imported for its side-effect registration.
import '../src/server/features/guess-efficiency.ts'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, afterEach, before, beforeEach, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  scheduler,
  settings,
} from '@devvit/web/server'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildTrend,
  decodeGame,
  encodeGame,
  GEK,
} from '../src/server/features/guess-efficiency.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  direction,
  GuessEfficiencyEndpoint,
  type GuessEfficiencyRsp,
  mean,
  pointOf,
  TREND_DAYS,
} from '../src/shared/features/guess-efficiency.ts'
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
  stub(
    redis,
    'zRemRangeByRank',
    async (key: string, start: number, stop: number) => {
      const gone = mem.zRange(key, start, stop).map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(redis, 'hKeys', async (key: string) => Object.keys(mem.hGetAll(key)))
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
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

/** Errors logged by this feature (other features' noise is ignored). */
let ourErrors: string[] = []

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
  const saved = {error: console.error, log: console.log, warn: console.warn}
  console.error = (...args: unknown[]) => {
    const text = args
      .map(a => (a instanceof Error ? (a.stack ?? a.message) : String(a)))
      .join(' ')
    if (text.startsWith(`feature ${ID} `) || text.startsWith(`${ID}:`)) {
      ourErrors.push(text)
    }
  }
  console.log = () => {}
  console.warn = () => {}
  restore.push(() => Object.assign(console, saved))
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
  ourErrors = []
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

afterEach(() => {
  assert.deepEqual(ourErrors, [], 'no errors logged by the feature')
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
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const postOf = (day: number) => `t3_post${day}`

/** Visible labels of the board played on `postDay`, rank order. */
async function labelsOf(postDay: number): Promise<string[]> {
  const board = await getBoard(postDay - 1)
  assert.ok(board, `board for post day ${postDay}`)
  const removed = new Set(board.removed)
  return board.tiles.filter(t => !removed.has(t.key)).map(t => t.label)
}

const MISSES = ['Spaceship', 'Volcano', 'Dinosaur', 'Submarine', 'Zeppelin']

/** Hits the first `hits` tiles then misses `misses` times, finishing the game either way. */
async function play(
  postDay: number,
  hits: number,
  misses = 0,
): Promise<GuessRsp> {
  const labels = await labelsOf(postDay)
  let last: GuessRsp | undefined
  for (const m of MISSES.slice(0, misses)) {
    last = ok(await guess(m))
    if (last.state.status !== 'playing') return last
  }
  for (const l of labels.slice(0, hits)) {
    last = ok(await guess(l))
    if (last.state.status !== 'playing') return last
  }
  for (const m of MISSES) {
    last = ok(await guess(m))
    if (last.state.status !== 'playing') return last
  }
  assert.ok(last && last.state.status !== 'playing', 'game finished')
  return last
}

/** Advances the live day by `n` (seeded boards). */
async function advance(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const out = await rollover(Date.now(), {force: true})
    assert.equal(out.rolled, true)
  }
}

const xOf = <T>(r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as T | undefined

// Keep helpers referenced even when a file does not use them all.
void [userDataTtlSeconds, K, postOf, advance, play, xOf, err, state]

const ID = 'guess-efficiency'
const trend = () =>
  get<GuessEfficiencyRsp | ErrorRsp>(GuessEfficiencyEndpoint.Trend)

// ------------------------------------------------------------------ pure helpers

test('mean ignores gaps and rounds to one decimal', () => {
  assert.equal(mean([]), null)
  assert.equal(mean([null, null]), null)
  assert.equal(mean([1, null, 2]), 1.5)
  assert.equal(mean([1, 1, 2]), 1.3)
  assert.equal(mean([Number.NaN, 4]), 4)
})

test('direction compares halves and honours "lower is better"', () => {
  assert.equal(direction([1, 2, 3], true, 0), null)
  assert.equal(direction([40, 50, 70, 80], true, 5), 'better')
  assert.equal(direction([40, 50, 70, 80], false, 5), 'worse')
  assert.equal(direction([50, 52, 51, 53], true, 5), 'flat')
  assert.equal(direction([3, 3, 1, 1], false, 0.3), 'better')
  assert.equal(direction([null, 3, 3, 1, 1], false, 0.3), 'better')
})

test('pointOf handles empty games', () => {
  assert.deepEqual(pointOf(4, 2, 3, 2, 3, 3), {
    day: 4,
    hitRate: 40,
    guessesPerFind: 2.5,
    strikes: 3,
    strikesMax: 3,
  })
  assert.deepEqual(pointOf(1, 0, 0, 0, 0, 3), {
    day: 1,
    hitRate: null,
    guessesPerFind: null,
    strikes: 0,
    strikesMax: 3,
  })
})

test('encodeGame / decodeGame round-trip and reject junk', () => {
  const raw = encodeGame({
    hits: 5,
    misses: 2,
    found: 5,
    strikes: 2,
    strikesMax: 3,
  })
  assert.equal(raw, '5:2:5:2:3')
  assert.deepEqual(decodeGame(7, raw), pointOf(7, 5, 2, 5, 2, 3))
  assert.equal(
    encodeGame({hits: -1, misses: 1.7, found: 0, strikes: 0, strikesMax: 3}),
    '0:1:0:0:3',
  )
  for (const bad of [
    undefined,
    '',
    '1:2',
    '1:2:3:4:x',
    '1:2:3:4:5:6',
    '-1:0:0:0:3',
  ]) {
    assert.equal(decodeGame(1, bad), null, String(bad))
  }
})

test('buildTrend keeps the window only, oldest first', () => {
  const raw = {
    '1': '1:1:1:1:3',
    '20': '4:0:4:0:3',
    '45': '2:2:2:2:3',
    '50': '8:0:8:0:3',
    '49': 'junk',
  }
  const t = buildTrend(raw, 50)
  assert.equal(t.firstDay, 50 - TREND_DAYS + 1)
  assert.deepEqual(
    t.points.map(p => p.day),
    [45, 50],
  )
  assert.equal(t.hitRate.avg, 75)
  assert.equal(t.hitRate.direction, null)
  assert.equal(buildTrend({}, 0).firstDay, 1)
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: no trend', async () => {
  as(undefined)
  assert.deepEqual(ok(await trend()), {signedIn: false})
})

test('finished games become points with averages', async () => {
  const empty = ok(await trend())
  assert.ok(empty.signedIn)
  assert.deepEqual(empty.points, [])
  assert.equal(empty.hitRate.avg, null)

  await play(1, 2)
  assert.equal(mem.ttls.get(GEK.games('t2_alice')), userDataTtlSeconds)
  await advance(1)
  as('t2_alice', postOf(2))
  await play(2, 8)
  const t = ok(await trend())
  assert.ok(t.signedIn)
  assert.equal(t.currentDay, 2)
  assert.deepEqual(
    t.points.map(p => p.day),
    [1, 2],
  )
  const [a, b] = t.points
  assert.equal(a?.hitRate, 40)
  assert.equal(a?.guessesPerFind, 2.5)
  assert.equal(a?.strikes, 3)
  assert.equal(b?.hitRate, 100)
  assert.equal(b?.guessesPerFind, 1)
  assert.equal(b?.strikes, 0)
  assert.equal(t.strikes.avg, 1.5)

  as('t2_bob', postOf(2))
  const bob = ok(await trend())
  assert.ok(bob.signedIn)
  assert.deepEqual(bob.points, [])
})

test('old records are pruned when the hash grows', async () => {
  const key = GEK.games('t2_alice')
  const fields: Record<string, string> = {}
  for (let d = -80; d <= 0; d++) fields[String(d)] = '1:1:1:1:3'
  mem.hSet(key, fields)
  await play(1, 1)
  const left = Object.keys(mem.hGetAll(key))
  assert.ok(left.includes('1'))
  assert.ok(left.length < 50, `pruned to ${left.length}`)
  assert.ok(!left.includes('-80'))
})

test('the trend route is rate limited', async () => {
  for (let i = 0; i < 20; i++) ok(await trend())
  err(await trend(), 429, 'rate_limited')
})

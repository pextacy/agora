// Feature tests: weekly-goal. Pure helpers are unit-tested; routes and hooks run end to end
// through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks. The
// module is imported for its side-effect registration (the feature index does not list it yet).
import '../src/server/features/weekly-goal.ts'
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
  buildView,
  metWeeks,
  playedIn,
  staleFields,
  WGK,
  weekRunOf,
} from '../src/server/features/weekly-goal.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  isGoal,
  progressText,
  reachable,
  WeeklyGoalEndpoint,
  type WeeklyGoalFinish,
  type WeeklyGoalRsp,
  weekOf,
  weekRange,
} from '../src/shared/features/weekly-goal.ts'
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

const ID = 'weekly-goal'
const me = async () => ok(await get<WeeklyGoalRsp>(WeeklyGoalEndpoint.Me))
const setGoal = (target: unknown) =>
  post<WeeklyGoalRsp | ErrorRsp>(WeeklyGoalEndpoint.Set, {target})

// ------------------------------------------------------------------ pure helpers

test('weekOf / weekRange line up with game days', () => {
  assert.equal(weekOf(1), 0)
  assert.equal(weekOf(7), 0)
  assert.equal(weekOf(8), 1)
  assert.equal(weekOf(0), 0)
  assert.equal(weekOf(-5), 0)
  assert.deepEqual(weekRange(0), {first: 1, last: 7})
  assert.deepEqual(weekRange(2), {first: 15, last: 21})
  assert.deepEqual(weekRange(-1), {first: 1, last: 7})
})

test('isGoal / reachable / progressText', () => {
  for (const ok of [1, 4, 7]) assert.equal(isGoal(ok), true)
  for (const bad of [0, 8, 2.5, '3', null, undefined, Number.NaN]) {
    assert.equal(isGoal(bad), false, String(bad))
  }
  assert.equal(reachable(4, 2, 2), true)
  assert.equal(reachable(4, 2, 1), false)
  assert.equal(progressText(1, 1), '1 of 1 day this week')
  assert.equal(progressText(5, 3), '3 of 3 days this week')
})

test('playedIn / metWeeks / weekRunOf', () => {
  const log = {
    'd:1': '1',
    'd:3': '1',
    'd:8': '1',
    'w:0': '2',
    'w:2': '1',
    x: 'y',
  }
  assert.deepEqual(playedIn(log, 0), [1, 3])
  assert.deepEqual(playedIn(log, 1), [8])
  assert.deepEqual(metWeeks(log), [0, 2])
  assert.equal(weekRunOf([0, 1, 2], 2), 3)
  // A week in progress does not break the run.
  assert.equal(weekRunOf([0, 1, 2], 3), 3)
  assert.equal(weekRunOf([0, 2], 3), 1)
  assert.equal(weekRunOf([0], 2), 0)
  assert.equal(weekRunOf([], 0), 0)
})

test('buildView: met, out of reach, days left', () => {
  const log = {'d:8': '1', 'd:9': '1'}
  const v = buildView({target: '3'}, log, 10)
  assert.equal(v.target, 3)
  assert.deepEqual(v.week, {
    week: 1,
    firstDay: 8,
    lastDay: 14,
    played: [8, 9],
    daysLeft: 5,
  })
  assert.equal(v.met, false)
  assert.equal(v.outOfReach, false)
  assert.equal(v.playedToday, false)
  const late = buildView({target: '7'}, log, 13)
  assert.equal(late.outOfReach, true)
  const done = buildView({target: '2'}, {...log, 'd:10': '1'}, 10)
  assert.equal(done.met, true)
  assert.equal(done.playedToday, true)
  assert.equal(done.week.daysLeft, 4)
  // Junk targets read as no goal.
  assert.equal(buildView({target: '9'}, log, 10).target, null)
  assert.equal(buildView({}, log, 10).met, false)
})

test('staleFields drops old days and very old weeks only', () => {
  const log = {'d:1': '1', 'd:78': '1', 'd:100': '1', 'w:0': '1', 'w:14': '1'}
  assert.deepEqual(staleFields(log, 100).sort(), ['d:1', 'd:78'])
  assert.deepEqual(staleFields(log, 500).sort(), [
    'd:1',
    'd:100',
    'd:78',
    'w:0',
  ])
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: view without data, setting needs a login', async () => {
  as(undefined)
  const s = await state()
  const x = xOf<WeeklyGoalRsp>(s)
  assert.ok(x)
  assert.equal(x.loggedIn, false)
  assert.equal(x.target, null)
  assert.equal((await me()).loggedIn, false)
  err(await setGoal(3), 401, 'login_required')
})

test('set validates the goal, stores it with a TTL and can clear it', async () => {
  for (const bad of [8, 2.5, '3', -1, {}, 'x']) {
    err(await setGoal(bad), 400, 'blocked')
  }
  const v = ok(await setGoal(3))
  assert.equal(v.target, 3)
  assert.equal(v.loggedIn, true)
  assert.equal(mem.ttls.get(WGK.user('t2_alice')), userDataTtlSeconds)
  assert.equal((await me()).target, 3)
  const s = await state()
  assert.equal(xOf<WeeklyGoalRsp>(s)?.target, 3)
  assert.equal(ok(await setGoal(null)).target, null)
  ok(await setGoal(2))
  assert.equal(ok(await setGoal(0)).target, null)
})

test('on-time finishes count; reaching the goal fires once per week', async () => {
  ok(await setGoal(2))
  const first = xOf<WeeklyGoalFinish>(await play(1, 2))
  assert.ok(first)
  assert.equal(first.counted, true)
  assert.equal(first.reachedNow, false)
  assert.deepEqual(first.view.week.played, [1])
  assert.equal(first.view.playedToday, true)
  assert.equal(mem.ttls.get(WGK.log('t2_alice')), userDataTtlSeconds)

  await advance(1)
  as('t2_alice', postOf(2))
  const second = xOf<WeeklyGoalFinish>(await play(2, 1))
  assert.ok(second)
  assert.equal(second.reachedNow, true)
  assert.equal(second.view.met, true)
  assert.equal(second.view.weeksMet, 1)
  assert.equal(second.view.weekRun, 1)

  await advance(1)
  as('t2_alice', postOf(3))
  const third = xOf<WeeklyGoalFinish>(await play(3, 0))
  assert.ok(third)
  assert.equal(third.reachedNow, false)
  assert.equal(third.view.weeksMet, 1)
  assert.deepEqual(third.view.week.played, [1, 2, 3])
})

test('a late finish of an old post does not count', async () => {
  ok(await setGoal(1))
  await advance(1)
  as('t2_alice', postOf(1))
  const late = xOf<WeeklyGoalFinish>(await play(1, 1))
  assert.ok(late)
  assert.equal(late.counted, false)
  assert.equal(late.reachedNow, false)
  assert.deepEqual(late.view.week.played, [])
})

test('lowering the goal below the days played meets it at once', async () => {
  ok(await setGoal(5))
  await play(1, 1)
  const v = ok(await setGoal(1))
  assert.equal(v.met, true)
  assert.equal(v.weeksMet, 1)
  assert.equal(mem.hGet(WGK.log('t2_alice'), 'w:0'), '1')
})

test("players never see each other's goal", async () => {
  ok(await setGoal(4))
  as('t2_bob')
  assert.equal((await me()).target, null)
})

test('set is rate limited', async () => {
  for (let i = 0; i < 10; i++) ok(await setGoal((i % 7) + 1))
  err(await setGoal(3), 429, 'rate_limited')
})

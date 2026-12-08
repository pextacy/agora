// Feature tests: welcome-back. Pure helpers are unit-tested; the state hook and dismiss route run
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit
// mocks. The module is imported for its side-effect registration.
import '../src/server/features/welcome-back.ts'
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
  isReturn,
  missedDays,
  parseCard,
  topDays,
  WBK,
} from '../src/server/features/welcome-back.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  AWAY_MIN_DAYS,
  type WelcomeBackDismissRsp,
  WelcomeBackEndpoint,
  type WelcomeBackExtras,
} from '../src/shared/features/welcome-back.ts'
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

const ID = 'welcome-back'
const dismiss = (day: unknown) =>
  post<WelcomeBackDismissRsp | ErrorRsp>(WelcomeBackEndpoint.Dismiss, {day})
const cardOf = async () => xOf<WelcomeBackExtras>(await state())

/** Finishes the board of `day` for `userId` (late plays count on that post's leaderboard). */
async function playAs(userId: string, day: number, hits: number) {
  as(userId, postOf(day))
  await play(day, hits)
}

// ------------------------------------------------------------------ pure helpers

test('missedDays lists the gap newest first, capped', () => {
  assert.deepEqual(missedDays(3, 7), [6, 5, 4])
  assert.deepEqual(missedDays(6, 7), [])
  assert.equal(missedDays(1, 100).length, 30)
  assert.equal(missedDays(1, 100)[0], 99)
})

test('topDays ranks by players then recency', () => {
  assert.deepEqual(
    topDays(
      [
        {day: 2, players: 3},
        {day: 3, players: 0},
        {day: 4, players: 5},
        {day: 5, players: 3},
      ],
      2,
    ),
    [
      {day: 4, players: 5},
      {day: 5, players: 3},
    ],
  )
})

test('isReturn / parseCard', () => {
  assert.equal(isReturn(null, 10), false)
  assert.equal(isReturn(3, 10), true)
  assert.equal(isReturn(4, 10), false)
  assert.equal(AWAY_MIN_DAYS, 7)
  assert.equal(parseCard(undefined), null)
  assert.equal(parseCard('{x'), null)
  assert.equal(parseCard('{"awayDays":1}'), null)
  const c = {
    lastSeenDay: 1,
    awayDays: 8,
    missedCount: 7,
    top: [],
    streak: {lost: 0, best: 0, lastDay: null},
  }
  assert.deepEqual(parseCard(JSON.stringify(c)), c)
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: no card, dismiss needs a login', async () => {
  as(undefined)
  assert.equal(await cardOf(), undefined)
  err(await dismiss(1), 401, 'login_required')
})

test('a first visit records the day and shows nothing', async () => {
  assert.equal(await cardOf(), undefined)
  assert.equal(mem.hGet(WBK.user('t2_alice'), 'seen'), '1')
  assert.equal(mem.ttls.get(WBK.user('t2_alice')), userDataTtlSeconds)
})

test('a return after 8 days shows what was missed until dismissed', async () => {
  await state() // alice visits on day 1
  mem.hSet(K.streak('t2_alice'), {current: '4', best: '6', lastDay: '1'})
  await advance(8)
  await playAs('t2_bob', 3, 1)
  await playAs('t2_bob', 5, 2)
  await playAs('t2_carol', 5, 1)
  const topLabel = (await labelsOf(5))[0]

  as('t2_alice', postOf(9))
  const x = await cardOf()
  assert.ok(x)
  assert.equal(x.day, 9)
  const c = x.card
  assert.equal(c.lastSeenDay, 1)
  assert.equal(c.awayDays, 8)
  assert.equal(c.missedCount, 7)
  assert.deepEqual(
    c.top.map(b => [b.day, b.players]),
    [
      [5, 2],
      [3, 1],
    ],
  )
  assert.equal(c.top[0]?.topAnswer, topLabel)
  assert.ok((c.top[0]?.prompt ?? '').length > 0)
  assert.deepEqual(c.streak, {lost: 4, best: 6, lastDay: 1})

  // Same card on a reload, from storage.
  assert.deepEqual((await cardOf())?.card, c)

  err(await dismiss(8), 409, 'closed')
  ok(await dismiss(9))
  assert.equal(await cardOf(), undefined)
  // Bob, who never left, gets nothing.
  as('t2_bob', postOf(9))
  assert.equal(await cardOf(), undefined)
})

test('without a stored visit the last streak day is used', async () => {
  mem.hSet(K.streak('t2_alice'), {current: '2', best: '2', lastDay: '1'})
  await advance(7)
  as('t2_alice', postOf(8))
  const x = await cardOf()
  assert.ok(x)
  assert.equal(x.card.awayDays, 7)
  assert.equal(x.card.missedCount, 6)
  assert.deepEqual(x.card.top, [])
})

test('six days away is not a return', async () => {
  await state()
  await advance(6)
  as('t2_alice', postOf(7))
  assert.equal(await cardOf(), undefined)
  assert.equal(mem.hGet(WBK.user('t2_alice'), 'seen'), '7')
})

test('dismiss is rate limited', async () => {
  for (let i = 0; i < 10; i++) await dismiss(1)
  err(await dismiss(1), 429, 'rate_limited')
})

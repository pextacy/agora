// Feature tests: streak-repair. Pure helpers are unit-tested; the status and repair routes and
// the state hook run end to end through the real router (src/server/server.ts) with the
// in-memory Redis/Reddit mocks, against the real core streak hash and drachma-shop purse.
// The module is imported for its side-effect registration.
import '../src/server/features/streak-repair.ts'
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
  DK,
  emptyWallet,
  parseWallet,
} from '../src/server/features/drachma-shop.ts'
import {
  brokeRecently,
  nextRepairDay,
  parseReceipt,
  parseSnapshot,
  parseStreak,
  planRepair,
  SRK,
} from '../src/server/features/streak-repair.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  REPAIR_COOLDOWN_DAYS,
  REPAIR_PRICE,
  StreakRepairEndpoint,
  type StreakRepairRsp,
  type StreakRepairStatus,
} from '../src/shared/features/streak-repair.ts'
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

const ID = 'streak-repair'
const status = async () =>
  ok(await get<StreakRepairStatus>(StreakRepairEndpoint.Status))
const repair = (day: unknown) =>
  post<StreakRepairRsp | ErrorRsp>(StreakRepairEndpoint.Repair, {day})

function setStreak(
  userId: string,
  current: number,
  best: number,
  lastDay: number,
) {
  mem.hSet(K.streak(userId), {
    current: String(current),
    best: String(best),
    lastDay: String(lastDay),
  })
}
function setWallet(userId: string, balance: number) {
  mem.set(DK.wallet(userId), JSON.stringify({...emptyWallet(), balance}))
}
const balanceOf = (userId: string) =>
  parseWallet(mem.get(DK.wallet(userId))).balance
const streakOf = (userId: string) => parseStreak(mem.hGetAll(K.streak(userId)))

/** Moves to day 5 as alice on today's post. */
async function toDay5(): Promise<void> {
  await advance(4)
  as('t2_alice', postOf(5))
}

// ------------------------------------------------------------------ pure helpers

test('parseStreak / parseSnapshot / parseReceipt', () => {
  assert.equal(parseStreak(null), null)
  assert.equal(parseStreak({}), null)
  assert.equal(parseStreak({lastDay: '0', current: '3'}), null)
  assert.deepEqual(parseStreak({current: '3', best: '5', lastDay: '7'}), {
    current: 3,
    best: 5,
    lastDay: 7,
  })
  assert.equal(parseSnapshot(undefined), null)
  assert.equal(parseSnapshot('{x'), null)
  assert.equal(parseSnapshot('{"current":1}'), null)
  assert.deepEqual(parseSnapshot('{"current":2,"best":3,"lastDay":4}'), {
    current: 2,
    best: 3,
    lastDay: 4,
  })
  assert.equal(parseReceipt(null), null)
  assert.equal(parseReceipt('{"state":"odd"}'), null)
  assert.deepEqual(parseReceipt('{"state":"done","at":5,"paid":20}'), {
    state: 'done',
    at: 5,
    paid: 20,
  })
})

test('brokeRecently covers one or two missed days of a real streak', () => {
  const s = (current: number, lastDay: number) => ({
    current,
    best: current,
    lastDay,
  })
  assert.equal(brokeRecently(null, 10), false)
  assert.equal(brokeRecently(s(5, 9), 10), false) // alive
  assert.equal(brokeRecently(s(5, 10), 10), false) // played today
  assert.equal(brokeRecently(s(5, 8), 10), true)
  assert.equal(brokeRecently(s(5, 7), 10), true)
  assert.equal(brokeRecently(s(5, 6), 10), false) // past 48 hours
  assert.equal(brokeRecently(s(1, 8), 10), false) // not worth repairing
})

test('planRepair: before play, after play, nothing', () => {
  const before = planRepair({current: 6, best: 8, lastDay: 8}, null, 10)
  assert.deepEqual(before, {
    kind: 'before-play',
    next: {current: 6, best: 8, lastDay: 9},
    lost: 6,
    missedDays: [9],
  })
  const two = planRepair({current: 6, best: 6, lastDay: 7}, null, 10)
  assert.ok(two.kind === 'before-play')
  assert.deepEqual(two.missedDays, [8, 9])
  const afterPlay = planRepair(
    {current: 1, best: 6, lastDay: 10},
    {current: 6, best: 6, lastDay: 8},
    10,
  )
  assert.deepEqual(afterPlay, {
    kind: 'after-play',
    next: {current: 7, best: 7, lastDay: 10},
    lost: 6,
    missedDays: [9],
  })
  // After play without a snapshot, or with a stale one: nothing to do.
  assert.equal(
    planRepair({current: 1, best: 6, lastDay: 10}, null, 10).kind,
    'none',
  )
  assert.equal(
    planRepair(
      {current: 1, best: 6, lastDay: 10},
      {current: 6, best: 6, lastDay: 5},
      10,
    ).kind,
    'none',
  )
  assert.equal(planRepair(null, null, 10).kind, 'none')
  assert.equal(nextRepairDay(null), null)
  assert.equal(nextRepairDay(4), 4 + REPAIR_COOLDOWN_DAYS)
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: status says so, repair needs a login, no state extras', async () => {
  as(undefined)
  assert.equal((await status()).reason, 'logged-out')
  err(await repair(1), 401, 'login_required')
  assert.equal(xOf(await state()), undefined)
})

test('nothing to repair without a broken streak', async () => {
  const s = await status()
  assert.equal(s.reason, 'none')
  assert.equal(s.price, REPAIR_PRICE)
  err(await repair(1), 409, 'blocked')
  await play(1, 1)
  assert.equal((await status()).reason, 'none')
})

test('repair before playing: charges once, restores, survives retries', async () => {
  await toDay5()
  setStreak('t2_alice', 6, 6, 3)
  const offer = xOf<StreakRepairStatus>(await state())
  assert.ok(offer)
  assert.equal(offer.reason, 'ok')
  assert.equal(offer.lostStreak, 6)
  assert.deepEqual(offer.missedDays, [4])
  assert.equal(offer.currentDay, 5)

  // Not enough drachmas: refused, nothing changes, the claim is released.
  setWallet('t2_alice', 5)
  const poor = await repair(5)
  err(poor, 409, 'blocked')
  assert.match((poor.body as ErrorRsp).error, /15 more drachmas/)
  assert.equal(balanceOf('t2_alice'), 5)
  assert.equal(streakOf('t2_alice')?.lastDay, 3)
  assert.equal(mem.get(SRK.receipt('t2_alice', 5)), undefined)

  setWallet('t2_alice', 50)
  const done = ok(await repair(5))
  assert.deepEqual(done, {current: 6, best: 6, balance: 30, already: false})
  assert.deepEqual(streakOf('t2_alice'), {current: 6, best: 6, lastDay: 4})
  assert.equal(mem.ttls.get(K.streak('t2_alice')), userDataTtlSeconds)
  assert.equal(mem.hGet(SRK.user('t2_alice'), 'lastRepairDay'), '5')

  const again = ok(await repair(5))
  assert.equal(again.already, true)
  assert.equal(again.current, 6)
  assert.equal(balanceOf('t2_alice'), 30)
  assert.equal((await status()).reason, 'done')

  // Finishing today now continues the streak.
  const fin = await play(5, 1)
  assert.equal(fin.streak.current, 7)
})

test('a stale or malformed day is refused', async () => {
  await toDay5()
  setStreak('t2_alice', 6, 6, 3)
  setWallet('t2_alice', 50)
  for (const bad of [4, 6, '5', null, undefined]) {
    err(await repair(bad), 409, 'closed')
  }
  assert.equal(balanceOf('t2_alice'), 50)
})

test('two missed days can be repaired, three cannot', async () => {
  await toDay5()
  setWallet('t2_alice', 50)
  setStreak('t2_alice', 4, 4, 1)
  assert.equal((await status()).reason, 'none')
  setStreak('t2_alice', 4, 4, 2)
  const s = await status()
  assert.equal(s.reason, 'ok')
  assert.deepEqual(s.missedDays, [3, 4])
  assert.equal(ok(await repair(5)).current, 4)
})

test('one repair per cooldown window', async () => {
  await toDay5()
  setWallet('t2_alice', 100)
  setStreak('t2_alice', 6, 6, 3)
  mem.hSet(SRK.user('t2_alice'), {lastRepairDay: '2'})
  const s = await status()
  assert.equal(s.reason, 'cooldown')
  assert.equal(s.nextRepairDay, 2 + REPAIR_COOLDOWN_DAYS)
  const r = await repair(5)
  err(r, 409, 'blocked')
  assert.match((r.body as ErrorRsp).error, /day 32/)
  assert.equal(balanceOf('t2_alice'), 100)
})

test('a banked streak freeze takes precedence', async () => {
  await toDay5()
  setWallet('t2_alice', 50)
  setStreak('t2_alice', 6, 6, 3)
  mem.hSet('agora:f:streak-freeze:u:t2_alice', {freezes: '1'})
  assert.equal((await status()).reason, 'freeze')
  err(await repair(5), 409, 'blocked')
  assert.equal(balanceOf('t2_alice'), 50)
})

test("repair after today's finish restores the snapshotted streak", async () => {
  await toDay5()
  setWallet('t2_alice', 50)
  setStreak('t2_alice', 6, 6, 3)
  await state() // the offer is shown: streak snapshotted
  const fin = await play(5, 1)
  assert.equal(fin.streak.current, 1)
  const s = await status()
  assert.equal(s.reason, 'ok')
  assert.equal(s.lostStreak, 6)
  const done = ok(await repair(5))
  assert.equal(done.current, 7)
  assert.equal(done.best, 7)
  assert.deepEqual(streakOf('t2_alice'), {current: 7, best: 7, lastDay: 5})
})

test('concurrent repairs charge once', async () => {
  await toDay5()
  setWallet('t2_alice', 50)
  setStreak('t2_alice', 6, 6, 3)
  const out = await Promise.all([repair(5), repair(5), repair(5)])
  const fresh = out.filter(
    r => r.status === 200 && !(r.body as StreakRepairRsp).already,
  )
  assert.equal(fresh.length, 1)
  for (const r of out) {
    assert.ok(r.status === 200 || r.status === 409, JSON.stringify(r.body))
  }
  assert.equal(balanceOf('t2_alice'), 30)
  assert.deepEqual(streakOf('t2_alice'), {current: 6, best: 6, lastDay: 4})
})

test('repair is rate limited', async () => {
  for (let i = 0; i < 5; i++) await repair(1)
  err(await repair(1), 429, 'rate_limited')
})

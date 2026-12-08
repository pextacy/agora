// Feature tests: on-this-day. The public-board rule and the card entry builder are unit-tested;
// the card route runs end to end through the real router with the in-memory mocks, using boards
// saved directly for chosen days (seeded, removed tiles, missing and live boards).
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
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'
import '../src/server/features/on-this-day.ts'
import {type StoredBoard, saveBoard} from '../src/server/board.ts'
import {entryFor, READS_PER_MINUTE} from '../src/server/features/on-this-day.ts'
import {K} from '../src/server/keys.ts'
import {
  agoText,
  isBoardPublic,
  OnThisDayEndpoint,
  type OnThisDayRsp,
  toArchiveDay,
} from '../src/shared/features/on-this-day.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
/** Usernames getModerators reports as moderators. */
let mods: string[] = []
/** Subreddit setting values settings.get returns. */
let settingValues: Record<string, unknown> = {}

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
  stub(reddit, 'getModerators', () => ({
    all: async () => mods.map(username => ({username})),
  }))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => ({...settingValues}))
  stub(settings, 'get', async (name: string) => settingValues[name])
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
  mods = []
  settingValues = {}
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

/** A real (or seeded) stored board for `day` with labels in rank order. */
function mkBoard(
  day: number,
  prompt: string,
  labels: readonly string[],
  opts: {
    seeded?: boolean
    total?: number
    removed?: string[]
    shares?: number[]
  } = {},
): StoredBoard {
  const shares = opts.shares ?? labels.map((_, i) => Math.max(1, 30 - i * 4))
  return {
    day,
    prompt,
    seeded: opts.seeded ?? false,
    total: opts.total ?? 100,
    tiles: labels.map((label, i) => {
      const key = label.toLowerCase()
      return {
        key,
        label,
        count: shares[i] ?? 1,
        share: shares[i] ?? 1,
        aliases: [key],
      }
    }),
    removed: opts.removed ?? [],
  }
}

async function setDay(day: number): Promise<void> {
  await redis.set(K.currentDay, String(day))
}

const card = () => get<OnThisDayRsp | ErrorRsp>(OnThisDayEndpoint.Card)
const PIZZA = ['Pineapple', 'Anchovies', 'Olives', 'Mushrooms', 'Peppers']

// ------------------------------------------------------------------ pure helpers

test('isBoardPublic: never the live board or one still earning credit', () => {
  assert.equal(isBoardPublic(9, 10), false, 'live board')
  assert.equal(isBoardPublic(8, 10), false, 'yesterday, post still creditable')
  assert.equal(isBoardPublic(7, 10), true)
  assert.equal(isBoardPublic(0, 10), true)
  assert.equal(isBoardPublic(-1, 10), false)
  assert.equal(isBoardPublic(1.5, 10), false)
  assert.equal(isBoardPublic(0, 2), false)
})

test('agoText and toArchiveDay', () => {
  assert.equal(agoText(7), 'One week ago')
  assert.equal(agoText(30), '30 days ago')
  assert.equal(agoText(1), 'Yesterday')
  assert.deepEqual(
    toArchiveDay({
      day: 4,
      prompt: 'q',
      seeded: false,
      totalAnswers: 50,
      tileCount: 6,
    }),
    {
      day: 4,
      postDay: 5,
      prompt: 'q',
      seeded: false,
      totalAnswers: 50,
      tiles: 6,
      players: null,
      myScore: null,
      realStatus: 'none',
      postUrl: null,
      practiceOpen: true,
    },
  )
})

test('entryFor: top 3 visible tiles of a public real board only', () => {
  const b = mkBoard(33, 'Name a pizza topping', PIZZA, {removed: ['anchovies']})
  const e = entryFor(b, 7, 40)
  assert.ok(e)
  assert.equal(e.day, 33)
  assert.equal(e.tileCount, 4)
  assert.deepEqual(
    e.tiles.map(t => [t.rank, t.label]),
    [
      [1, 'Pineapple'],
      [2, 'Olives'],
      [3, 'Mushrooms'],
    ],
  )
  assert.equal(entryFor(null, 7, 40), null)
  assert.equal(entryFor({...b, seeded: true}, 7, 40), null)
  assert.equal(entryFor(b, 7, 34), null, 'not public yet')
  assert.equal(
    entryFor({...b, removed: PIZZA.map(l => l.toLowerCase())}, 7, 40),
    null,
  )
})

// ------------------------------------------------------------------ route

test('card: boards from 7 and 30 days ago', async () => {
  await setDay(40)
  await saveBoard(mkBoard(33, 'Name a pizza topping', PIZZA, {total: 321}))
  await saveBoard(
    mkBoard(10, 'Name a snack', ['Chips', 'Popcorn', 'Nuts', 'Fruit']),
  )
  const r = ok(await card())
  assert.equal(r.subreddit, 'testsub')
  assert.deepEqual(
    r.entries.map(e => [e.ago, e.day, e.prompt, e.totalAnswers]),
    [
      [7, 33, 'Name a pizza topping', 321],
      [30, 10, 'Name a snack', 100],
    ],
  )
  assert.equal(r.entries[0]?.tiles.length, 3)
  assert.equal(r.entries[0]?.tiles[0]?.share, 30)
})

test('card: seeded and missing boards are skipped; removed tiles never show', async () => {
  await setDay(40)
  await saveBoard(mkBoard(33, 'Seeded', PIZZA, {seeded: true}))
  await saveBoard(
    mkBoard(10, 'Name a snack', ['Chips', 'Popcorn', 'Nuts'], {
      removed: ['chips'],
    }),
  )
  const r = ok(await card())
  assert.equal(r.entries.length, 1)
  assert.equal(r.entries[0]?.ago, 30)
  assert.deepEqual(
    r.entries[0]?.tiles.map(t => t.label),
    ['Popcorn', 'Nuts'],
  )
})

test('card: a young subreddit has nothing yet; logged-out players can read it', async () => {
  as(undefined)
  assert.deepEqual(ok(await card()).entries, [])
  await setDay(5)
  assert.deepEqual(ok(await card()).entries, [])
})

test('card: rate limited per user', async () => {
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await card())
  err(await card(), 429, 'rate_limited')
})

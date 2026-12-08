// Feature tests: tile-breakdown. Pure helpers are unit-tested; the rollover capture and the route
// run end to end through the real router (src/server/server.ts) with the in-memory mocks. The
// feature module is imported for its side-effect registration (the registry index does not list
// it yet).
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
import '../src/server/features/tile-breakdown.ts'
import type {Cluster} from '../src/cluster/types.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, removeTile, type StoredBoard} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  BREAKDOWN_READS_PER_MINUTE,
  buildBreakdown,
  buildView,
  foldSpelling,
  parseBreakdown,
  TBK,
} from '../src/server/features/tile-breakdown.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
} from '../src/shared/api.ts'
import {
  spellingsLabel,
  TileBreakdownEndpoint,
  type TileBreakdownRsp,
} from '../src/shared/features/tile-breakdown.ts'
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

const answer = (text: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: text})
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

/** Answers on post 1 from `crowd` (userId, text), then rolls the day over to post 2. */
async function answerAndRoll(
  crowd: readonly [string, string][],
): Promise<void> {
  for (const [u, text] of crowd) {
    as(u, 't3_post1')
    ok(await answer(text))
  }
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
}

const route = () =>
  get<TileBreakdownRsp | ErrorRsp>(TileBreakdownEndpoint.Board)

const many = (prefix: string, n: number, text: string): [string, string][] =>
  Array.from({length: n}, (_, i) => [`t2_${prefix}${i}`, text])

/** 23 answers: Coffee in three spellings (one typed by a single player), Tea, Water, Juice. */
const CROWD: [string, string][] = [
  ...many('a', 6, 'Coffee'),
  ...many('b', 2, 'coffee'),
  ...many('c', 2, 'Coffees'),
  ['t2_d0', 'Coffee pot'],
  ...many('t', 6, 'Tea'),
  ...many('w', 4, 'Water'),
  ...many('j', 2, 'Juice'),
]

// ------------------------------------------------------------------ fixtures

function board(over: Partial<StoredBoard> = {}): StoredBoard {
  return {
    day: 1,
    prompt: 'Best drink?',
    seeded: false,
    total: 20,
    tiles: [
      {
        key: 'coffee',
        label: 'Coffee',
        count: 12,
        share: 60,
        aliases: ['coffee'],
      },
      {key: 'tea', label: 'Tea', count: 8, share: 40, aliases: ['tea']},
    ],
    removed: [],
    ...over,
  }
}

const ranked: Cluster[] = [
  {key: 'coffee', label: 'Coffee', count: 12, variants: {coffee: 12}},
  {key: 'tea', label: 'Tea', count: 8, variants: {tea: 8}},
  {key: 'juice', label: 'Juice', count: 2, variants: {juice: 2}},
]

// ------------------------------------------------------------------ pure helpers

test('foldSpelling folds case and spacing', () => {
  assert.equal(foldSpelling('Car  Keys'), 'car keys')
  assert.equal(foldSpelling(' TEA '), 'tea')
})

test('spellingsLabel', () => {
  assert.equal(spellingsLabel(1), '1 spelling')
  assert.equal(spellingsLabel(3), '3 spellings')
})

test('buildBreakdown groups answers by tile and spelling', () => {
  const answers: Record<string, string> = {
    u1: 'Coffee',
    u2: 'coffee',
    u3: 'COFFEE',
    u4: 'Coffees',
    u5: 'Coffees',
    u6: 'Tea',
    u7: 'Juice',
    u8: 'my email is a@b.com',
  }
  const b = buildBreakdown(board(), ranked, answers)
  assert.equal(b.v, 1)
  const coffee = b.tiles.coffee
  assert.ok(coffee)
  assert.equal(coffee.t, 5)
  assert.equal(coffee.d, 2)
  // "Coffee", "coffee", "COFFEE" fold to one spelling; shown in a display-cleaned form.
  assert.deepEqual(coffee.s, [
    ['Coffee', 3],
    ['Coffees', 2],
  ])
  assert.deepEqual(b.tiles.tea, {t: 1, d: 1, s: [['Tea', 1]]})
  // Juice is ranked but not on the board; junk never matches.
  assert.equal(b.tiles.juice, undefined)
  assert.equal(Object.keys(b.tiles).length, 2)
})

test('parseBreakdown rejects junk', () => {
  assert.equal(parseBreakdown(null), null)
  assert.equal(parseBreakdown('{bad'), null)
  assert.equal(parseBreakdown('null'), null)
  assert.equal(parseBreakdown(JSON.stringify({v: 2, tiles: {}})), null)
  assert.equal(parseBreakdown(JSON.stringify({v: 1})), null)
  assert.deepEqual(parseBreakdown(JSON.stringify({v: 1, tiles: {}})), {
    v: 1,
    tiles: {},
  })
})

test('buildView: min count, top list, removed tiles, filter', () => {
  const stored = {
    v: 1 as const,
    tiles: {
      coffee: {
        t: 30,
        d: 14,
        s: [
          ['Coffee', 10],
          ['Bad word', 5],
          ...Array.from(
            {length: 11},
            (_, i) => [`Coffee ${i}`, 2] as [string, number],
          ),
          ['Cofee', 1],
        ] as [string, number][],
      },
      tea: {t: 8, d: 1, s: [['Tea', 8]] as [string, number][]},
    },
  }
  const v = buildView(board(), stored, t => t !== 'Bad word')
  assert.equal(v.available, true)
  assert.equal(v.boardDay, 1)
  const c = v.tiles[0]
  assert.ok(c)
  assert.equal(c.rank, 1)
  assert.equal(c.spellings.length, 10)
  assert.equal(c.spellings[0]?.text, 'Coffee')
  assert.ok(!c.spellings.some(s => s.text === 'Bad word' || s.text === 'Cofee'))
  assert.equal(c.others, 30 - 10 - 9 * 2)
  assert.equal(c.distinct, 14)

  // A removed tile disappears and the next tile takes its rank.
  const hidden = buildView(board({removed: ['coffee']}), stored, () => true)
  assert.equal(hidden.tiles.length, 1)
  assert.deepEqual(hidden.tiles[0], {
    rank: 1,
    label: 'Tea',
    total: 8,
    distinct: 1,
    spellings: [{text: 'Tea', count: 8}],
    others: 0,
  })

  const none = buildView(board(), null, () => true)
  assert.deepEqual(none, {boardDay: 1, available: false, tiles: []})
  // A tile with no record reads as empty, not as an error.
  const partial = buildView(board(), {v: 1, tiles: {}}, () => true)
  assert.equal(partial.tiles[0]?.total, 0)
})

// ------------------------------------------------------------------ end to end

test('rollover captures spellings; route needs a finished game', async () => {
  await answerAndRoll(CROWD)
  const b = await getBoard(1)
  assert.ok(b)
  assert.equal(b.seeded, false)
  const key = TBK.board(1)
  assert.ok(mem.get(key))
  assert.ok(mem.expiresAt.has(key), 'breakdown has a TTL')
  assert.ok(
    (mem.expiresAt.get(key) ?? 0) <= Date.now() + userDataTtlSeconds * 1000,
  )

  as('t2_alice', 't3_post2')
  err(await route(), 409, 'closed')
  as(undefined, 't3_post2')
  err(await route(), 401, 'login_required')

  as('t2_alice', 't3_post2')
  await play([])
  const out = ok(await route()).breakdown
  assert.equal(out.available, true)
  const coffee = out.tiles.find(t => t.label === 'Coffee')
  assert.ok(coffee, JSON.stringify(out))
  assert.equal(coffee.rank, 1)
  assert.deepEqual(coffee.spellings, [
    {text: 'Coffee', count: 8},
    {text: 'Coffees', count: 2},
  ])
  // The single "Coffee pot" (if grouped here) is counted but never listed.
  assert.equal(coffee.total - coffee.others, 10)
  const tea = out.tiles.find(t => t.label === 'Tea')
  assert.deepEqual(tea?.spellings, [{text: 'Tea', count: 6}])
})

test('a tile hidden by moderators is left out', async () => {
  await answerAndRoll(CROWD)
  const b = await getBoard(1)
  const coffee = b?.tiles.find(t => t.label === 'Coffee')
  assert.ok(coffee)
  await removeTile(1, coffee.key)
  as('t2_alice', 't3_post2')
  await play([])
  const out = ok(await route()).breakdown
  assert.ok(!out.tiles.some(t => t.label === 'Coffee'))
  assert.equal(out.tiles[0]?.rank, 1)
})

test('seeded board: nothing captured, route says unavailable', async () => {
  as('t2_alice', 't3_post1')
  ok(await answer('Coffee'))
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  assert.equal(mem.get(TBK.board(1)), undefined)
  as('t2_alice', 't3_post2')
  await play([])
  const out = ok(await route()).breakdown
  assert.equal(out.available, false)
  assert.deepEqual(out.tiles, [])
})

test('route is rate limited', async () => {
  await answerAndRoll(CROWD)
  as('t2_alice', 't3_post2')
  await play([])
  for (let i = 0; i < BREAKDOWN_READS_PER_MINUTE; i++) ok(await route())
  err(await route(), 429, 'rate_limited')
})

test('no board yet', async () => {
  mem.del('agora:day:0:board')
  as('t2_alice', 't3_post1')
  err(await route(), 404, 'no_board')
})

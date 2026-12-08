// Feature tests: board-difficulty. Pure helpers are unit-tested; the finish counters, state extras
// and the days route run end to end through the real router (src/server/server.ts) with the
// in-memory mocks on the seeded prologue board. The feature module is imported for its
// side-effect registration.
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
import '../src/server/features/board-difficulty.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {prompts} from '../src/server/config.ts'
import {
  BDK,
  DIFFICULTY_READS_PER_MINUTE,
  maxScore,
  parseCounts,
  parseDays,
  rate,
  scorePermille,
} from '../src/server/features/board-difficulty.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  BOARD_DIFFICULTY_MAX_DAYS,
  BOARD_DIFFICULTY_MIN_FINISHES,
  type BoardDifficultyDaysRsp,
  BoardDifficultyEndpoint,
  type BoardDifficultyExtras,
  DIFFICULTY_LABELS,
  levelFor,
} from '../src/shared/features/board-difficulty.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'board-difficulty'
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

const state = async () => ok(await get<StateRsp>(Endpoint.State))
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

const days = (q: string) =>
  get<BoardDifficultyDaysRsp | ErrorRsp>(`${BoardDifficultyEndpoint.Days}${q}`)
const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as BoardDifficultyExtras | undefined
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

function board(over: Partial<StoredBoard> = {}): StoredBoard {
  return {
    day: 1,
    prompt: 'p',
    seeded: false,
    total: 100,
    tiles: [
      {key: 'a', label: 'A', count: 50, share: 50, aliases: ['a']},
      {key: 'b', label: 'B', count: 30, share: 30, aliases: ['b']},
    ],
    removed: [],
    ...over,
  }
}

const scored = (score: number) => ({score}) as GuessView

// ------------------------------------------------------------------ pure helpers

test('levelFor thresholds and clamping', () => {
  assert.equal(levelFor(1, 1), 'easy')
  assert.equal(levelFor(0.8, 0.5), 'easy')
  assert.equal(levelFor(0.7, 0.1), 'medium')
  assert.equal(levelFor(0.45, 0.05), 'hard')
  assert.equal(levelFor(0.2, 0), 'brutal')
  assert.equal(levelFor(Number.NaN, -1), 'brutal')
  assert.equal(levelFor(5, 5), 'easy')
  for (const l of Object.values(DIFFICULTY_LABELS)) assert.ok(!l.includes('!'))
})

test('maxScore / scorePermille skip removed tiles', () => {
  assert.equal(maxScore(board()), 80)
  assert.equal(maxScore(board({removed: ['a']})), 30)
  assert.equal(scorePermille(board(), scored(40)), 500)
  assert.equal(scorePermille(board(), scored(200)), 1000)
  assert.equal(scorePermille(board(), scored(0)), 0)
  assert.equal(scorePermille(board({tiles: []}), scored(10)), 0)
})

test('parseCounts clamps junk', () => {
  assert.deepEqual(parseCounts(undefined), {n: 0, w: 0, p: 0})
  assert.deepEqual(parseCounts({n: '2', w: '9', p: '99999'}), {
    n: 2,
    w: 2,
    p: 2000,
  })
  assert.deepEqual(parseCounts({n: 'x', w: '-1'}), {n: 0, w: 0, p: 0})
})

test('rate hides the level below the threshold', () => {
  assert.deepEqual(rate(3, {n: 0, w: 0, p: 0}), {
    day: 3,
    level: null,
    finishers: 0,
    avgPct: null,
    winRate: null,
  })
  const few = rate(3, {n: 2, w: 1, p: 1600})
  assert.equal(few.level, null)
  assert.equal(few.avgPct, 80)
  assert.equal(few.winRate, 50)
  assert.equal(rate(3, {n: 10, w: 5, p: 8000}).level, 'easy')
  assert.equal(rate(3, {n: 10, w: 0, p: 2000}).level, 'brutal')
  assert.equal(rate(3, {n: 2, w: 1, p: 1600}, 2).level, 'easy')
})

test('parseDays validates input', () => {
  assert.equal(parseDays(null, 10), null)
  assert.equal(parseDays('', 10), null)
  assert.equal(parseDays('a,b', 10), null)
  assert.equal(parseDays('1.5', 10), null)
  assert.equal(parseDays('-1', 10), null)
  assert.deepEqual(parseDays('3, 4,4,0,99', 10), [3, 4])
  const tooMany = Array.from(
    {length: BOARD_DIFFICULTY_MAX_DAYS + 1},
    (_, i) => i + 1,
  )
  assert.equal(parseDays(tooMany.join(','), 100), null)
})

// ------------------------------------------------------------------ end to end

test('finishes build the rating; the chip appears at the threshold', async () => {
  // Before anyone finished: extras present (no tile data), no level.
  const first = xOf(await state())
  assert.ok(first)
  assert.equal(first.level, null)
  assert.equal(first.finishers, 0)
  assert.equal(first.needed, BOARD_DIFFICULTY_MIN_FINISHES)

  // Every player finds the top two answers and nothing else.
  for (let i = 0; i < BOARD_DIFFICULTY_MIN_FINISHES - 1; i++) {
    as(`t2_p${i}`)
    const last = await play(labels.slice(0, 2))
    assert.equal(xOf(last)?.finishers, i + 1)
    assert.equal(xOf(last)?.level, null)
  }
  as('t2_last')
  const last = await play(labels.slice(0, 2))
  const x = xOf(last)
  assert.ok(x)
  assert.equal(x.finishers, BOARD_DIFFICULTY_MIN_FINISHES)
  assert.equal(x.needed, 0)
  assert.equal(x.winRate, 0)
  assert.ok(x.level !== null)
  assert.ok(x.avgPct !== null && x.avgPct > 0 && x.avgPct < 100)

  // A logged-out viewer before playing sees the same chip.
  as(undefined)
  assert.deepEqual(xOf(await state()), x)
  assert.ok(mem.expiresAt.has(BDK.stats(1)))
})

test('a win counts toward the win rate', async () => {
  const last = await play(labels)
  assert.equal(last.state.status, 'won')
  const x = xOf(last)
  assert.equal(x?.winRate, 100)
  assert.equal(x?.avgPct, 100)
})

test('days route for the archive', async () => {
  await play(labels.slice(0, 1))
  const out = ok(await days('?days=1'))
  assert.equal(out.days.length, 1)
  assert.equal(out.days[0]?.day, 1)
  assert.equal(out.days[0]?.finishers, 1)
  assert.equal(out.days[0]?.level, null)
  // Future days are dropped, bad input is refused.
  assert.deepEqual(ok(await days('?days=1,50')).days.length, 1)
  err(await days(''), 400, 'not_found')
  err(await days('?days=x'), 400, 'not_found')
  // Logged out is fine (no user data).
  as(undefined)
  ok(await days('?days=1'))
})

test('days route is rate limited', async () => {
  for (let i = 0; i < DIFFICULTY_READS_PER_MINUTE; i++)
    ok(await days('?days=1'))
  err(await days('?days=1'), 429, 'rate_limited')
})

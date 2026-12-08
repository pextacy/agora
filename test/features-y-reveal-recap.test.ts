// Feature tests: reveal-recap. The pure recap builder, then the route end to end through the real
// router (src/server/server.ts) with the in-memory Redis/Reddit mocks: real guesses are played,
// then the recap must list them in order with the tile each hit found.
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
import '../src/server/features/reveal-recap.ts'
import {
  getBoard,
  type StoredBoard,
  saveBoard,
  withTilesRemoved,
} from '../src/server/board.ts'
import {prompts} from '../src/server/config.ts'
import {
  buildRecap,
  RECAP_READS_PER_MINUTE,
} from '../src/server/features/reveal-recap.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type GuessRsp} from '../src/shared/api.ts'
import {
  gridOf,
  RECAP_MAX_STEPS,
  type RecapStep,
  RevealRecapEndpoint,
  type RevealRecapRsp,
  stepText,
} from '../src/shared/features/reveal-recap.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
/** Moderators (lowercase usernames) for the stubbed reddit.getModerators. */
const mods = new Set<string>()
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
  stub(reddit, 'getModerators', (opts: {username?: string}) => ({
    all: async () =>
      opts.username && mods.has(opts.username.toLowerCase())
        ? [{username: opts.username}]
        : [],
  }))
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
  mods.clear()
  mods.add('name_t2_mod')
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
const recapRoute = () =>
  get<RevealRecapRsp | ErrorRsp>(RevealRecapEndpoint.Recap)
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const label = (i: number) => labels[i] ?? ''
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']

const board3: StoredBoard = {
  day: 0,
  prompt: 'p',
  seeded: true,
  total: 10,
  tiles: [
    {key: 'a', label: 'A', count: 5, share: 50, aliases: ['a']},
    {key: 'b', label: 'B', count: 3, share: 30, aliases: ['b']},
    {key: 'c', label: 'C', count: 2, share: 20, aliases: ['c']},
  ],
  removed: [],
}

// ------------------------------------------------------------------ pure helpers

test('buildRecap walks hits and misses in order with running points and strikes', () => {
  const {steps, missed} = buildRecap(board3, {
    found: ['b', 'a'],
    misses: ['zz', 'yy'],
    history: ['miss', 'hit', 'miss', 'hit'],
  })
  assert.deepEqual(
    steps.map(s => [
      s.n,
      s.outcome,
      s.guess,
      s.rank,
      s.label,
      s.points,
      s.strikes,
    ]),
    [
      [1, 'miss', 'zz', null, null, 0, 1],
      [2, 'hit', null, 2, 'B', 30, 1],
      [3, 'miss', 'yy', null, null, 30, 2],
      [4, 'hit', null, 1, 'A', 80, 2],
    ],
  )
  assert.deepEqual(missed, [{rank: 3, label: 'C', share: 20}])
  assert.equal(gridOf(steps), '🟥🟩🟥🟩')
})

test('buildRecap hides the label of a tile removed later but keeps its points', () => {
  const b = withTilesRemoved(board3, ['a'])
  const {steps, missed} = buildRecap(b, {
    found: ['a', 'c'],
    misses: [],
    history: ['hit', 'hit'],
  })
  assert.equal(steps[0]?.label, null)
  assert.equal(steps[0]?.rank, null)
  assert.equal(steps[0]?.share, 50)
  // Ranks follow the visible board: C is now #2.
  assert.equal(steps[1]?.rank, 2)
  assert.equal(steps[1]?.points, 70)
  assert.deepEqual(missed, [{rank: 1, label: 'B', share: 30}])
})

test('buildRecap tolerates malformed guesses and caps the steps', () => {
  const r = buildRecap(board3, {
    found: [],
    misses: [],
    history: ['hit', 'miss'],
  } as never)
  assert.equal(r.steps[0]?.label, null)
  assert.equal(r.steps[0]?.share, 0)
  assert.equal(r.steps[1]?.guess, null)
  const long = buildRecap(board3, {
    found: [],
    misses: Array(100).fill('x'),
    history: Array(100).fill('miss'),
  })
  assert.equal(long.steps.length, RECAP_MAX_STEPS)
  const junk = buildRecap(board3, {
    found: 'x',
    misses: 1,
    history: null,
  } as never)
  assert.equal(junk.steps.length, 0)
  assert.equal(junk.missed.length, 3)
})

test('stepText reads plainly', () => {
  const base: RecapStep = {
    n: 1,
    outcome: 'hit',
    guess: null,
    rank: 2,
    label: 'Keys',
    share: 14,
    points: 14,
    strikes: 0,
  }
  assert.equal(stepText(base), 'Found #2 Keys, +14 points.')
  assert.equal(
    stepText({...base, label: null, rank: null}),
    'Hit an answer moderators later removed, +14 points.',
  )
  assert.equal(
    stepText({...base, outcome: 'miss', guess: 'wallet', strikes: 1}),
    '“wallet” missed. Strike 1.',
  )
  assert.equal(
    stepText({...base, outcome: 'miss', guess: null, strikes: 2}),
    'A guess missed. Strike 2.',
  )
  for (const s of [stepText(base)]) assert.ok(!s.includes('—'))
})

// ------------------------------------------------------------------ route

test('the recap lists your own guesses in order once the game is over', async () => {
  ok(await guess(JUNK[0] ?? ''))
  ok(await guess(label(1)))
  // Still playing: no spoilers.
  err(await recapRoute(), 409, 'closed')
  ok(await guess(label(0)))
  let last: GuessRsp | undefined
  for (const j of JUNK.slice(1)) {
    last = ok(await guess(j))
    if (last.state.status !== 'playing') break
  }
  assert.equal(last?.state.status, 'lost')
  const r = ok(await recapRoute())
  assert.equal(r.status, 'lost')
  assert.equal(r.postDay, 1)
  assert.equal(r.steps.length, last?.state.history.length)
  assert.equal(
    gridOf(r.steps),
    last?.state.history.map(h => (h === 'hit' ? '🟩' : '🟥')).join(''),
  )
  assert.equal(r.steps[0]?.guess, JUNK[0])
  assert.equal(r.steps[1]?.label, label(1))
  assert.equal(r.steps[1]?.rank, 2)
  assert.equal(r.steps[2]?.label, label(0))
  assert.equal(r.steps.at(-1)?.points, last?.state.score)
  assert.equal(r.steps.at(-1)?.strikes, r.strikesMax)
  assert.equal(r.missed.length, (last?.state.tiles.length ?? 0) - 2)
})

test("another player's recap is never returned", async () => {
  as('t2_alice')
  ok(await guess(label(0)))
  for (const j of JUNK) {
    const g = ok(await guess(j))
    if (g.state.status !== 'playing') break
  }
  as('t2_bob')
  err(await recapRoute(), 409, 'closed')
})

test('recap needs a login, a board, and is rate limited', async () => {
  as(undefined)
  err(await recapRoute(), 401, 'login_required')
  as('t2_alice')
  const board = await getBoard(0)
  assert.ok(board)
  mem.del(K.board(0))
  err(await recapRoute(), 404, 'no_board')
  await saveBoard(board)
  as('t2_carol')
  for (let i = 0; i < RECAP_READS_PER_MINUTE; i++) {
    err(await recapRoute(), 409, 'closed')
  }
  err(await recapRoute(), 429, 'rate_limited')
})

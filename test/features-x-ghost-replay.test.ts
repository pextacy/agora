// Feature tests: ghost-replay. Pure helpers are unit-tested; the route and hooks are exercised
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration (the registry index does not
// list it yet). Redis/reddit calls the shared mock lacks are patched locally and restored after.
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
import '../src/server/features/ghost-replay.ts'
import {
  getBoard,
  type StoredBoard,
  saveBoard,
  withTilesRemoved,
} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildSteps,
  GK,
  parseRun,
  pickTop,
  REPLAYS_PER_MINUTE,
  type StoredRun,
  TOP_CANDIDATES,
  toRunView,
} from '../src/server/features/ghost-replay.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  GHOST_MAX_STEPS,
  GhostReplayEndpoint,
  type GhostReplayExtras,
  type GhostReplayRsp,
} from '../src/shared/features/ghost-replay.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'ghost-replay'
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
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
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
const replay = () => get<GhostReplayRsp | ErrorRsp>(GhostReplayEndpoint.Top)

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const L = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const label = (i: number) => L[i] ?? ''

/** Plays `moves` in order, then misses until the game ends; returns the last response. */
async function play(moves: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const m of moves) last = ok(await guess(m))
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as GhostReplayExtras | undefined

const board3: StoredBoard = {
  day: 0,
  prompt: 'p',
  seeded: true,
  total: 100,
  tiles: [
    {key: 'a', label: 'A', count: 50, share: 50, aliases: ['a']},
    {key: 'b', label: 'B', count: 30, share: 30, aliases: ['b']},
    {key: 'c', label: 'C', count: 20, share: 20, aliases: ['c']},
  ],
  removed: [],
}

function run(partial: Partial<StoredRun> = {}): StoredRun {
  return {
    v: 1,
    username: 'u',
    score: 10,
    status: 'lost',
    strikesMax: 3,
    finishedAt: 1000,
    steps: [],
    ...partial,
  }
}

// ------------------------------------------------------------------ pure helpers

test('buildSteps pairs hits with found order and makes timings relative', () => {
  const steps = buildSteps(
    {found: ['b', 'a'], history: ['miss', 'hit', 'miss', 'hit']},
    {'1': '5000', '2': '6500', '4': '9000'},
  )
  assert.deepEqual(steps, [
    {k: null, t: 0},
    {k: 'b', t: 1500},
    {k: null, t: null},
    {k: 'a', t: 4000},
  ])
})

test('buildSteps: base is the earliest recorded time, offsets never decrease', () => {
  const steps = buildSteps(
    {found: ['a'], history: ['miss', 'hit', 'miss']},
    {'2': '2000', '3': '1500', '9': '1'},
  )
  assert.deepEqual(
    steps.map(s => s.t),
    [null, 500, 500],
  )
})

test('buildSteps survives missing/garbage data and caps the length', () => {
  assert.deepEqual(buildSteps({found: [], history: []}, {}), [])
  assert.deepEqual(
    buildSteps({found: [], history: ['hit', 'miss']}, {'1': 'x', '2': '-5'}),
    [
      {k: '', t: null},
      {k: null, t: null},
    ],
  )
  const long = buildSteps(
    {found: [], history: Array.from({length: 200}, () => 'miss' as const)},
    {},
  )
  assert.equal(long.length, GHOST_MAX_STEPS)
  assert.deepEqual(
    buildSteps(
      {found: null, history: null} as unknown as {
        found: string[]
        history: ('hit' | 'miss')[]
      },
      {},
    ),
    [],
  )
})

test('parseRun validates shape and normalises fields', () => {
  assert.equal(parseRun(null), null)
  assert.equal(parseRun('nope'), null)
  assert.equal(parseRun('null'), null)
  assert.equal(parseRun('{"steps":[]}'), null, 'no score')
  assert.equal(
    parseRun(JSON.stringify({...run(), status: 'playing'})),
    null,
    'unfinished',
  )
  assert.equal(
    parseRun(JSON.stringify({...run(), steps: [{k: 5, t: 0}]})),
    null,
    'bad key',
  )
  const r = parseRun(
    JSON.stringify({
      ...run({
        steps: [
          {k: 'a', t: 0},
          {k: null, t: 'x' as unknown as number},
        ],
      }),
      username: '',
      strikesMax: 99,
      finishedAt: 'later',
    }),
  )
  assert.ok(r)
  assert.equal(r.username, null)
  assert.equal(r.strikesMax, 10)
  assert.equal(r.finishedAt, 0)
  assert.deepEqual(r.steps, [
    {k: 'a', t: 0},
    {k: null, t: null},
  ])
  const capped = parseRun(
    JSON.stringify(
      run({steps: Array.from({length: 100}, () => ({k: null, t: 1}))}),
    ),
  )
  assert.equal(capped?.steps.length, GHOST_MAX_STEPS)
})

test('toRunView resolves ranks against visible tiles and hides removed ones', () => {
  const b = withTilesRemoved(board3, ['a'])
  const v = toRunView(
    b,
    run({
      steps: [
        {k: 'a', t: 0},
        {k: 'c', t: 1200},
        {k: null, t: 3000},
        {k: '', t: null},
      ],
    }),
    false,
  )
  assert.deepEqual(
    v.steps.map(s => [s.n, s.outcome, s.rank, s.label, s.share, s.t]),
    [
      [1, 'hit', null, null, null, 0],
      [2, 'hit', 2, 'C', 20, 1200],
      [3, 'miss', null, null, null, 3000],
      [4, 'hit', null, null, null, null],
    ],
  )
  assert.equal(v.durationMs, 3000)
  assert.equal(v.isYou, false)
  const single = toRunView(board3, run({steps: [{k: 'a', t: 0}]}), true)
  assert.equal(single.durationMs, null, 'one timed step has no duration')
  assert.equal(single.isYou, true)
})

test('pickTop: best score, earliest finisher on ties, skips unrecorded runs', () => {
  assert.equal(pickTop([]), null)
  assert.equal(pickTop([{userId: 'x', score: 99, run: null}]), null)
  const top = pickTop([
    {userId: 'x', score: 99, run: null},
    {userId: 'late', score: 50, run: run({finishedAt: 2000})},
    {userId: 'early', score: 50, run: run({finishedAt: 1000})},
    {userId: 'low', score: 10, run: run({finishedAt: 1})},
  ])
  assert.equal(top?.userId, 'early')
  assert.equal(top?.score, 50)
})

test('keys are namespaced', () => {
  assert.ok(GK.times(1, 'u').startsWith('agora:f:ghost-replay:'))
  assert.ok(GK.runs(1).startsWith('agora:f:ghost-replay:'))
  assert.ok(GK.rate('u', 1).startsWith('agora:f:ghost-replay:'))
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 and no extras', async () => {
  as(undefined)
  err(await replay(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('no replay (and no spoilers) before the viewer finished', async () => {
  err(await replay(), 409, 'closed')
  const g = ok(await guess(label(0)))
  assert.equal(g.state.status, 'playing')
  assert.equal(xOf(g), undefined)
  assert.equal(xOf(await state()), undefined)
  err(await replay(), 409, 'closed')
  // Timing of the counted guess was recorded with a TTL.
  const times = mem.hGetAll(GK.times(1, 't2_alice'))
  assert.deepEqual(Object.keys(times), ['1'])
  assert.equal(mem.ttls.get(GK.times(1, 't2_alice')), userDataTtlSeconds)
})

test('repeats and invalid guesses are not steps', async () => {
  ok(await guess(label(0)))
  ok(await guess(label(0)))
  ok(await guess('!!!'))
  assert.deepEqual(Object.keys(mem.hGetAll(GK.times(1, 't2_alice'))), ['1'])
})

test('finishing records the run and replays it to the finisher', async () => {
  const last = await play([JUNK[4] ?? '', label(1), label(0)])
  const x = xOf(last)
  assert.ok(x, 'finish hook carries the extras')
  assert.equal(x.available, true)
  assert.equal(x.isYou, true)
  assert.equal(x.username, 'name_t2_alice')
  assert.equal(x.score, last.finalScore)
  assert.equal(x.steps, 5, 'miss, hit, hit, miss, miss')

  const r = ok(await replay())
  assert.equal(r.postDay, 1)
  assert.equal(r.tiles.length, last.state.tiles.length)
  assert.equal(r.tiles[0]?.label, label(0))
  assert.ok(r.ghost)
  assert.equal(r.ghost.isYou, true)
  assert.equal(r.ghost.status, 'lost')
  assert.equal(r.ghost.strikesMax, 3)
  assert.deepEqual(
    r.ghost.steps.map(s => [s.outcome, s.rank, s.label]),
    [
      ['miss', null, null],
      ['hit', 2, label(1)],
      ['hit', 1, label(0)],
      ['miss', null, null],
      ['miss', null, null],
    ],
  )
  const ts = r.ghost.steps.map(s => s.t)
  assert.equal(ts[0], 0)
  for (const [i, t] of ts.entries()) {
    assert.equal(typeof t, 'number', `step ${i + 1} timed`)
    if (i > 0) assert.ok((t ?? 0) >= (ts[i - 1] ?? 0))
  }
  assert.deepEqual(r.you, r.ghost)

  // The per-guess timing hash is folded into the run and cleared; the run has a TTL.
  assert.equal(mem.exists(GK.times(1, 't2_alice')), 0)
  assert.equal(mem.ttls.get(GK.runs(1)), userDataTtlSeconds)
  // Misses are stored as outcomes only, never as typed text.
  const raw = mem.hGet(GK.runs(1), 't2_alice') ?? ''
  for (const j of JUNK) assert.ok(!raw.includes(j), j)

  // State carries the same card data.
  const s = xOf(await state())
  assert.deepEqual(s, x)
})

test('a later finisher sees the top scorer, plus their own run', async () => {
  as('t2_bob')
  await play([label(0), label(1), label(2)])
  as('t2_carol')
  // Same score as bob, finished later: bob stays on top.
  await play([label(1), label(2), label(0)])
  as('t2_alice')
  const mine = await play([label(3)])
  const x = xOf(mine)
  assert.ok(x)
  assert.equal(x.isYou, false)
  assert.equal(x.username, 'name_t2_bob')
  assert.equal(x.steps, 6)

  const r = ok(await replay())
  assert.ok(r.ghost && r.you)
  assert.equal(r.ghost.isYou, false)
  assert.equal(r.ghost.username, 'name_t2_bob')
  assert.deepEqual(
    r.ghost.steps.map(s => s.rank),
    [1, 2, 3, null, null, null],
  )
  assert.equal(r.you.isYou, true)
  assert.deepEqual(
    r.you.steps.map(s => s.rank),
    [4, null, null, null],
  )
  assert.ok(r.ghost.score > r.you.score)
  assert.equal(r.you.score, mine.finalScore)
})

test('scores come from the leaderboard, not the stored run', async () => {
  as('t2_bob')
  await play([label(0)])
  as('t2_alice')
  await play([label(1)])
  // A tampered run cannot lift itself to the top.
  const raw = mem.hGet(GK.runs(1), 't2_alice')
  assert.ok(raw)
  mem.hSet(GK.runs(1), {
    t2_alice: JSON.stringify({...JSON.parse(raw), score: 999}),
  })
  const r = ok(await replay())
  assert.equal(r.ghost?.username, 'name_t2_bob')
  assert.equal(r.you?.score, mem.zScore(K.leaderboard(1), 't2_alice'))
})

test('top players without a recorded run are skipped', async () => {
  as('t2_bob')
  await play([label(1)])
  // A player who finished before the feature existed (no run) with the best score.
  mem.zAdd(K.leaderboard(1), {member: 't2_old', score: 500})
  as('t2_alice')
  await play([])
  const r = ok(await replay())
  assert.equal(r.ghost?.username, 'name_t2_bob')
  // Only TOP_CANDIDATES are scanned: a run below them is not found.
  for (let i = 0; i < TOP_CANDIDATES; i++) {
    mem.zAdd(K.leaderboard(1), {member: `t2_ghost${i}`, score: 400 - i})
  }
  const r2 = ok(await replay())
  assert.equal(r2.ghost, null)
  assert.ok(r2.you)
  const x = xOf(await state())
  assert.equal(x?.available, false)
})

test('giving up records the real guesses only', async () => {
  ok(await guess(label(0)))
  ok(await guess(JUNK[0] ?? ''))
  const g = await post<{finalScore: number; extras: Record<string, unknown>}>(
    'api/f/hints/give-up',
    {confirm: true},
  )
  if (g.status === 404) return // hints feature not registered in this build
  assert.equal(g.status, 200, JSON.stringify(g.body))
  const x = g.body.extras[ID] as GhostReplayExtras | undefined
  assert.equal(x?.steps, 2)
  const r = ok(await replay())
  assert.deepEqual(
    r.ghost?.steps.map(s => s.outcome),
    ['hit', 'miss'],
  )
  assert.equal(r.ghost?.status, 'lost')
})

test('tiles removed by mods after the run show as rankless hits', async () => {
  await play([label(0), label(1)])
  const board = await getBoard(0)
  assert.ok(board)
  const first = board.tiles[0]
  assert.ok(first)
  await saveBoard(withTilesRemoved(board, [first.key]))
  const r = ok(await replay())
  assert.equal(r.tiles[0]?.label, label(1))
  assert.deepEqual(
    r.ghost?.steps.slice(0, 2).map(s => [s.outcome, s.rank, s.label]),
    [
      ['hit', null, null],
      ['hit', 1, label(1)],
    ],
  )
})

test('replay requests are rate limited per user', async () => {
  await play([])
  for (let i = 0; i < REPLAYS_PER_MINUTE; i++) ok(await replay())
  err(await replay(), 429, 'rate_limited')
  as('t2_bob')
  err(await replay(), 409, 'closed')
})

test('missing board answers 404 no_board', async () => {
  await play([])
  mem.del(K.board(0))
  err(await replay(), 404, 'no_board')
})

test('corrupt stored data never breaks state or the route', async () => {
  await play([label(0)])
  mem.hSet(GK.runs(1), {t2_alice: '{oops'})
  const x = xOf(await state())
  assert.equal(x?.available, false)
  const r = ok(await replay())
  assert.equal(r.ghost, null)
  assert.equal(r.you, null)
})

test('an older post replays its own day', async () => {
  // Post 1 game, then check its run is keyed by that post day only.
  await play([label(0)])
  assert.ok(mem.hGet(GK.runs(1), 't2_alice'))
  assert.equal(mem.hGet(GK.runs(2), 't2_alice'), undefined)
})

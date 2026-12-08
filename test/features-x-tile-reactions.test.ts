// Feature tests: tile-reactions. Pure helpers are unit-tested; the routes and hooks are exercised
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
import '../src/server/features/tile-reactions.ts'
import {getBoard, saveBoard, withTilesRemoved} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildExtras,
  countField,
  parseMine,
  parseReactBody,
  REACTIONS_PER_MINUTE,
  reactionDelta,
  TRK,
} from '../src/server/features/tile-reactions.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  emptyTileReactionCounts,
  isTileReactionId,
  TILE_REACTIONS,
  TileReactionsEndpoint,
  type TileReactionsExtras,
  type TileReactionsSummaryRsp,
  type TileReactReq,
  type TileReactRsp,
} from '../src/shared/features/tile-reactions.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'tile-reactions'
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
const react = (body: Partial<TileReactReq> | Record<string, unknown>) =>
  post<TileReactRsp | ErrorRsp>(TileReactionsEndpoint.React, body)
const summary = () =>
  get<TileReactionsSummaryRsp | ErrorRsp>(TileReactionsEndpoint.Summary)

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as TileReactionsExtras | undefined

/** Label of the visible tile at `rank` on post 1's board. */
async function labelAt(rank: number): Promise<string> {
  const b = await getBoard(0)
  assert.ok(b)
  const removed = new Set(b.removed)
  const t = b.tiles.filter(x => !removed.has(x.key))[rank - 1]
  assert.ok(t)
  return t.label
}

// ------------------------------------------------------------------ pure helpers

test('shared: five reactions with unique ids and the spec emojis', () => {
  assert.deepEqual(
    TILE_REACTIONS.map(r => r.emoji),
    ['😂', '🤯', '👏', '🤔', '💀'],
  )
  assert.equal(new Set(TILE_REACTIONS.map(r => r.id)).size, 5)
  assert.ok(isTileReactionId('laugh'))
  assert.ok(!isTileReactionId('LAUGH'))
  assert.ok(!isTileReactionId(null))
  assert.ok(!isTileReactionId('__proto__'))
})

test('parseMine keeps only valid entries and survives garbage', () => {
  assert.deepEqual(parseMine(null), {})
  assert.deepEqual(parseMine('not json'), {})
  assert.deepEqual(parseMine('[1,2]'), {})
  assert.deepEqual(
    parseMine(JSON.stringify({a: 'laugh', b: 'nope', c: 3, '': 'clap'})),
    {a: 'laugh'},
  )
})

test('reactionDelta moves one count between reactions', () => {
  assert.deepEqual(reactionDelta('k', null, null), [])
  assert.deepEqual(reactionDelta('k', 'clap', 'clap'), [])
  assert.deepEqual(reactionDelta('k', null, 'clap'), [{field: 'k|clap', by: 1}])
  assert.deepEqual(reactionDelta('k', 'clap', null), [
    {field: 'k|clap', by: -1},
  ])
  assert.deepEqual(reactionDelta('k', 'clap', 'skull'), [
    {field: 'k|clap', by: -1},
    {field: 'k|skull', by: 1},
  ])
  assert.equal(countField('phone', 'think'), 'phone|think')
})

test('parseReactBody validates rank, reaction and label', () => {
  assert.deepEqual(parseReactBody({rank: 2, reaction: 'clap'}), {
    rank: 2,
    label: null,
    reaction: 'clap',
  })
  assert.deepEqual(parseReactBody({rank: 1, reaction: null, label: 'X'}), {
    rank: 1,
    label: 'X',
    reaction: null,
  })
  const bad: Record<string, unknown>[] = [
    {},
    {rank: 0, reaction: 'clap'},
    {rank: 1.5, reaction: 'clap'},
    {rank: '1', reaction: 'clap'},
    {rank: 101, reaction: 'clap'},
    {rank: 1},
    {rank: 1, reaction: '😂'},
    {rank: 1, reaction: 'clap', label: 5},
    {rank: 1, reaction: 'clap', label: 'x'.repeat(201)},
  ]
  for (const b of bad) {
    assert.throws(() => parseReactBody(b), FeatureError, JSON.stringify(b))
  }
})

test('buildExtras: rank order, removed tiles skipped, bad counts read as 0', () => {
  const board = {
    day: 0,
    prompt: 'p',
    seeded: true,
    total: 10,
    tiles: [
      {key: 'a', label: 'A', count: 5, share: 50, aliases: ['a']},
      {key: 'b', label: 'B', count: 3, share: 30, aliases: ['b']},
      {key: 'c', label: 'C', count: 2, share: 20, aliases: ['c']},
    ],
    removed: ['b'],
  }
  const view = {
    tiles: [
      {rank: 1, label: 'A', share: 50, found: true},
      {rank: 2, label: 'C', share: 20, found: false},
    ],
  } as unknown as GuessView
  const x = buildExtras(
    board,
    view,
    {
      'a|laugh': '2',
      'a|skull': '1',
      'b|clap': '9',
      'c|think': '-1',
      'c|clap': 'x',
    },
    {a: 'skull', b: 'clap'},
    true,
  )
  assert.equal(x.tiles.length, 2)
  assert.deepEqual(
    x.tiles.map(t => [t.rank, t.label, t.total, t.mine, t.found]),
    [
      [1, 'A', 3, 'skull', true],
      [2, 'C', 0, null, false],
    ],
  )
  assert.deepEqual(x.tiles[0]?.counts, {
    ...emptyTileReactionCounts(),
    laugh: 2,
    skull: 1,
  })
  assert.equal(x.totalReactions, 3)
  const ro = buildExtras(board, view, {}, {a: 'skull'}, false)
  assert.equal(ro.canReact, false)
  assert.equal(ro.tiles[0]?.mine, null)
})

// ------------------------------------------------------------------ routes

test('logged-out users get 401 login_required', async () => {
  as(undefined)
  err(await react({rank: 1, reaction: 'laugh'}), 401, 'login_required')
  err(await summary(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('no reactions (and no spoilers) before the game is over', async () => {
  const s = await state()
  assert.equal(s.extras?.[ID], undefined, 'nothing sent while playing')
  err(await react({rank: 1, reaction: 'laugh'}), 409, 'closed')
  err(await summary(), 409, 'closed')
  const g = ok(await guess(prologueLabels[0] ?? ''))
  assert.equal(g.state.status, 'playing')
  assert.equal(g.extras?.[ID], undefined)
  err(await react({rank: 1, reaction: 'laugh'}), 409, 'closed')
})

test('finishing the game sends the reactions card in GuessRsp and StateRsp', async () => {
  const last = await play([prologueLabels[0] ?? ''])
  const x = xOf(last)
  assert.ok(x, 'guess response carries the extras')
  assert.equal(x.canReact, true)
  assert.equal(x.totalReactions, 0)
  assert.equal(x.tiles.length, last.state.tiles.length)
  assert.equal(x.tiles[0]?.label, last.state.tiles[0]?.label)
  assert.equal(x.tiles[0]?.found, true)
  assert.equal(x.tiles[1]?.found, false)
  const s = xOf(await state())
  assert.ok(s)
  assert.deepEqual(s, x)
})

test('react, change, repeat and clear keep counts consistent across players', async () => {
  await play([])
  const label = await labelAt(1)
  let x = ok(await react({rank: 1, label, reaction: 'laugh'})).extras
  assert.equal(x.tiles[0]?.counts.laugh, 1)
  assert.equal(x.tiles[0]?.mine, 'laugh')
  assert.equal(x.totalReactions, 1)

  as('t2_bob')
  await play([])
  x = ok(await react({rank: 1, label, reaction: 'laugh'})).extras
  assert.equal(x.tiles[0]?.counts.laugh, 2)
  x = ok(await react({rank: 2, reaction: 'mindblown'})).extras
  assert.equal(x.tiles[1]?.counts.mindblown, 1)
  assert.equal(x.totalReactions, 3)

  as('t2_alice')
  // Change: laugh -> skull moves exactly one count.
  x = ok(await react({rank: 1, label, reaction: 'skull'})).extras
  assert.equal(x.tiles[0]?.counts.laugh, 1)
  assert.equal(x.tiles[0]?.counts.skull, 1)
  assert.equal(x.tiles[0]?.total, 2)
  assert.equal(x.tiles[0]?.mine, 'skull')
  // Repeat: no double count.
  x = ok(await react({rank: 1, label, reaction: 'skull'})).extras
  assert.equal(x.tiles[0]?.counts.skull, 1)
  // Clear.
  x = ok(await react({rank: 1, label, reaction: null})).extras
  assert.equal(x.tiles[0]?.counts.skull, 0)
  assert.equal(x.tiles[0]?.mine, null)
  assert.equal(x.tiles[0]?.total, 1)
  // Clearing nothing is a no-op.
  x = ok(await react({rank: 3, reaction: null})).extras
  assert.equal(x.totalReactions, 2)

  // Each player sees their own reaction; counts are shared.
  as('t2_bob')
  const sb = xOf(await state())
  assert.ok(sb)
  assert.equal(sb.tiles[0]?.mine, 'laugh')
  assert.equal(sb.tiles[1]?.mine, 'mindblown')
  const sum = ok(await summary()).extras
  assert.deepEqual(sum, sb)
})

test('writes carry TTLs on per-user and per-post keys', async () => {
  await play([])
  ok(await react({rank: 1, reaction: 'clap'}))
  assert.equal(mem.ttls.get(TRK.mine(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(mem.ttls.get(TRK.counts(1)), userDataTtlSeconds)
  assert.ok(TRK.mine(1, 'u').startsWith('agora:f:tile-reactions:'))
  assert.ok(TRK.counts(1).startsWith('agora:f:tile-reactions:'))
  assert.ok(TRK.rate('u', 1).startsWith('agora:f:tile-reactions:'))
})

test('rejects bad input, unknown ranks and stale labels', async () => {
  await play([])
  err(await react({rank: 1, reaction: 'love'}), 400, 'empty')
  err(await react({rank: -1, reaction: 'clap'}), 400, 'empty')
  err(await react({reaction: 'clap'}), 400, 'empty')
  err(await react({rank: 99, reaction: 'clap'}), 404, 'not_found')
  err(
    await react({rank: 1, label: 'Not this', reaction: 'clap'}),
    404,
    'not_found',
  )
  const s = xOf(await state())
  assert.equal(s?.totalReactions, 0)
})

test('tiles removed by mods drop out and ranks follow the board', async () => {
  await play([])
  const l2 = await labelAt(2)
  ok(await react({rank: 1, reaction: 'clap'}))
  ok(await react({rank: 2, label: l2, reaction: 'think'}))
  const board = await getBoard(0)
  assert.ok(board)
  const first = board.tiles[0]
  assert.ok(first)
  await saveBoard(withTilesRemoved(board, [first.key]))
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.tiles[0]?.label, l2, 'old #2 is now #1')
  assert.equal(x.tiles[0]?.mine, 'think')
  assert.equal(x.totalReactions, 1)
  // A client still showing the old board is told it changed.
  err(await react({rank: 2, label: l2, reaction: 'clap'}), 404, 'not_found')
  ok(await react({rank: 1, label: l2, reaction: 'clap'}))
})

test('concurrent submits from one player never double count', async () => {
  await play([])
  const ids = TILE_REACTIONS.map(r => r.id)
  const out = await Promise.all(ids.map(id => react({rank: 1, reaction: id})))
  for (const r of out) {
    assert.ok(r.status === 200 || r.status === 429, JSON.stringify(r.body))
  }
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.tiles[0]?.total, 1)
  const mine = x.tiles[0]?.mine
  assert.ok(mine)
  assert.equal(x.tiles[0]?.counts[mine], 1)
})

test('writes are rate limited per user', async () => {
  await play([])
  for (let i = 0; i < REACTIONS_PER_MINUTE; i++) {
    ok(await react({rank: 1, reaction: i % 2 ? 'clap' : null}))
  }
  err(await react({rank: 1, reaction: 'clap'}), 429, 'rate_limited')
  as('t2_bob')
  await play([])
  ok(await react({rank: 1, reaction: 'clap'}))
})

test('a corrupt stored record or counter never breaks state', async () => {
  await play([])
  mem.set(TRK.mine(1, 't2_alice'), '{oops')
  mem.hSet(TRK.counts(1), {[countField('zzz', 'laugh')]: 'NaN'})
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.totalReactions, 0)
  ok(await react({rank: 1, reaction: 'laugh'}))
})

test('reactions are per post: an old post keeps its own counts', async () => {
  await play([])
  ok(await react({rank: 1, reaction: 'laugh'}))
  assert.ok(
    mem.hGetAll(TRK.counts(1))[`${(await getBoard(0))?.tiles[0]?.key}|laugh`],
  )
  assert.deepEqual(mem.hGetAll(TRK.counts(2)), {})
})

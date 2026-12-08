// Feature tests: first-finders. Pure helpers are unit-tested; the route and hooks are exercised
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
import '../src/server/features/first-finders.ts'
import {getBoard, saveBoard, withTilesRemoved} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {getDayMeta} from '../src/server/days.ts'
import {
  buildCard,
  CARD_READS_PER_MINUTE,
  claimFirst,
  cleanName,
  elapsedSince,
  FFK,
  hitTile,
  parseFinder,
} from '../src/server/features/first-finders.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  type FirstFindersCardRsp,
  FirstFindersEndpoint,
  type FirstFindersExtras,
  formatElapsed,
  speakElapsed,
} from '../src/shared/features/first-finders.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'first-finders'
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
const cardRoute = () =>
  get<FirstFindersCardRsp | ErrorRsp>(FirstFindersEndpoint.Card)

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const label = (i: number) => labels[i] ?? ''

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
  r.extras?.[ID] as FirstFindersExtras | undefined

const board3 = {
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

// ------------------------------------------------------------------ pure helpers

test('formatElapsed / speakElapsed', () => {
  assert.equal(formatElapsed(null), '')
  assert.equal(formatElapsed(-5), '')
  assert.equal(formatElapsed(Number.NaN), '')
  assert.equal(formatElapsed(0), '0s')
  assert.equal(formatElapsed(42_999), '42s')
  assert.equal(formatElapsed(5 * 60_000 + 3000), '5m 03s')
  assert.equal(formatElapsed(2 * 3_600_000 + 14 * 60_000), '2h 14m')
  assert.equal(formatElapsed(3 * 86_400_000 + 4 * 3_600_000), '3d 4h')
  assert.equal(speakElapsed(null), 'unknown time')
  assert.equal(speakElapsed(1000), '1 second')
  assert.equal(speakElapsed(5 * 60_000 + 3000), '5 minutes 3 seconds')
  assert.equal(speakElapsed(60_000), '1 minute')
  assert.equal(speakElapsed(3_600_000 + 60_000), '1 hour 1 minute')
  assert.equal(speakElapsed(2 * 86_400_000), '2 days')
})

test('parseFinder keeps valid records only', () => {
  assert.equal(parseFinder(null), null)
  assert.equal(parseFinder(''), null)
  assert.equal(parseFinder('{oops'), null)
  assert.equal(parseFinder('null'), null)
  assert.equal(parseFinder('5'), null)
  assert.equal(parseFinder(JSON.stringify({u: '', n: 'x', at: 1})), null)
  assert.equal(parseFinder(JSON.stringify({u: 't2_a', n: 'x'})), null)
  assert.equal(parseFinder(JSON.stringify({u: 't2_a', at: 'x'})), null)
  assert.deepEqual(parseFinder(JSON.stringify({u: 't2_a', at: 5})), {
    u: 't2_a',
    n: '',
    at: 5,
  })
  assert.deepEqual(parseFinder(JSON.stringify({u: 't2_a', n: 'bob', at: 7})), {
    u: 't2_a',
    n: 'bob',
    at: 7,
  })
})

test('cleanName keeps reddit-shaped usernames only', () => {
  assert.equal(cleanName('alice_99'), 'alice_99')
  assert.equal(cleanName(' u/Bob-1 '), 'Bob-1')
  assert.equal(cleanName(null), '')
  assert.equal(cleanName(undefined), '')
  assert.equal(cleanName('<script>'), '')
  assert.equal(cleanName('a b'), '')
  assert.equal(cleanName('x'.repeat(40)), '')
})

test('elapsedSince handles unknown and out-of-order times', () => {
  assert.equal(elapsedSince(null, 5), null)
  assert.equal(elapsedSince(0, 5), null)
  assert.equal(elapsedSince(10, 5), null)
  assert.equal(elapsedSince(10, Number.NaN), null)
  assert.equal(elapsedSince(10, 25), 15)
})

test('buildCard: visible tiles in rank order, you flag, junk records ignored', () => {
  const raw = {
    a: JSON.stringify({u: 't2_me', n: 'me', at: 1500}),
    b: JSON.stringify({u: 't2_x', n: 'x', at: 1100}),
    c: '{broken',
  }
  const c = buildCard(board3, raw, 1000, 't2_me')
  assert.equal(c.openedAt, 1000)
  assert.equal(c.yourFirsts, 1)
  assert.deepEqual(c.tiles, [
    {
      rank: 1,
      label: 'A',
      finder: 'me',
      found: true,
      elapsedMs: 500,
      you: true,
    },
    {
      rank: 2,
      label: 'C',
      finder: null,
      found: false,
      elapsedMs: null,
      you: false,
    },
  ])
  const anon = buildCard(
    board3,
    {a: JSON.stringify({u: 't2_z', n: '', at: 900})},
    0,
    null,
  )
  assert.equal(anon.openedAt, null)
  assert.equal(anon.yourFirsts, 0)
  assert.deepEqual(anon.tiles[0], {
    rank: 1,
    label: 'A',
    finder: null,
    found: true,
    elapsedMs: null,
    you: false,
  })
  // Prototype keys are never treated as records.
  const proto = buildCard(
    {
      ...board3,
      tiles: [
        {key: 'constructor', label: 'K', count: 1, share: 1, aliases: []},
      ],
      removed: [],
    },
    {},
    1,
    null,
  )
  assert.equal(proto.tiles[0]?.found, false)
})

test('hitTile only accepts a found, visible tile index', () => {
  const view = {
    tiles: [
      {rank: 1, label: 'A', share: 50, found: true},
      {rank: 2, label: null, share: null, found: false},
    ],
  } as unknown as GuessView
  assert.equal(hitTile(board3, view, 0)?.key, 'a')
  assert.equal(hitTile(board3, view, 1), null)
  assert.equal(hitTile(board3, view, null), null)
  assert.equal(hitTile(board3, view, -1), null)
  assert.equal(hitTile(board3, view, 0.5), null)
  assert.equal(hitTile(board3, view, 9), null)
})

test('claimFirst is atomic under concurrency and sets the TTL', async () => {
  const results = await Promise.all(
    Array.from({length: 20}, (_, i) =>
      claimFirst(1, 'tile', {u: `t2_${i}`, n: `n${i}`, at: i}),
    ),
  )
  assert.equal(results.filter(Boolean).length, 1)
  const winner = results.indexOf(true)
  const stored = parseFinder(mem.hGet(FFK.finders(1), 'tile'))
  assert.equal(stored?.u, `t2_${winner}`)
  assert.equal(mem.ttls.get(FFK.finders(1)), userDataTtlSeconds)
  assert.ok(FFK.finders(1).startsWith('agora:f:first-finders:'))
  assert.ok(FFK.rate('u', 1).startsWith('agora:f:first-finders:'))
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 and no extras', async () => {
  as(undefined)
  err(await cardRoute(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('no card (spoilers) while playing; route answers 409', async () => {
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
  err(await cardRoute(), 409, 'closed')
  const miss = ok(await guess('Volcano'))
  assert.equal(miss.result, 'miss')
  assert.equal(xOf(miss), undefined)
  err(await cardRoute(), 409, 'closed')
})

test('first hit claims the tile; later finders and repeats do not', async () => {
  const g1 = ok(await guess(label(0)))
  assert.equal(g1.result, 'hit')
  const x1 = xOf(g1)
  assert.ok(x1)
  assert.equal(x1.firstNow?.rank, (g1.tileIndex ?? -1) + 1)
  assert.equal(x1.firstNow?.label, g1.state.tiles[g1.tileIndex ?? 0]?.label)
  assert.equal(x1.card, null, 'no card while playing')

  const rep = ok(await guess(label(0)))
  assert.equal(rep.result, 'repeat')
  assert.equal(xOf(rep), undefined)

  as('t2_bob')
  const g2 = ok(await guess(label(0)))
  assert.equal(g2.result, 'hit')
  assert.equal(xOf(g2), undefined, 'bob was second')
  const g3 = ok(await guess(label(1)))
  assert.equal(xOf(g3)?.firstNow?.rank, (g3.tileIndex ?? -1) + 1)

  const raw = mem.hGetAll(FFK.finders(1))
  assert.equal(Object.keys(raw).length, 2)
  assert.equal(mem.ttls.get(FFK.finders(1)), userDataTtlSeconds)
  const board = await getBoard(0)
  const first = parseFinder(raw[board?.tiles[0]?.key ?? ''])
  assert.equal(first?.u, 't2_alice')
  assert.equal(first?.n, 'name_t2_alice')
})

test('finishing returns the card; state and route return it too', async () => {
  const before = Date.now()
  ok(await guess(label(0)))
  as('t2_bob')
  ok(await guess(label(1)))
  as('t2_alice')
  const last = await play([label(1), label(2)])
  const x = xOf(last)
  assert.ok(x?.card, 'finishing guess carries the card')
  const meta = await getDayMeta(1)
  assert.ok(meta && meta.startedAt > 0)
  assert.equal(x.card.openedAt, meta.startedAt)
  assert.equal(x.card.tiles.length, last.state.tiles.length)
  assert.equal(x.card.yourFirsts, 2)
  const [t1, t2, t3, t4] = x.card.tiles
  assert.equal(t1?.you, true)
  assert.equal(t1?.finder, 'name_t2_alice')
  assert.ok(
    (t1?.elapsedMs ?? -1) >= before - meta.startedAt - 1000,
    'elapsed measured from the board opening',
  )
  assert.equal(t2?.you, false)
  assert.equal(t2?.finder, 'name_t2_bob')
  assert.equal(t3?.you, true)
  assert.equal(t4?.found, false)
  assert.equal(t4?.finder, null)
  assert.equal(t4?.label, last.state.tiles[3]?.label)

  const s = xOf(await state())
  assert.deepEqual(s?.card, x.card)
  assert.equal(s?.firstNow, null)
  assert.deepEqual(ok(await cardRoute()).card, x.card)

  // Bob is still playing: no card for him yet.
  as('t2_bob')
  assert.equal(xOf(await state()), undefined)
  err(await cardRoute(), 409, 'closed')
})

test('a finishing first find carries both firstNow and the card', async () => {
  // Burn all strikes but one, then finish with a hit... a hit never ends a loss, so instead
  // win the whole board: the last hit is a first find and finishes the game.
  const board = await getBoard(0)
  assert.ok(board)
  const visible = board.tiles.filter(t => !board.removed.includes(t.key))
  let last: GuessRsp | undefined
  for (const t of visible) last = ok(await guess(t.label))
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  const x = xOf(last)
  assert.equal(x?.firstNow?.rank, visible.length)
  assert.equal(x?.card?.yourFirsts, visible.length)
  assert.ok(x?.card?.tiles.every(t => t.you && t.found))
})

test('mod-removed tiles drop out of the card', async () => {
  ok(await guess(label(0)))
  const board = await getBoard(0)
  assert.ok(board)
  const firstKey = board.tiles[0]?.key ?? ''
  await saveBoard(withTilesRemoved(board, [firstKey]))
  const last = await play([])
  const card = xOf(last)?.card
  assert.ok(card)
  assert.equal(card.tiles.length, last.state.tiles.length)
  assert.ok(!card.tiles.some(t => t.label === board.tiles[0]?.label))
  assert.equal(card.yourFirsts, 0)
  assert.equal(card.tiles[0]?.rank, 1)
})

test('corrupt records read as unclaimed and never break the game', async () => {
  const board = await getBoard(0)
  mem.hSet(FFK.finders(1), {[board?.tiles[0]?.key ?? '']: '{bad'})
  const g = ok(await guess(label(0)))
  assert.equal(g.result, 'hit')
  assert.equal(xOf(g), undefined, 'field exists, so no claim')
  const last = await play([])
  assert.equal(xOf(last)?.card?.tiles[0]?.found, false)
})

test('a failing redis claim is logged and the guess still succeeds', async () => {
  stub(redis, 'hSetNX', async () => {
    throw Error('redis down')
  })
  const errors = console.error
  console.error = () => {}
  try {
    const g = ok(await guess(label(0)))
    assert.equal(g.result, 'hit')
    assert.equal(xOf(g), undefined)
  } finally {
    console.error = errors
    restore.pop()?.()
  }
})

test('card route is rate limited', async () => {
  await play([])
  for (let i = 0; i < CARD_READS_PER_MINUTE; i++) ok(await cardRoute())
  err(await cardRoute(), 429, 'rate_limited')
})

test('no board: route answers 404 no_board', async () => {
  mem.del('agora:day:0:board')
  err(await cardRoute(), 404, 'no_board')
})

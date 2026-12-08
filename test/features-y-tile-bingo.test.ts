// Feature tests: tile-bingo. Pure helpers (card draw, lines, feats of a game) are unit-tested;
// the route and hooks run end to end through src/server/server.ts with the in-memory mocks.
// The module is imported for its side-effect registration.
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
import '../src/server/features/tile-bingo.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {buildCard, mark, TBK} from '../src/server/features/tile-bingo.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  BINGO_LINES,
  BINGO_POOL,
  BINGO_SQUARES,
  type BingoGameFacts,
  bingoCardFor,
  completedLines,
  featsOfGame,
  isBingoSquareId,
  isTileBingoExtras,
  lineName,
  TileBingoEndpoint,
  type TileBingoExtras,
  type TileBingoRsp,
} from '../src/shared/features/tile-bingo.ts'
import {isoWeekKey} from '../src/shared/features/weekly-challenge.ts'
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
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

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

const xOf = <T>(r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as T | undefined

const ID = 'tile-bingo'
const cardRoute = () => get<TileBingoRsp | ErrorRsp>(TileBingoEndpoint.Card)
const utc = (y: number, m: number, d: number, hr = 12) =>
  Date.UTC(y, m - 1, d, hr)

function facts(
  over: Partial<BingoGameFacts['view']> & {found?: number[]; n?: number},
  rest: Partial<Omit<BingoGameFacts, 'view'>> = {},
): BingoGameFacts {
  const n = over.n ?? 8
  const found = over.found ?? []
  return {
    view: {
      status: over.status ?? 'lost',
      strikes: over.strikes ?? 3,
      strikesMax: over.strikesMax ?? 3,
      history: over.history ?? [],
      tiles:
        over.tiles ??
        Array.from({length: n}, (_, i) => ({
          rank: i + 1,
          label: 'x',
          share: 20 - i * 3,
          found: found.includes(i + 1),
        })),
    },
    score: rest.score ?? 0,
    // Wednesday 14:00 UTC: neither morning, evening nor weekend.
    at: rest.at ?? utc(2026, 12, 9, 14),
    streak: rest.streak ?? 0,
    gamesThisWeek: rest.gamesThisWeek ?? 1,
  }
}

// ------------------------------------------------------------------ pure helpers

test('the weekly card is 16 distinct pool squares, stable all week', () => {
  const a = bingoCardFor(utc(2026, 12, 7, 0))
  assert.equal(a.length, BINGO_SQUARES)
  assert.equal(new Set(a.map(s => s.id)).size, BINGO_SQUARES)
  assert.deepEqual(bingoCardFor(utc(2026, 12, 13, 23)), a)
  const b = bingoCardFor(utc(2026, 12, 14, 0))
  assert.notDeepEqual(
    b.map(s => s.id),
    a.map(s => s.id),
  )
  for (const s of BINGO_POOL) {
    assert.ok(isBingoSquareId(s.id))
    assert.ok(!/[—!]/.test(s.label), s.label)
  }
  assert.ok(!isBingoSquareId('nope'))
})

test('lines: 4 rows, 4 columns, 2 diagonals', () => {
  assert.equal(BINGO_LINES.length, 10)
  assert.deepEqual(BINGO_LINES[0], [0, 1, 2, 3])
  assert.deepEqual(BINGO_LINES[4], [0, 4, 8, 12])
  assert.deepEqual(BINGO_LINES[8], [0, 5, 10, 15])
  assert.deepEqual(BINGO_LINES[9], [3, 6, 9, 12])
  const marked = Array(16).fill(false) as boolean[]
  assert.deepEqual(completedLines(marked), [])
  for (const i of [0, 1, 2, 3]) marked[i] = true
  assert.deepEqual(completedLines(marked), [0])
  for (const i of [5, 10, 15]) marked[i] = true
  assert.deepEqual(completedLines(marked), [0, 8])
  assert.equal(completedLines(Array(16).fill(true)).length, 10)
  assert.equal(lineName(1), 'Row 2')
  assert.equal(lineName(4), 'Column 1')
  assert.equal(lineName(9), 'Diagonal')
})

test('featsOfGame: a flawless clear', () => {
  const f = featsOfGame(
    facts(
      {
        status: 'won',
        strikes: 0,
        found: [1, 2, 3, 4, 5, 6, 7, 8],
        history: Array(8).fill('hit'),
      },
      {score: 100},
    ),
  )
  for (const id of [
    'top1',
    'last',
    'flawless',
    'first-hit',
    'clear',
    'find6',
    'top3',
    'run4',
    'score80',
    'deep',
    'niche',
  ] as const) {
    assert.ok(f.has(id), id)
  }
  for (const id of [
    'morning',
    'evening',
    'weekend',
    'clutch',
    'comeback',
    'games3',
    'streak3',
    'answer',
  ] as const) {
    assert.ok(!f.has(id), id)
  }
})

test('featsOfGame: time, counters, clutch and comeback', () => {
  assert.equal(featsOfGame(facts({status: 'playing'})).size, 0)
  const morning = featsOfGame(facts({}, {at: utc(2026, 12, 9, 7)}))
  assert.ok(morning.has('morning'))
  const evening = featsOfGame(facts({}, {at: utc(2026, 12, 9, 20)}))
  assert.ok(evening.has('evening'))
  const sat = featsOfGame(facts({}, {at: utc(2026, 12, 12, 14)}))
  assert.ok(sat.has('weekend'))
  const busy = featsOfGame(facts({}, {gamesThisWeek: 5, streak: 3}))
  assert.ok(busy.has('games3') && busy.has('games5') && busy.has('streak3'))
  const clutch = featsOfGame(
    facts({found: [4], history: ['miss', 'miss', 'hit', 'miss']}),
  )
  assert.ok(clutch.has('clutch'))
  assert.ok(!clutch.has('first-hit'))
  const comeback = featsOfGame(
    facts({
      status: 'won',
      strikes: 2,
      found: [1, 2, 3, 4, 5, 6, 7, 8],
      history: ['miss', 'miss', ...Array(8).fill('hit')],
    }),
  )
  assert.ok(comeback.has('comeback') && comeback.has('clutch'))
  assert.ok(!comeback.has('flawless'))
  // Squares mean what their labels say, even on a small board.
  const small = featsOfGame(facts({n: 3, found: [3]}))
  assert.ok(small.has('last'))
  assert.ok(!small.has('deep') && !small.has('find6'))
})

test('buildCard reads marks and lines', () => {
  const defs = bingoCardFor(utc(2026, 12, 9))
  const raw: Record<string, string> = {}
  for (const i of [0, 1, 2, 3]) raw[`s:${defs[i]?.id}`] = '5'
  raw[`s:${defs[9]?.id}`] = 'junk'
  const c = buildCard(defs, '2026-W50', raw, utc(2026, 12, 9))
  assert.equal(c.marked, 4)
  assert.deepEqual(c.lines, [0])
  assert.equal(c.squares[0]?.markedAt, 5)
  assert.equal(c.squares[9]?.markedAt, null)
  assert.equal(c.endsAt, Date.UTC(2026, 11, 14))
})

test('mark only marks squares on the card, once', async () => {
  const now = Date.now()
  const week = isoWeekKey(now)
  const defs = bingoCardFor(now)
  const onCard = defs[0]?.id
  const offCard = BINGO_POOL.find(p => !defs.some(d => d.id === p.id))?.id
  assert.ok(onCard && offCard)
  const runs = await Promise.all(
    Array.from({length: 5}, () =>
      mark('t2_x', week, defs, new Set([onCard, offCard]), now),
    ),
  )
  assert.equal(runs.flat().length, 1)
  assert.deepEqual(runs.flat(), [onCard])
  const key = TBK.week('t2_x', week)
  assert.equal(mem.hGet(key, `s:${offCard}`), undefined)
  assert.equal(mem.ttls.get(key), userDataTtlSeconds)
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 and no extras', async () => {
  as(undefined)
  err(await cardRoute(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('state extras carry an empty card for a new week', async () => {
  const s = await state()
  const x = s.extras?.[ID]
  assert.ok(isTileBingoExtras(x))
  assert.equal(x.card.week, isoWeekKey(Date.now()))
  assert.equal(x.card.squares.length, BINGO_SQUARES)
  assert.equal(x.card.marked, 0)
})

test('a finished game marks the squares it earned and counts games once', async () => {
  const last = await play(labels)
  const x = xOf<TileBingoExtras>(last)
  assert.ok(x)
  const defs = bingoCardFor(Date.now())
  const feats = featsOfGame({
    view: last.state,
    score: last.finalScore ?? last.state.score,
    at: Date.now(),
    streak: last.streak.current,
    gamesThisWeek: 1,
  })
  const expected = defs.filter(d => feats.has(d.id)).map(d => d.id)
  assert.deepEqual([...x.newSquares].sort(), [...expected].sort())
  assert.equal(x.card.marked, expected.length)
  const key = TBK.week('t2_alice', isoWeekKey(Date.now()))
  assert.equal(mem.hGet(key, 'games'), '1')
  err(await guess('Volcano'), 409, 'game_over')
  assert.equal(mem.hGet(key, 'games'), '1')
  const r = ok(await cardRoute())
  assert.equal(r.card.marked, expected.length)
})

test('a finish that completes a row reports the new line', async () => {
  const now = Date.now()
  const week = isoWeekKey(now)
  const defs = bingoCardFor(now)
  // Pre-mark a line except one square that a perfect game surely earns.
  const perfect = featsOfGame({
    view: {
      status: 'won',
      strikes: 0,
      strikesMax: 3,
      history: Array(8).fill('hit'),
      tiles: Array.from({length: 8}, (_, i) => ({
        rank: i + 1,
        label: 'x',
        share: 1,
        found: true,
      })),
    },
    score: 100,
    at: now,
    streak: 1,
    gamesThisWeek: 1,
  })
  const line = BINGO_LINES.findIndex(l =>
    l.some(i => perfect.has(defs[i]?.id as never)),
  )
  assert.ok(line >= 0)
  const cells = BINGO_LINES[line] ?? []
  const target = cells.find(i => perfect.has(defs[i]?.id as never)) as number
  const raw: Record<string, string> = {}
  for (const i of cells) if (i !== target) raw[`s:${defs[i]?.id}`] = '1'
  mem.hSet(TBK.week('t2_alice', week), raw)
  const last = await play(labels)
  const x = xOf<TileBingoExtras>(last)
  assert.ok(x)
  assert.ok(x.newLines.includes(line), JSON.stringify(x))
  assert.ok(x.card.lines.includes(line))
})

test('answering marks the answer square when it is on the card', async () => {
  ok(await post(Endpoint.Answer, {answer: 'Sunglasses'}))
  const r = ok(await cardRoute())
  const sq = r.card.squares.find(s => s.id === 'answer')
  if (sq) assert.notEqual(sq.markedAt, null)
  else assert.equal(r.card.marked, 0)
})

test('the route is rate-limited', async () => {
  for (let i = 0; i < 30; i++) ok(await cardRoute())
  err(await cardRoute(), 429, 'rate_limited')
})

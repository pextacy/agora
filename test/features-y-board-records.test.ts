// Feature tests: board-records. Record parsing, candidates, averages and the max/min update
// rules are unit-tested; the full loop runs end to end through the real router with the
// in-memory mocks: a real board sets the board records at rollover, five finishes on its post
// set the average records at the next rollover, and the #1 answer is only named once the board
// is fully public and its tile was not removed by moderators.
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
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'
import '../src/server/features/board-records.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, type StoredBoard, saveBoard} from '../src/server/board.ts'
import {
  applyCandidates,
  averageOf,
  BRK,
  boardCandidates,
  parseRecords,
  READS_PER_MINUTE,
  type StoredRecord,
  toViews,
} from '../src/server/features/board-records.ts'
import {K} from '../src/server/keys.ts'
import type {AnswerRsp, GuessRsp} from '../src/shared/api.ts'
import {
  BoardRecordsEndpoint,
  type BoardRecordsExtras,
  type BoardRecordsRsp,
  beats,
  formatRecordValue,
  MIN_PLAYERS_FOR_AVERAGE,
} from '../src/shared/features/board-records.ts'

const ID = 'board-records'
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

const state = async () => ok(await get<StateRsp>(Endpoint.State))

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

const records = () =>
  get<BoardRecordsRsp | ErrorRsp>(BoardRecordsEndpoint.Records)
const answer = (text: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: text})
const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const xOf = (s: StateRsp) => s.extras?.[ID] as BoardRecordsExtras | undefined
const byKind = (r: BoardRecordsRsp, kind: string) =>
  r.records.find(x => x.kind === kind)

/** 23 answers: Coffee 10, Tea 6, Water 4, Juice 2 and one rare answer. */
async function answerCrowd(): Promise<void> {
  const crowd: string[] = [
    ...Array(10).fill('Coffee'),
    ...Array(6).fill('Tea'),
    ...Array(4).fill('Water'),
    'Juice',
    'Juice',
    'Xylophone quartet',
  ]
  for (const [i, text] of crowd.entries()) {
    as(`t2_u${i}`, 't3_post1')
    ok(await answer(text))
  }
}

/** Plays the post: `hit` guesses first, then misses until the game ends. Returns the score. */
async function play(
  userId: string,
  postId: string,
  hits: string[],
): Promise<number> {
  as(userId, postId)
  let last: GuessRsp | undefined
  for (const h of hits) last = ok(await guess(h))
  for (const j of ['Volcano', 'Dinosaur', 'Spaceship', 'Zeppelin']) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last && last.state.status !== 'playing')
  return last.state.score
}

const rec = (over: Partial<StoredRecord> = {}): StoredRecord => ({
  value: 10,
  day: 1,
  prompt: 'Q',
  at: 2,
  ...over,
})

// ------------------------------------------------------------------ pure helpers

test('beats and formatRecordValue', () => {
  assert.equal(beats('mostAnswers', 5, null), true)
  assert.equal(beats('mostAnswers', 5, 5), false)
  assert.equal(beats('mostAnswers', 6, 5), true)
  assert.equal(beats('mostSplit', 4, 5), true)
  assert.equal(beats('hardest', 6, 5), false)
  assert.equal(beats('hardest', Number.NaN, null), false)
  assert.equal(formatRecordValue('mostAnswers', 1234), '1,234 answers')
  assert.equal(formatRecordValue('mostAnswers', 1), '1 answer')
  assert.equal(formatRecordValue('strongestConsensus', 41), '41% for #1')
  assert.equal(formatRecordValue('highestAverage', 62.5), '62.5 pts average')
})

test('parseRecords keeps valid records only', () => {
  assert.deepEqual(parseRecords(null), {})
  assert.deepEqual(parseRecords('{bad'), {})
  assert.deepEqual(parseRecords('[1]'), {})
  const raw = JSON.stringify({
    mostAnswers: rec({value: 50}),
    mostSplit: {value: 'x', day: 1, prompt: 'Q', at: 1},
    hardest: rec({day: -1}),
    unknownKind: rec(),
    strongestConsensus: {...rec(), key: 'k', label: 'K', players: 3},
  })
  const out = parseRecords(raw)
  assert.deepEqual(Object.keys(out).sort(), [
    'mostAnswers',
    'strongestConsensus',
  ])
  assert.equal(out.strongestConsensus?.label, 'K')
  assert.equal(out.strongestConsensus?.players, 3)
})

test('boardCandidates: real boards only; split needs four tiles; removed tiles skipped', () => {
  const four = mkBoard(3, 'Q', ['A', 'B', 'C', 'D'], {
    shares: [40, 30, 20, 10],
    total: 77,
  })
  const c = boardCandidates(four, 4)
  assert.equal(c.mostAnswers?.value, 77)
  assert.equal(c.strongestConsensus?.value, 40)
  assert.equal(c.strongestConsensus?.label, 'A')
  assert.equal(c.mostSplit?.value, 40)
  assert.equal(c.mostSplit?.at, 4)
  assert.deepEqual(boardCandidates({...four, seeded: true}, 4), {})
  const removed = boardCandidates({...four, removed: ['a']}, 4)
  assert.equal(removed.strongestConsensus?.label, 'B')
  // Three visible tiles left: too few to call the crowd split.
  assert.equal(removed.mostSplit, undefined)
  const three = boardCandidates(mkBoard(3, 'Q', ['A', 'B', 'C']), 4)
  assert.equal(three.mostSplit, undefined)
})

test('averageOf needs enough players', () => {
  assert.equal(averageOf(MIN_PLAYERS_FOR_AVERAGE - 1, 400), null)
  assert.equal(averageOf(5, 101), 20.2)
  assert.equal(averageOf(6, 100), 16.7)
  assert.equal(averageOf(Number.NaN, 1), null)
})

test('applyCandidates: max/min rules, ties and retries keep the old record', () => {
  const cur = {
    mostAnswers: rec({value: 50, day: 1}),
    mostSplit: rec({value: 20, day: 1}),
  }
  const {next, changed} = applyCandidates(cur, {
    mostAnswers: rec({value: 60, day: 2}),
    mostSplit: rec({value: 25, day: 2}),
    strongestConsensus: rec({value: 30, day: 2}),
  })
  assert.deepEqual(changed.sort(), ['mostAnswers', 'strongestConsensus'])
  assert.equal(next.mostAnswers?.value, 60)
  assert.equal(next.mostSplit?.value, 20)
  assert.deepEqual(
    applyCandidates(cur, {mostAnswers: rec({value: 50, day: 3})}).changed,
    [],
  )
  // The same board offered again (hook retry) is not a new record.
  assert.deepEqual(
    applyCandidates(next, {mostAnswers: rec({value: 99, day: 2})}).changed,
    [],
  )
})

test('toViews: empty kinds, hidden labels, fresh flag', () => {
  const views = toViews(
    {strongestConsensus: rec({key: 'a', label: 'A', at: 5})},
    5,
    () => false,
  )
  assert.equal(views.length, 5)
  const s = views.find(v => v.kind === 'strongestConsensus')
  assert.equal(s?.topLabel, null)
  assert.equal(s?.fresh, true)
  assert.equal(views.find(v => v.kind === 'hardest')?.value, null)
  const shown = toViews({strongestConsensus: rec({label: 'A'})}, 9, () => true)
  assert.equal(shown.find(v => v.kind === 'strongestConsensus')?.topLabel, 'A')
})

// ------------------------------------------------------------------ end to end

test('a real board sets board records; five finishes set the average records', async () => {
  // Day 1 has no records yet.
  let r = ok(await records())
  assert.ok(r.records.every(x => x.value === null))

  await answerCrowd()
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  const board = await getBoard(1)
  assert.ok(board && !board.seeded)
  as('t2_alice', 't3_post2')
  // Board 1 is being played right now: only its (already public) answer count shows.
  assert.deepEqual(xOf(await state()), {fresh: 1})
  r = ok(await records())
  const top = board.tiles[0]
  assert.ok(top)
  assert.equal(byKind(r, 'mostAnswers')?.value, board.total)
  assert.equal(byKind(r, 'mostAnswers')?.fresh, true)
  for (const k of ['strongestConsensus', 'mostSplit'] as const) {
    assert.equal(byKind(r, k)?.value, null)
    assert.equal(byKind(r, k)?.day, null)
    assert.equal(byKind(r, k)?.topLabel, null)
  }
  assert.equal(byKind(r, 'highestAverage')?.value, null)

  // Five players finish on post 2; two find Coffee.
  const scores: number[] = []
  for (const [i, hits] of [
    ['Coffee'],
    ['Coffee', 'Tea'],
    [],
    [],
    [],
  ].entries()) {
    scores.push(await play(`t2_p${i}`, 't3_post2', hits))
  }
  assert.equal(mem.hGet(BRK.tally(2), 'n'), '5')
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post3')
  r = ok(await records())
  const avg = Math.round((scores.reduce((s, x) => s + x, 0) / 5) * 10) / 10
  // Board 2 (seeded: nobody answered) sets nothing; the board records stay from day 1.
  assert.equal(byKind(r, 'mostAnswers')?.day, 1)
  assert.equal(byKind(r, 'mostAnswers')?.fresh, false)
  // Post 2 can still earn leaderboard credit, so board 1's numbers stay private.
  assert.equal(byKind(r, 'strongestConsensus')?.value, null)
  assert.equal(byKind(r, 'hardest')?.value, null)
  assert.deepEqual(xOf(await state()), undefined)

  // Once board 1 is fully public the #1 answer is named, unless mods removed it.
  await setDay(5)
  r = ok(await records())
  assert.equal(byKind(r, 'strongestConsensus')?.value, top.share)
  assert.equal(byKind(r, 'mostSplit')?.value, top.share)
  assert.equal(byKind(r, 'strongestConsensus')?.day, 1)
  assert.equal(byKind(r, 'highestAverage')?.value, avg)
  assert.equal(byKind(r, 'hardest')?.value, avg)
  assert.equal(byKind(r, 'hardest')?.players, 5)
  assert.equal(byKind(r, 'hardest')?.day, 1)
  assert.equal(byKind(r, 'hardest')?.prompt, board.prompt)
  assert.equal(byKind(r, 'strongestConsensus')?.topLabel, top.label)
  await saveBoard({...board, removed: [top.key]})
  r = ok(await records())
  assert.equal(byKind(r, 'strongestConsensus')?.topLabel, null)
  assert.equal(byKind(r, 'strongestConsensus')?.value, top.share)
})

test('fewer than five finishes set no average record; seeded boards are not tallied', async () => {
  await answerCrowd()
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  await play('t2_p0', 't3_post2', ['Coffee'])
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post3')
  assert.equal(byKind(ok(await records()), 'highestAverage')?.value, null)
  // Post 3 plays the seeded board of day 2.
  await play('t2_p1', 't3_post3', [])
  assert.equal(mem.hGet(BRK.tally(3), 'n'), undefined)
})

test('records: logged out works; rate limited per user', async () => {
  as(undefined)
  ok(await records())
  as('t2_alice')
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await records())
  err(await records(), 429, 'rate_limited')
})

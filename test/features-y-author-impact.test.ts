// Feature tests: author-impact. Pure helpers are unit-tested; the find counter, extras and route
// run end to end through the real router (src/server/server.ts) with the in-memory mocks. The
// feature module is imported for its side-effect registration.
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
import '../src/server/features/author-impact.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, removeTile, type StoredBoard} from '../src/server/board.ts'
import {
  AIK,
  buildImpact,
  hitTile,
  IMPACT_READS_PER_MINUTE,
  parseAuthorRecord,
  parseFinds,
} from '../src/server/features/author-impact.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  AuthorImpactEndpoint,
  type AuthorImpactExtras,
  type AuthorImpactRsp,
  impactDetail,
  impactHeadline,
} from '../src/shared/features/author-impact.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'author-impact'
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

const route = () => get<AuthorImpactRsp | ErrorRsp>(AuthorImpactEndpoint.Me)
const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as AuthorImpactExtras | undefined

const many = (prefix: string, n: number, text: string): [string, string][] =>
  Array.from({length: n}, (_, i) => [`t2_${prefix}${i}`, text])

/** 23 answers; Alice wrote Coffee, Zed a one-off. */
const CROWD: [string, string][] = [
  ['t2_alice', 'coffee'],
  ...many('c', 9, 'Coffee'),
  ...many('t', 6, 'Tea'),
  ...many('w', 4, 'Water'),
  ...many('j', 2, 'Juice'),
  ['t2_zed', 'Xylophone quartet'],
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

function view(found: boolean[]): GuessView {
  return {
    boardDay: 1,
    prompt: 'Best drink?',
    seeded: false,
    totalAnswers: 20,
    strikesMax: 3,
    strikes: 3,
    status: 'lost',
    score: 0,
    tiles: found.map((f, i) => ({rank: i + 1, label: 'x', share: 1, found: f})),
    misses: [],
    history: [],
  }
}

// ------------------------------------------------------------------ pure helpers

test('parseAuthorRecord keeps ranked records with a key', () => {
  assert.equal(parseAuthorRecord(null), null)
  assert.equal(parseAuthorRecord('{bad'), null)
  assert.equal(parseAuthorRecord('null'), null)
  assert.equal(parseAuthorRecord(JSON.stringify({answer: 'x'})), null)
  assert.equal(
    parseAuthorRecord(
      JSON.stringify({answer: 'x', key: 'x', status: 'seeded'}),
    ),
    null,
  )
  assert.deepEqual(
    parseAuthorRecord(
      JSON.stringify({answer: ' tea ', key: 'tea', status: 'ranked'}),
    ),
    {answer: 'Tea', key: 'tea'},
  )
  // Older records without status still count; long junk is capped.
  const long = parseAuthorRecord(
    JSON.stringify({answer: 'a'.repeat(99), key: 'k'}),
  )
  assert.ok(long && long.answer.length <= 30)
})

test('parseFinds', () => {
  assert.equal(parseFinds(undefined), 0)
  assert.equal(parseFinds('x'), 0)
  assert.equal(parseFinds('-3'), 0)
  assert.equal(parseFinds('12'), 12)
})

test('buildImpact: rank, co-authors, own find, removed and seeded', () => {
  const rec = {answer: 'tea', key: 'tea'}
  assert.deepEqual(buildImpact(board(), rec, 7, view([false, true])), {
    rank: 2,
    label: 'Tea',
    answer: 'tea',
    coAuthors: 7,
    finds: 7,
    youFound: true,
  })
  // Removing tile #1 moves Tea to #1.
  assert.equal(buildImpact(board({removed: ['coffee']}), rec, 1, null)?.rank, 1)
  assert.equal(buildImpact(board({removed: ['tea']}), rec, 1, null), null)
  assert.equal(buildImpact(board({seeded: true}), rec, 1, null), null)
  assert.equal(buildImpact(board(), null, 1, null), null)
  assert.equal(buildImpact(board(), {answer: 'x', key: 'juice'}, 1, null), null)
})

test('hitTile needs a confirmed found tile', () => {
  assert.equal(hitTile(board(), view([true, false]), null), null)
  assert.equal(hitTile(board(), view([true, false]), -1), null)
  assert.equal(hitTile(board(), view([true, false]), 1), null)
  assert.equal(hitTile(board(), view([true, false]), 0)?.key, 'coffee')
})

test('impactHeadline / impactDetail', () => {
  const i = {
    rank: 2,
    label: 'Tea',
    answer: 'tea',
    coAuthors: 1,
    finds: 1,
    youFound: false,
  }
  assert.equal(
    impactHeadline(i),
    'Your answer built tile #2. 1 player found it so far.',
  )
  assert.equal(
    impactHeadline({...i, finds: 340}),
    'Your answer built tile #2. 340 players found it so far.',
  )
  assert.equal(
    impactDetail(i),
    'You and 1 other wrote it. You did not find it today.',
  )
  assert.equal(
    impactDetail({...i, coAuthors: 0, youFound: true}),
    'You were the only one to write it. You found it today too.',
  )
  for (const s of [impactHeadline(i), impactDetail(i)]) {
    assert.ok(!s.includes('—') && !s.includes('!'))
  }
})

// ------------------------------------------------------------------ end to end

test('finds are counted per hit and shown to the author after the game', async () => {
  await answerAndRoll(CROWD)
  const b = await getBoard(1)
  const coffee = b?.tiles.find(t => t.label === 'Coffee')
  assert.ok(coffee)

  // Two other players find Coffee; a repeat does not count twice.
  for (const u of ['t2_p1', 't2_p2']) {
    as(u, 't3_post2')
    const r = ok(await guess('Coffee'))
    assert.equal(r.result, 'hit')
    assert.equal(xOf(r), undefined, 'nothing while playing')
  }
  as('t2_p2', 't3_post2')
  assert.equal(ok(await guess('coffee')).result, 'repeat')
  assert.equal(mem.hGet(AIK.finds(2), coffee.key), '2')
  assert.ok(mem.expiresAt.has(AIK.finds(2)))

  as('t2_alice', 't3_post2')
  assert.equal(xOf(await state()), undefined, 'no spoiler while playing')
  err(await route(), 409, 'closed')
  const last = await play(['Coffee'])
  const x = xOf(last)
  assert.ok(x?.impact, JSON.stringify(last.extras))
  assert.equal(x.impact.rank, 1)
  assert.equal(x.impact.label, 'Coffee')
  assert.equal(x.impact.answer, 'Coffee')
  assert.equal(x.impact.finds, 3)
  assert.equal(x.impact.coAuthors, coffee.count - 1)
  assert.equal(x.impact.youFound, true)
  assert.deepEqual(xOf(await state()), x)
  assert.deepEqual(ok(await route()), x)

  // A player whose answer missed the board gets nothing.
  as('t2_zed', 't3_post2')
  await play([])
  assert.deepEqual(xOf(await state()), {impact: null})
  assert.deepEqual(ok(await route()), {impact: null})

  // Someone who did not answer yesterday gets nothing either.
  as('t2_nobody', 't3_post2')
  await play([])
  assert.deepEqual(xOf(await state()), {impact: null})
})

test('a tile hidden by moderators is never echoed back', async () => {
  await answerAndRoll(CROWD)
  const coffee = (await getBoard(1))?.tiles.find(t => t.label === 'Coffee')
  assert.ok(coffee)
  await removeTile(1, coffee.key)
  as('t2_alice', 't3_post2')
  const last = await play([])
  assert.deepEqual(xOf(last), {impact: null})
})

test('route: login and rate limit', async () => {
  await answerAndRoll(CROWD)
  as(undefined, 't3_post2')
  err(await route(), 401, 'login_required')
  as('t2_alice', 't3_post2')
  await play([])
  for (let i = 0; i < IMPACT_READS_PER_MINUTE; i++) ok(await route())
  err(await route(), 429, 'rate_limited')
})

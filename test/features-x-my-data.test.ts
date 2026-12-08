// Feature tests: my-data (privacy panel). Pure helpers are unit-tested; the info and export
// routes are exercised end to end through the real router (src/server/server.ts) with the
// in-memory Redis/Reddit mocks, including a real answer → rollover → guess flow. The feature
// module is imported for its side-effect registration (the registry index does not list it yet).
// Calls the shared mock lacks are patched locally.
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
import '../src/server/features/my-data.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildExport,
  categories,
  exportWindow,
  MDK,
  parseGame,
  parseResult,
  parseStreak,
  retentionDays,
} from '../src/server/features/my-data.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
} from '../src/shared/api.ts'
import {
  agoraLocalKeys,
  exportFileName,
  isAgoraLocalKey,
  MY_DATA_EXPORTS_PER_MINUTE,
  MY_DATA_WINDOW_DAYS,
  MyDataEndpoint,
  type MyDataExport,
  type MyDataInfoRsp,
} from '../src/shared/features/my-data.ts'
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

/** Redis calls other features (loaded by the router) make that the shared mock lacks. */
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
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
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

const info = () => get<MyDataInfoRsp | ErrorRsp>(MyDataEndpoint.Info)
const exportData = () => get<MyDataExport | ErrorRsp>(MyDataEndpoint.Export)
const answer = (text: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: text})
const guess = (text: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: text})

/** 22 answers: enough for a real (non-seeded) board. Alice answers Coffee. */
const CROWD: [string, string][] = [
  ...Array.from(
    {length: 9},
    (_, i) => [`t2_c${i}`, 'Coffee'] as [string, string],
  ),
  ...Array.from({length: 6}, (_, i) => [`t2_t${i}`, 'Tea'] as [string, string]),
  ...Array.from(
    {length: 4},
    (_, i) => [`t2_w${i}`, 'Water'] as [string, string],
  ),
  ['t2_j0', 'Juice'],
  ['t2_j1', 'Juice'],
]

async function answerCrowd(): Promise<void> {
  as('t2_alice')
  ok(await answer('coffee'))
  for (const [u, text] of CROWD) {
    as(u)
    ok(await answer(text))
  }
}

/** Versions of every key outside this feature's namespace (to prove read-only). */
function coreVersions(): Map<string, number> {
  const out = new Map<string, number>()
  for (const k of mem.data.keys()) {
    if (!k.startsWith('agora:f:my-data:')) out.set(k, mem.version(k))
  }
  return out
}

// ------------------------------------------------------------------ pure helpers

test('exportWindow covers the last 30 days, clamped at day 1', () => {
  assert.deepEqual(exportWindow(1), {from: 1, to: 1})
  assert.deepEqual(exportWindow(30), {from: 1, to: 30})
  assert.deepEqual(exportWindow(45), {from: 16, to: 45})
  assert.deepEqual(exportWindow(10, 3), {from: 8, to: 10})
  assert.deepEqual(exportWindow(0), {from: 1, to: 1})
  assert.deepEqual(exportWindow(Number.NaN), {from: 1, to: 1})
  assert.deepEqual(exportWindow(5, -2), {from: 5, to: 5})
  const w = exportWindow(100)
  assert.equal(w.to - w.from + 1, MY_DATA_WINDOW_DAYS)
})

test('local storage key filter only matches Agora keys', () => {
  assert.equal(isAgoraLocalKey('agora:prefs:v1'), true)
  assert.equal(isAgoraLocalKey('agora:hints'), true)
  assert.equal(isAgoraLocalKey('agora-tour'), true)
  assert.equal(isAgoraLocalKey('agora_x'), true)
  assert.equal(isAgoraLocalKey('agora.x'), true)
  assert.equal(isAgoraLocalKey('agora'), true)
  assert.equal(isAgoraLocalKey('agoraphobia'), false)
  assert.equal(isAgoraLocalKey('xagora:prefs'), false)
  assert.equal(isAgoraLocalKey('AGORA:prefs'), false)
  assert.equal(isAgoraLocalKey(''), false)
  assert.deepEqual(
    agoraLocalKeys(['other', 'agora:b', 'agora:a', 'agora:a', 'agoraphobia']),
    ['agora:a', 'agora:b'],
  )
  assert.deepEqual(agoraLocalKeys([]), [])
})

test('exportFileName is safe and stable', () => {
  assert.equal(
    exportFileName('AskAgora', 12),
    'agora-my-data-r-askagora-day-12.json',
  )
  assert.equal(
    exportFileName('../evil/..', 3),
    'agora-my-data-r-evil-day-3.json',
  )
  assert.equal(exportFileName('', -1), 'agora-my-data-r-sub-day-0.json')
  assert.equal(exportFileName('a b', 1.5), 'agora-my-data-r-a-b-day-0.json')
})

test('parseResult tolerates junk and clamps values', () => {
  assert.equal(parseResult(undefined), null)
  assert.equal(parseResult('not json'), null)
  assert.equal(parseResult('[1]'), null)
  assert.deepEqual(
    parseResult(
      JSON.stringify({
        answer: 'coffee',
        label: 'Coffee',
        rank: 1,
        share: 43.4,
        onBoard: true,
        status: 'ranked',
      }),
    ),
    {status: 'ranked', label: 'Coffee', rank: 1, share: 43, onBoard: true},
  )
  assert.deepEqual(
    parseResult(JSON.stringify({rank: 0, share: 400, status: 'weird'})),
    {status: null, label: null, rank: null, share: 100, onBoard: null},
  )
})

test('parseGame keeps only well-formed fields', () => {
  assert.equal(parseGame(2, null), null)
  assert.equal(parseGame(2, '{'), null)
  assert.equal(parseGame(2, JSON.stringify({status: 'nope'})), null)
  const at = Date.UTC(2026, 0, 2, 3, 4, 5)
  assert.deepEqual(
    parseGame(
      2,
      JSON.stringify({
        found: ['coffee', 3, null],
        misses: ['zz', 7],
        missKeys: ['zz'],
        history: ['hit', 'bad', 'miss'],
        status: 'lost',
        finishedAt: at,
        strikesMax: 3,
      }),
    ),
    {
      day: 2,
      status: 'lost',
      found: ['coffee', '3'],
      misses: ['zz'],
      history: ['hit', 'miss'],
      strikesMax: 3,
      finishedAt: new Date(at).toISOString(),
    },
  )
  const long = parseGame(
    1,
    JSON.stringify({
      status: 'playing',
      misses: Array(500).fill('x'.repeat(999)),
    }),
  )
  assert.equal(long?.misses.length, 64)
  assert.equal(long?.misses[0]?.length, 300)
  assert.equal(long?.finishedAt, null)
  assert.equal(long?.strikesMax, null)
})

test('parseStreak and categories', () => {
  assert.equal(parseStreak({}), null)
  assert.equal(parseStreak(null), null)
  assert.deepEqual(parseStreak({current: '3', best: 'x', lastDay: '9'}), {
    current: 3,
    best: 0,
    lastDay: 9,
  })
  assert.equal(retentionDays, Math.round(userDataTtlSeconds / 86_400))
  const cats = categories(7)
  assert.deepEqual(
    cats.map(c => c.id),
    ['answers', 'results', 'guesses', 'scores', 'streak', 'local'],
  )
  for (const c of cats.filter(x => x.id !== 'local')) {
    assert.match(c.retention, /7 days/)
  }
})

// ------------------------------------------------------------------ routes

test('info works logged out and logged in', async () => {
  as(undefined)
  const out = ok(await info())
  assert.equal(out.loggedIn, false)
  assert.equal(out.retentionDays, retentionDays)
  assert.equal(out.windowDays, MY_DATA_WINDOW_DAYS)
  assert.equal(out.categories.length, 6)
  as('t2_alice')
  assert.equal(ok(await info()).loggedIn, true)
})

test('export needs a login and wrong methods are not found', async () => {
  as(undefined)
  err(await exportData(), 401, 'login_required')
  as('t2_alice')
  const r = await post<ErrorRsp>(MyDataEndpoint.Export, {})
  assert.notEqual(r.status, 200)
})

test('empty export for a new player', async () => {
  const out = ok(await exportData())
  assert.equal(out.format, 'agora-my-data')
  assert.equal(out.version, 1)
  assert.equal(out.subreddit, 'testsub')
  assert.deepEqual(out.user, {id: 't2_alice', username: 'name_t2_alice'})
  assert.equal(out.fromDay, 1)
  assert.equal(out.toDay, 1)
  assert.deepEqual(out.answers, [])
  assert.deepEqual(out.games, [])
  assert.equal(out.streak, null)
  assert.equal(out.legacyUsername, null)
  assert.ok(out.notes.length > 0)
  assert.ok(!Number.isNaN(Date.parse(out.generatedAt)))
})

test('end to end: answer, rollover, play, then export only my records', async () => {
  await answerCrowd()
  // Before rollover: the open day's answer, with no result yet.
  as('t2_alice')
  const early = ok(await exportData())
  const stored = await redis.hGet(K.answers(1), 't2_alice')
  assert.equal(stored?.toLowerCase(), 'coffee')
  assert.deepEqual(
    early.answers.map(a => [a.day, a.answer, a.result]),
    [[1, stored, null]],
  )
  assert.ok(early.answers[0]?.prompt)

  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  const b = await getBoard(1)
  assert.equal(b?.seeded, false)

  as('t2_alice', 't3_post2')
  ok(await answer('Tea'))
  ok(await guess('Coffee'))
  ok(await guess('zzzz one'))
  ok(await guess('zzzz two'))
  const last = ok(await guess('zzzz three'))
  assert.equal(last.state.status, 'lost')

  // Someone else's records must never appear.
  as('t2_t0', 't3_post2')
  ok(await guess('Tea'))

  as('t2_alice', 't3_post2')
  const before = coreVersions()
  const out = ok(await exportData())
  assert.deepEqual(coreVersions(), before, 'export is read-only on core keys')

  assert.equal(out.fromDay, 1)
  assert.equal(out.toDay, 2)
  // Newest first.
  assert.deepEqual(
    out.answers.map(a => [a.day, a.answer]),
    [
      [2, await redis.hGet(K.answers(2), 't2_alice')],
      [1, stored],
    ],
  )
  const day1 = out.answers[1]
  assert.equal(day1?.result?.status, 'ranked')
  assert.equal(day1?.result?.rank, 1)
  assert.equal(day1?.result?.label, 'Coffee')
  assert.equal(day1?.result?.onBoard, true)
  assert.equal(out.answers[0]?.result, null)

  assert.equal(out.games.length, 1)
  const g = out.games[0]
  assert.ok(g)
  assert.equal(g.day, 2)
  assert.equal(g.status, 'lost')
  assert.equal(g.found.length, 1)
  assert.deepEqual(
    g.misses.map(m => m.toLowerCase()),
    ['zzzz one', 'zzzz two', 'zzzz three'],
  )
  assert.deepEqual(g.history, ['hit', 'miss', 'miss', 'miss'])
  assert.equal(typeof g.score, 'number')
  assert.equal(g.score, await redis.zScore(K.leaderboard(2), 't2_alice'))
  assert.equal(g.leaderboardName, 'name_t2_alice')
  assert.ok(g.finishedAt)
  assert.deepEqual(out.streak, {current: 1, best: 1, lastDay: 2})

  const json = JSON.stringify(out)
  assert.ok(!json.includes('t2_t0'), 'no other user ids')
  assert.ok(!json.includes('t2_c0'))
})

test('export is rate limited per user with an expiring bucket', async () => {
  for (let i = 0; i < MY_DATA_EXPORTS_PER_MINUTE; i++) ok(await exportData())
  err(await exportData(), 429, 'rate_limited')
  const minute = Math.floor(Date.now() / 60_000)
  const key = [MDK.rate('t2_alice', minute), MDK.rate('t2_alice', minute - 1)]
  assert.ok(key.some(k => mem.ttls.get(k) === 120))
  assert.ok(key.every(k => k.startsWith('agora:f:my-data:')))
  as('t2_bob')
  ok(await exportData())
})

test('buildExport respects the 30-day window and survives junk records', async () => {
  const u = 't2_alice'
  await redis.hSet(K.answers(5), {[u]: 'too old'})
  await redis.hSet(K.answers(11), {[u]: 'first in window'})
  await redis.hSet(K.dayMeta(11), {prompt: 'Best snack?'})
  await redis.hSet(K.yourAnswer(11), {[u]: 'not json'})
  await redis.set(K.guess(20, u), '{broken')
  await redis.zAdd(K.leaderboard(20), {member: u, score: 42})
  await redis.set(
    K.guess(25, u),
    JSON.stringify({status: 'playing', found: []}),
  )
  await redis.hSet(K.usernames, {[u]: 'old_name'})
  await redis.hSet(K.streak(u), {current: '2', best: '5', lastDay: '39'})
  await redis.hSet(K.answers(40), {t2_other: 'not mine'})

  const out = await buildExport(
    {userId: u, username: 'alice', subreddit: 'testsub', currentDay: 40},
    Date.UTC(2026, 11, 6),
  )
  assert.equal(out.fromDay, 11)
  assert.equal(out.toDay, 40)
  assert.equal(out.generatedAt, '2026-12-06T00:00:00.000Z')
  assert.deepEqual(out.answers, [
    {day: 11, prompt: 'Best snack?', answer: 'first in window', result: null},
  ])
  assert.deepEqual(
    out.games.map(g => [g.day, g.status, g.score]),
    [
      [25, 'playing', null],
      [20, 'unknown', 42],
    ],
  )
  assert.deepEqual(out.streak, {current: 2, best: 5, lastDay: 39})
  assert.equal(out.legacyUsername, 'old_name')
})

test('buildExport keeps going when a redis read fails', async () => {
  const u = 't2_alice'
  await redis.hSet(K.answers(1), {[u]: 'hello'})
  const real = redis.zScore.bind(redis)
  stub(redis, 'zScore', async () => {
    throw Error('boom')
  })
  try {
    const out = await buildExport({
      userId: u,
      username: null,
      subreddit: 's',
      currentDay: 1,
    })
    assert.equal(out.answers[0]?.answer, 'hello')
    assert.deepEqual(out.games, [])
  } finally {
    stub(redis, 'zScore', real)
  }
})

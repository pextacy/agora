// Feature tests: originality ("Original thinker"). Pure helpers are unit-tested; the rollover
// hook, state extras and routes are exercised end to end through the real router
// (src/server/server.ts) with the in-memory Redis/Reddit mocks. The feature module is imported
// for its side-effect registration (the registry index does not list it yet). Calls the shared
// mock lacks are patched locally.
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
import '../src/server/features/originality.ts'
import {answerKey} from '../src/cluster/index.ts'
import type {Cluster} from '../src/cluster/types.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {
  getBoard,
  type StoredBoard,
  saveModDecisions,
} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  creditDay,
  displayAnswer,
  findOriginals,
  isUnseen,
  OK,
  parseCount,
  parseRecent,
  pushRecent,
  READS_PER_MINUTE,
  type StoredItem,
  statsOf,
  WRITES_PER_MINUTE,
} from '../src/server/features/originality.ts'
import type {RolloverCtx} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  ORIGINALITY_MIN_ANSWERS,
  ORIGINALITY_RECENT_MAX,
  type OriginalityClearRsp,
  OriginalityEndpoint,
  type OriginalityExtras,
  type OriginalityMeRsp,
  type OriginalitySeenRsp,
  originalityPercent,
  thinkerTitle,
} from '../src/shared/features/originality.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'originality'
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

const state = async () => ok(await get<StateRsp>(Endpoint.State))
const answer = (text: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: text})
const me = () => get<OriginalityMeRsp | ErrorRsp>(OriginalityEndpoint.Me)
const seen = () =>
  post<OriginalitySeenRsp | ErrorRsp>(OriginalityEndpoint.Seen, {})
const clear = (body: unknown) =>
  post<OriginalityClearRsp | ErrorRsp>(OriginalityEndpoint.Clear, body)
const xOf = (s: StateRsp) => s.extras?.[ID] as OriginalityExtras | undefined

/** 22 answers: enough for a real (non-seeded) board. Zed gives a one-of-a-kind answer. */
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
  ['t2_zed', 'Kombucha mushroom'],
]

async function answerCrowd(alice: string, postId = 't3_post1') {
  as('t2_alice', postId)
  ok(await answer(alice))
  for (const [u, text] of CROWD) {
    as(u, postId)
    ok(await answer(text))
  }
}

// ------------------------------------------------------------------ fixtures

function board(over: Partial<StoredBoard> = {}): StoredBoard {
  return {
    day: 1,
    prompt: 'Best drink?',
    seeded: true,
    total: 0,
    tiles: [],
    removed: [],
    ...over,
  }
}

function rctx(
  day: number,
  answers: Record<string, string>,
  ranked: Cluster[] = [],
): RolloverCtx {
  return {
    fromDay: day,
    toDay: day + 1,
    board: board({day, prompt: `Prompt ${day}`}),
    ranked,
    answers,
    newPostId: null,
    now: Date.now(),
  }
}

const cluster = (label: string, variants: Record<string, number>): Cluster => ({
  key: Object.keys(variants)[0] ?? '',
  label,
  count: Object.values(variants).reduce((a, b) => a + b, 0),
  variants,
})

// ------------------------------------------------------------------ pure helpers

test('findOriginals: only answers alone in a group of one', () => {
  const answers = {
    a: 'Coffee',
    b: 'coffee',
    c: 'Durian',
    d: 'Kombucha',
    e: 'Chai',
    f: 'Mate',
  }
  const clusters = [
    cluster('Coffee', {[answerKey('Coffee')]: 2}),
    cluster('Durian', {[answerKey('Durian')]: 1}),
    // Kombucha was merged by mods with something else: a group of two, not original.
    cluster('Kombucha', {[answerKey('Kombucha')]: 1, [answerKey('Kefir')]: 1}),
    cluster('Chai', {[answerKey('Chai')]: 1}),
    // Mate was rejected by mods: absent from clusters.
  ]
  assert.deepEqual([...findOriginals(answers, clusters)].sort(), ['c', 'e'])
  // A key shared by two players never counts, even if the clusters disagree.
  assert.deepEqual([...findOriginals({x: 'Durian', y: 'durian'}, clusters)], [])
  assert.deepEqual([...findOriginals({}, clusters)], [])
  assert.deepEqual([...findOriginals(answers, [])], [])
})

test('parseCount / parseRecent / pushRecent', () => {
  assert.equal(parseCount(undefined), 0)
  assert.equal(parseCount('7'), 7)
  assert.equal(parseCount('-3'), 0)
  assert.equal(parseCount('1.5'), 0)
  assert.equal(parseCount('junk'), 0)

  assert.deepEqual(parseRecent(null), [])
  assert.deepEqual(parseRecent('nope{'), [])
  assert.deepEqual(parseRecent('{"d":1}'), [])
  assert.deepEqual(
    parseRecent(
      JSON.stringify([
        {d: 1, p: 'P1', a: 'one'},
        {d: 0, a: 'bad day'},
        {d: 3, a: 'three'},
        {d: 2, p: 5, a: ''},
        'junk',
      ]),
    ),
    [
      {d: 3, p: '', a: 'three'},
      {d: 1, p: 'P1', a: 'one'},
    ],
  )

  let list: StoredItem[] = []
  for (let d = 1; d <= ORIGINALITY_RECENT_MAX + 2; d++) {
    list = pushRecent(list, {d, p: '', a: `a${d}`})
  }
  assert.equal(list.length, ORIGINALITY_RECENT_MAX)
  assert.equal(list[0]?.d, ORIGINALITY_RECENT_MAX + 2)
  // Same day replaces.
  list = pushRecent(list, {d: list[0]?.d ?? 0, p: '', a: 'again'})
  assert.equal(list.length, ORIGINALITY_RECENT_MAX)
  assert.equal(list[0]?.a, 'again')
})

test('statsOf / isUnseen / percent / titles', () => {
  assert.deepEqual(statsOf({}), {
    originals: 0,
    days: 0,
    percent: 0,
    lastDay: null,
  })
  assert.deepEqual(statsOf({o: '3', d: '4', last: '9'}), {
    originals: 3,
    days: 4,
    percent: 75,
    lastDay: 9,
  })
  // Never more originals than days.
  assert.equal(statsOf({o: '5', d: '2'}).originals, 2)
  assert.equal(isUnseen({o: '1', d: '1', last: '3'}), true)
  assert.equal(isUnseen({o: '1', d: '1', last: '3', seen: '3'}), false)
  assert.equal(isUnseen({d: '1'}), false)

  assert.equal(originalityPercent(0, 0), 0)
  assert.equal(originalityPercent(1, 3), 33)
  assert.equal(originalityPercent(5, 2), 100)
  const s = (originals: number, days: number) => ({
    originals,
    days,
    percent: originalityPercent(originals, days),
    lastDay: null,
  })
  assert.equal(thinkerTitle(s(0, 4)), 'Crowd thinker')
  assert.equal(thinkerTitle(s(1, 4)), 'Spark of originality')
  assert.equal(thinkerTitle(s(3, 20)), 'Independent mind')
  assert.equal(thinkerTitle(s(10, 40)), 'Original thinker')
  assert.equal(thinkerTitle(s(4, 6)), 'Free spirit')
})

test('displayAnswer cleans text and drops what the filter now rejects', () => {
  assert.equal(displayAnswer('  Durian   smoothie '), 'Durian smoothie')
  assert.equal(displayAnswer(''), null)
  assert.equal(displayAnswer('call me at 555-123-4567'), null)
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: every route answers 401 login_required; no extras', async () => {
  as(undefined)
  err(await me(), 401, 'login_required')
  err(await seen(), 401, 'login_required')
  err(await clear({confirm: true}), 401, 'login_required')
  assert.equal(xOf(await state()), undefined)
})

test('fresh player: empty stats', async () => {
  const out = ok(await me())
  assert.deepEqual(out.stats, {
    originals: 0,
    days: 0,
    percent: 0,
    lastDay: null,
  })
  assert.deepEqual(out.recent, [])
  assert.equal(out.unseen, false)
  assert.deepEqual(xOf(await state()), {
    originals: 0,
    days: 0,
    percent: 0,
    lastDay: null,
    unseen: false,
  })
})

test('rollover credits one-of-a-kind answers on a real board', async () => {
  await answerCrowd('Durian smoothie')
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  assert.equal((await getBoard(1))?.seeded, false)

  as('t2_alice', 't3_post2')
  const x = xOf(await state())
  assert.deepEqual(x, {
    originals: 1,
    days: 1,
    percent: 100,
    lastDay: 1,
    unseen: true,
  })
  const out = ok(await me())
  assert.equal(out.stats.originals, 1)
  assert.equal(out.recent.length, 1)
  assert.equal(out.recent[0]?.day, 1)
  assert.equal(out.recent[0]?.answer, 'Durian smoothie')
  assert.ok(out.recent[0]?.prompt)
  // Never another player's unique answer.
  assert.ok(!JSON.stringify(out).includes('Kombucha'))
  assert.deepEqual(out.lastClosed, {
    day: 1,
    answers: CROWD.length + 1,
    originals: 2,
    counted: true,
  })
  assert.equal(out.unseen, true)
  assert.equal(mem.ttls.get(OK.user('t2_alice')), userDataTtlSeconds)

  // Seen clears the badge.
  ok(await seen())
  assert.equal(xOf(await state())?.unseen, false)
  assert.equal(ok(await me()).unseen, false)

  // Zed is original too; a coffee drinker counted a day without an original.
  as('t2_zed', 't3_post2')
  const zed = ok(await me())
  assert.equal(zed.stats.originals, 1)
  assert.equal(zed.recent[0]?.answer, 'Kombucha mushroom')
  assert.ok(!JSON.stringify(zed).includes('Durian'))
  as('t2_c0', 't3_post2')
  const c0 = ok(await me())
  assert.deepEqual(c0.stats, {originals: 0, days: 1, percent: 0, lastDay: null})
  assert.deepEqual(c0.recent, [])
  assert.equal(c0.unseen, false)

  // Players who did not answer have nothing.
  as('t2_nobody', 't3_post2')
  assert.equal(ok(await me()).stats.days, 0)
})

test('mod merges make a group non-original; rejected answers never count', async () => {
  await answerCrowd('Durian smoothie')
  await saveModDecisions(1, {
    rejected: [answerKey('Kombucha mushroom')],
    merges: [[answerKey('Durian smoothie'), answerKey('Juice')]],
  })
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post2')
  const a = ok(await me())
  assert.equal(a.stats.originals, 0)
  assert.equal(a.stats.days, 1)
  as('t2_zed', 't3_post2')
  assert.equal(ok(await me()).stats.originals, 0)
})

test('seeded day with enough answers still credits originals', async () => {
  const day1: [string, string][] = [
    ['t2_alice', 'Durian'],
    ['t2_b', 'Coffee'],
    ['t2_c', 'coffee'],
    ['t2_d', 'Tea'],
    ['t2_e', 'Teas'],
    ['t2_f', 'Kombucha'],
  ]
  for (const [u, text] of day1) {
    as(u)
    ok(await answer(text))
  }
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  assert.equal((await getBoard(1))?.seeded, true)
  as('t2_alice', 't3_post2')
  assert.equal(ok(await me()).stats.originals, 1)
  as('t2_b', 't3_post2')
  assert.equal(ok(await me()).stats.originals, 0)
  as('t2_d', 't3_post2')
  assert.equal(ok(await me()).stats.originals, 0, 'tea = teas')
  as('t2_f', 't3_post2')
  assert.equal(ok(await me()).stats.originals, 1)
})

test('days with too few answers do not count', async () => {
  ok(await answer('Durian'))
  as('t2_bob')
  ok(await answer('Coffee'))
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post2')
  const out = ok(await me())
  assert.deepEqual(out.stats, {
    originals: 0,
    days: 0,
    percent: 0,
    lastDay: null,
  })
  assert.deepEqual(out.lastClosed, {
    day: 1,
    answers: 2,
    originals: 0,
    counted: false,
  })
  assert.ok(ORIGINALITY_MIN_ANSWERS > 2)
})

test('creditDay is idempotent and resumes after running out of time', async () => {
  const answers = {
    t2_a: 'Durian',
    t2_b: 'Coffee',
    t2_c: 'coffee',
    t2_d: 'Kombucha',
    t2_e: 'Tea',
    t2_f: 'tea',
  }
  const c = rctx(4, answers)
  assert.deepEqual(await creditDay(c, -1), {
    originals: 2,
    counted: 0,
    complete: false,
  })
  assert.equal(await redis.hGet(OK.user('t2_a'), 'd'), undefined)
  assert.deepEqual(await creditDay(c), {
    originals: 2,
    counted: 6,
    complete: true,
  })
  await creditDay(c)
  await creditDay(c)
  const h = await redis.hGetAll(OK.user('t2_a'))
  assert.equal(h.d, '1')
  assert.equal(h.o, '1')
  assert.equal(h.last, '4')
  assert.deepEqual(parseRecent(h.r), [{d: 4, p: 'Prompt 4', a: 'Durian'}])
  assert.equal((await redis.hGetAll(OK.user('t2_b'))).o, undefined)
  assert.ok(mem.ttls.get(OK.credited(4)))
  assert.equal(mem.ttls.get(OK.dayStats(4)), userDataTtlSeconds)
})

test('the rollover hook uses the core ranked clusters when present', async () => {
  const answers = {
    t2_a: 'Durian',
    t2_b: 'Coffee',
    t2_c: 'Kombucha',
    t2_d: 'Tea',
    t2_e: 'Water',
  }
  // Core says Durian and Kombucha were merged; Water rejected (absent).
  const ranked = [
    cluster('Durian', {
      [answerKey('Durian')]: 1,
      [answerKey('Kombucha')]: 1,
    }),
    cluster('Coffee', {[answerKey('Coffee')]: 1}),
    cluster('Tea', {[answerKey('Tea')]: 1}),
  ]
  const out = await creditDay(rctx(2, answers, ranked))
  assert.equal(out.originals, 2)
  const orig = async (u: string) => (await redis.hGetAll(OK.user(u))).o ?? '0'
  assert.equal(await orig('t2_a'), '0')
  assert.equal(await orig('t2_c'), '0')
  assert.equal(await orig('t2_b'), '1')
  assert.equal(await orig('t2_d'), '1')
  assert.equal(await orig('t2_e'), '0')
})

test('recent keeps only the last five, newest first, with a lifetime percent', async () => {
  const filler = {t2_x1: 'Coffee', t2_x2: 'coffee', t2_x3: 'Tea', t2_x4: 'tea'}
  for (let d = 1; d <= 8; d++) {
    const mine = d % 4 === 0 ? 'Coffee' : `Unique thing ${d}`
    await creditDay(rctx(d, {...filler, t2_alice: mine}))
  }
  const out = ok(await me())
  // Days 4 and 8: alice said Coffee with two others.
  assert.deepEqual(out.stats, {
    originals: 6,
    days: 8,
    percent: 75,
    lastDay: 7,
  })
  assert.deepEqual(
    out.recent.map(r => r.day),
    [7, 6, 5, 3, 2],
  )
  assert.equal(out.recent[0]?.answer, 'Unique thing 7')
  assert.equal(out.recent[0]?.prompt, 'Prompt 7')
})

test('clear needs confirmation and forgets the record', async () => {
  await creditDay(
    rctx(1, {
      t2_alice: 'Durian',
      t2_b: 'Coffee',
      t2_c: 'coffee',
      t2_d: 'Tea',
      t2_e: 'tea',
    }),
  )
  assert.equal(ok(await me()).stats.originals, 1)
  err(await clear({}), 400, 'empty')
  err(await clear({confirm: 'yes'}), 400, 'empty')
  assert.deepEqual(ok(await clear({confirm: true})), {cleared: true})
  const out = ok(await me())
  assert.equal(out.stats.days, 0)
  assert.deepEqual(out.recent, [])
  assert.equal(await redis.exists(OK.user('t2_alice')), 0)
})

test('seen is a no-op without a new original and never creates a record', async () => {
  ok(await seen())
  assert.equal(await redis.exists(OK.user('t2_alice')), 0)
})

test('reads and writes are rate limited per user', async () => {
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await me())
  err(await me(), 429, 'rate_limited')
  as('t2_bob')
  ok(await me())
  for (let i = 0; i < WRITES_PER_MINUTE; i++) ok(await seen())
  err(await seen(), 429, 'rate_limited')
  err(await clear({confirm: true}), 429, 'rate_limited')
})

test('corrupt stored data never breaks the routes or the state', async () => {
  await redis.hSet(OK.user('t2_alice'), {
    o: 'x',
    d: '-4',
    last: '{',
    r: 'not json',
  })
  const out = ok(await me())
  assert.deepEqual(out.stats, {
    originals: 0,
    days: 0,
    percent: 0,
    lastDay: null,
  })
  assert.deepEqual(out.recent, [])
  assert.equal(xOf(await state())?.originals, 0)
})

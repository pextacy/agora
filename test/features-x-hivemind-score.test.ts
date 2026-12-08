// Feature tests: hivemind-score ("in sync with the crowd"). Pure helpers are unit-tested; the
// rollover hook, state extras and routes are exercised end to end through the real router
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
import '../src/server/features/hivemind-score.ts'
import type {Cluster} from '../src/cluster/types.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, removeTile, type StoredBoard} from '../src/server/board.ts'
import {
  crowdSyncOf,
  HMK,
  liveDay,
  pageOf,
  parseDay,
  parseLimit,
  parsePositiveInt,
  READS_PER_MINUTE,
  recordDay,
  recordsOf,
  type StoredDay,
  scoreAnswer,
  scoreDay,
  shareTenths,
  summarise,
  syncStreak,
  WRITES_PER_MINUTE,
} from '../src/server/features/hivemind-score.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  emptyHivemindSummary,
  formatShare,
  HIVEMIND_MAX_DAYS,
  HIVEMIND_MAX_PAGE,
  HIVEMIND_PAGE_SIZE,
  HivemindEndpoint,
  type HivemindExtras,
  type HivemindHistoryRsp,
  type HivemindResetRsp,
  hivemindOutcomeBadge,
  hivemindOutcomeText,
  hivemindTitle,
} from '../src/shared/features/hivemind-score.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'hivemind-score'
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

/** Redis calls the shared mock lacks (used by this feature or others loaded by the router). */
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
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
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
const history = (q = '') =>
  get<HivemindHistoryRsp | ErrorRsp>(`${HivemindEndpoint.History}${q}`)
const reset = (body: unknown) =>
  post<HivemindResetRsp | ErrorRsp>(HivemindEndpoint.Reset, body)
const xOf = (s: StateRsp) => s.extras?.[ID] as HivemindExtras | undefined

/** 22 answers: enough for a real (non-seeded) board. Alice answers Coffee, Zed a rare one. */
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
  ['t2_zed', 'Xylophone quartet'],
]

async function answerCrowd(postId = 't3_post1'): Promise<void> {
  as('t2_alice', postId)
  ok(await answer('coffee'))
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
    seeded: false,
    total: 100,
    tiles: [
      {
        key: 'coffee',
        label: 'Coffee',
        count: 40,
        share: 40,
        aliases: ['coffee'],
      },
      {key: 'tea', label: 'Tea', count: 30, share: 30, aliases: ['tea']},
    ],
    removed: [],
    ...over,
  }
}

const ranked: Cluster[] = [
  {key: 'coffee', label: 'Coffee', count: 40, variants: {coffee: 40}},
  {key: 'tea', label: 'Tea', count: 30, variants: {tea: 30}},
  {key: 'juice', label: 'Juice', count: 5, variants: {juice: 5}},
]

const rec = (o: StoredDay['o'], extra: Partial<StoredDay> = {}): StoredDay => ({
  o,
  a: 'x',
  p: 'P',
  sh: 100,
  ...extra,
})

// ------------------------------------------------------------------ shared helpers

test('formatShare / titles / outcome texts', () => {
  assert.equal(formatShare(40), '40%')
  assert.equal(formatShare(12.34), '12.3%')
  assert.equal(formatShare(Number.NaN), '0%')
  const s = (days: number, syncPct: number) => ({
    ...emptyHivemindSummary(),
    days,
    syncPct,
  })
  assert.equal(hivemindTitle(s(2, 100)), 'Warming up')
  assert.equal(hivemindTitle(s(5, 80)), 'Queen of the hive')
  assert.equal(hivemindTitle(s(5, 60)), 'Worker bee')
  assert.equal(hivemindTitle(s(5, 40)), 'Drifting with the swarm')
  assert.equal(hivemindTitle(s(5, 20)), 'Free thinker')
  assert.equal(hivemindTitle(s(5, 0)), 'Lone wolf')
  const day = {
    day: 1,
    prompt: 'P',
    answer: 'a',
    label: 'A',
    rank: 2,
    share: 12.5,
    crowdSync: 50,
  }
  assert.equal(
    hivemindOutcomeText({...day, outcome: 'sync'}),
    'In sync · #2 on the board · 12.5% said it too',
  )
  assert.equal(
    hivemindOutcomeText({...day, outcome: 'sync', rank: null}),
    'In sync · on the board · 12.5% said it too',
  )
  assert.match(hivemindOutcomeText({...day, outcome: 'off'}), /Off the board/)
  assert.match(hivemindOutcomeText({...day, outcome: 'hidden'}), /moderators/)
  assert.match(hivemindOutcomeText({...day, outcome: 'unranked'}), /one-off/)
  assert.equal(hivemindOutcomeBadge('sync'), 'In sync')
  assert.equal(hivemindOutcomeBadge('unranked'), 'One-off')
})

// ------------------------------------------------------------------ pure server helpers

test('shareTenths clamps and handles empty totals', () => {
  assert.equal(shareTenths(40, 100), 400)
  assert.equal(shareTenths(1, 3), 333)
  assert.equal(shareTenths(5, 0), 0)
  assert.equal(shareTenths(0, 10), 0)
  assert.equal(shareTenths(20, 10), 1000)
})

test('scoreAnswer: sync, off-board, unranked, hidden', () => {
  assert.deepEqual(scoreAnswer('Coffees', board(), ranked), {
    o: 'sync',
    a: 'Coffees',
    p: 'Best drink?',
    l: 'Coffee',
    r: 1,
    sh: 400,
    k: 'coffee',
  })
  assert.deepEqual(scoreAnswer('juice', board(), ranked), {
    o: 'off',
    a: 'Juice',
    p: 'Best drink?',
    l: 'Juice',
    sh: 50,
    k: 'juice',
  })
  assert.deepEqual(scoreAnswer('xylophone', board(), ranked), {
    o: 'unranked',
    a: 'Xylophone',
    p: 'Best drink?',
    sh: 0,
  })
  // A tile hidden before publish never counts as in sync; ranks skip it.
  const hidden = board({removed: ['coffee']})
  assert.equal(scoreAnswer('coffee', hidden, ranked).o, 'hidden')
  assert.equal(scoreAnswer('tea', hidden, ranked).r, 1)
  // Long answers are capped.
  assert.ok(scoreAnswer('a'.repeat(80), board(), ranked).a.length <= 30)
})

test('parseDay validates and clamps', () => {
  assert.equal(parseDay(null), null)
  assert.equal(parseDay('{bad'), null)
  assert.equal(parseDay('"str"'), null)
  assert.equal(parseDay(JSON.stringify({o: 'nope', a: 'x'})), null)
  assert.equal(parseDay(JSON.stringify({o: 'sync'})), null)
  assert.deepEqual(parseDay(JSON.stringify({o: 'sync', a: 'x', sh: 5000})), {
    o: 'sync',
    a: 'x',
    p: '',
    sh: 1000,
  })
  // Labels only for sync/off; ranks only for sync and positive ints.
  assert.deepEqual(
    parseDay(JSON.stringify({o: 'unranked', a: 'x', l: 'L', r: 2, sh: 3})),
    {o: 'unranked', a: 'x', p: '', sh: 3},
  )
  assert.equal(
    parseDay(JSON.stringify({o: 'sync', a: 'x', r: 1.5}))?.r,
    undefined,
  )
  assert.equal(parseDay(JSON.stringify({o: 'sync', a: 'x', r: 3}))?.r, 3)
})

test('recordsOf / syncStreak / summarise', () => {
  const hash = {
    n: '4',
    s: '3',
    sh: '1234',
    'd:5': JSON.stringify(rec('sync')),
    'd:4': JSON.stringify(rec('sync')),
    'd:2': JSON.stringify(rec('sync')),
    'd:1': JSON.stringify(rec('off')),
    'd:x': 'junk',
    'd:3': '{bad',
    other: 'x',
  }
  assert.deepEqual(
    recordsOf(hash).map(r => r.day),
    [5, 4, 2, 1],
  )
  // Day 3 skipped: streak is 2.
  assert.equal(syncStreak(recordsOf(hash)), 2)
  assert.equal(syncStreak([]), 0)
  assert.equal(syncStreak([{day: 9, rec: rec('off')}]), 0)
  assert.deepEqual(summarise(hash), {
    days: 4,
    inSync: 3,
    syncPct: 75,
    avgShare: 30.9,
    streak: 2,
  })
  assert.deepEqual(summarise(null), emptyHivemindSummary())
  assert.deepEqual(summarise({n: '-3', s: '9'}), emptyHivemindSummary())
  // inSync never exceeds days.
  assert.equal(summarise({n: '2', s: '9'}).inSync, 2)
})

test('crowdSyncOf', () => {
  assert.equal(crowdSyncOf(null), null)
  assert.equal(crowdSyncOf({answered: '0'}), null)
  assert.equal(crowdSyncOf({answered: '4', sync: '3'}), 75)
  assert.equal(crowdSyncOf({answered: '4'}), 0)
})

test('liveDay applies later mod removals and live ranks', () => {
  const r = rec('sync', {l: 'Tea', r: 2, k: 'tea', sh: 300})
  assert.deepEqual(liveDay(1, r, null, 50), {
    day: 1,
    prompt: 'P',
    answer: 'x',
    outcome: 'sync',
    label: 'Tea',
    rank: 2,
    share: 30,
    crowdSync: 50,
  })
  const coffeeGone = board({removed: ['coffee']})
  assert.equal(liveDay(1, r, coffeeGone, null).rank, 1)
  const teaGone = board({removed: ['tea']})
  const v = liveDay(1, r, teaGone, null)
  assert.equal(v.label, null)
  assert.equal(v.rank, null)
  assert.equal(v.outcome, 'sync')
  // A board of another day is ignored.
  assert.equal(liveDay(2, r, teaGone, null).label, 'Tea')
  assert.equal(liveDay(1, rec('unranked', {sh: 50}), null, null).share, 0)
})

test('parsePositiveInt / parseLimit / pageOf', () => {
  assert.equal(parsePositiveInt(null, 'x'), null)
  assert.equal(parsePositiveInt('', 'x'), null)
  assert.equal(parsePositiveInt('12', 'x'), 12)
  assert.equal(parsePositiveInt(7, 'x'), 7)
  for (const bad of ['0', '-1', '1.5', 'abc', 0, 2.5, '9999999999']) {
    assert.throws(() => parsePositiveInt(bad, 'x'), FeatureError)
  }
  assert.equal(parseLimit(null), HIVEMIND_PAGE_SIZE)
  assert.equal(parseLimit('0'), 1)
  assert.equal(parseLimit('999'), HIVEMIND_MAX_PAGE)
  const all = [5, 4, 3, 2, 1].map(day => ({day}))
  let p = pageOf(all, null, 2)
  assert.deepEqual(
    p.page.map(e => e.day),
    [5, 4],
  )
  assert.equal(p.nextBefore, 4)
  p = pageOf(all, 4, 2)
  assert.deepEqual(
    p.page.map(e => e.day),
    [3, 2],
  )
  p = pageOf(all, 2, 2)
  assert.deepEqual(
    p.page.map(e => e.day),
    [1],
  )
  assert.equal(p.nextBefore, null)
  assert.deepEqual(pageOf([], null, 5), {page: [], nextBefore: null})
})

// ------------------------------------------------------------------ redis-backed helpers

test('recordDay is idempotent, counts atomically and sets a TTL', async () => {
  assert.equal(await recordDay('t2_a', 1, rec('sync', {sh: 400})), true)
  assert.equal(await recordDay('t2_a', 1, rec('sync', {sh: 400})), false)
  assert.equal(await recordDay('t2_a', 2, rec('unranked', {sh: 0})), true)
  const hash = await redis.hGetAll(HMK.user('t2_a'))
  assert.equal(hash.n, '2')
  assert.equal(hash.s, '1')
  assert.equal(hash.sh, '400')
  assert.equal(mem.ttls.get(HMK.user('t2_a')), 30 * 24 * 60 * 60)
})

test('recordDay trims the history list but keeps lifetime totals', async () => {
  const total = HIVEMIND_MAX_DAYS + 10
  for (let d = 1; d <= total; d++) {
    await recordDay('t2_a', d, rec(d % 2 ? 'sync' : 'off'))
  }
  const hash = await redis.hGetAll(HMK.user('t2_a'))
  const days = recordsOf(hash)
  assert.equal(days.length, HIVEMIND_MAX_DAYS)
  assert.equal(days[0]?.day, total)
  assert.equal(summarise(hash).days, total)
})

test('scoreDay: skips seeded boards, respects budget, resumes without double counting', async () => {
  const c = {
    fromDay: 1,
    board: board(),
    ranked,
    answers: {t2_a: 'coffee', t2_b: 'juice', t2_c: 'kazoo'},
  }
  assert.deepEqual(
    await scoreDay({...c, board: board({seeded: true}), ranked: []}),
    {scored: 0, skipped: true},
  )
  await assert.rejects(scoreDay(c, -1), /budget/)
  assert.deepEqual(await scoreDay(c), {scored: 3, skipped: false})
  // Done marker: a retry is a no-op.
  assert.deepEqual(await scoreDay(c), {scored: 0, skipped: true})
  const stats = await redis.hGetAll(HMK.day(1))
  assert.equal(stats.answered, '3')
  assert.equal(stats.sync, '1')
  assert.equal(crowdSyncOf(stats), 33)
  // Even without the marker, per-player guards prevent double counting.
  await redis.hDel(HMK.day(1), ['_done'])
  assert.deepEqual(await scoreDay(c), {scored: 0, skipped: false})
  assert.equal((await redis.hGetAll(HMK.user('t2_a'))).n, '1')
})

// ------------------------------------------------------------------ routes + hooks end to end

test('logged out: state has no extras, routes need login', async () => {
  as(undefined)
  assert.equal(xOf(await state()), undefined)
  err(await history(), 401, 'login_required')
  err(await reset({confirm: true}), 401, 'login_required')
})

test('before any closed day: empty summary', async () => {
  const x = xOf(await state())
  assert.deepEqual(x, {summary: emptyHivemindSummary(), last: null})
  const out = ok(await history())
  assert.deepEqual(out, {
    summary: emptyHivemindSummary(),
    items: [],
    total: 0,
    nextBefore: null,
  })
})

test('rollover scores every answerer against the real board', async () => {
  await answerCrowd()
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  const b = await getBoard(1)
  assert.ok(b)
  assert.equal(b.seeded, false, 'crowd builds a real board')

  as('t2_alice', 't3_post2')
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.summary.days, 1)
  assert.equal(x.summary.inSync, 1)
  assert.equal(x.summary.syncPct, 100)
  assert.equal(x.summary.streak, 1)
  assert.equal(x.summary.avgShare, Math.round((10 / 23) * 1000) / 10)
  assert.equal(x.last?.day, 1)
  assert.equal(x.last?.outcome, 'sync')
  assert.equal(x.last?.label, 'Coffee')
  assert.equal(x.last?.rank, 1)
  assert.equal(x.last?.prompt, b.prompt)
  // Everyone but the rare answer was on the board.
  assert.ok(x.last && x.last.crowdSync !== null && x.last.crowdSync >= 90)

  const out = ok(await history())
  assert.equal(out.total, 1)
  assert.equal(out.items[0]?.answer, 'Coffee')
  assert.deepEqual(out.summary, x.summary)

  // A rare answer is never in sync.
  as('t2_zed', 't3_post2')
  const zed = xOf(await state())
  assert.ok(zed?.last)
  assert.notEqual(zed.last.outcome, 'sync')
  assert.equal(zed.summary.syncPct, 0)
  assert.equal(zed.summary.days, 1)

  // Someone who did not answer has nothing.
  as('t2_nobody', 't3_post2')
  assert.equal(xOf(await state())?.summary.days, 0)
})

test('seeded day: nothing is scored', async () => {
  ok(await answer('Coffee'))
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post2')
  assert.equal(xOf(await state())?.summary.days, 0)
  assert.equal(ok(await history()).total, 0)
})

test('mod removal after rollover hides the label but keeps the score', async () => {
  await answerCrowd()
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  const coffee = (await getBoard(1))?.tiles[0]
  assert.ok(coffee)
  await removeTile(1, coffee.key)

  as('t2_alice', 't3_post2')
  const x = xOf(await state())
  assert.equal(x?.last?.label, null)
  assert.equal(x?.last?.rank, null)
  assert.equal(x?.summary.inSync, 1)
  const item = ok(await history()).items[0]
  assert.equal(item?.label, null)

  // Tea moves up to #1.
  as('t2_t0', 't3_post2')
  assert.equal(ok(await history()).items[0]?.rank, 1)
})

test('history paginates and validates its query', async () => {
  for (let d = 1; d <= 5; d++) {
    await recordDay('t2_alice', d, rec('sync', {a: `A${d}`}))
  }
  let out = ok(await history('?limit=2'))
  assert.deepEqual(
    out.items.map(i => i.day),
    [5, 4],
  )
  assert.equal(out.nextBefore, 4)
  assert.equal(out.total, 5)
  assert.equal(out.summary.streak, 5)
  out = ok(await history(`?limit=2&before=${out.nextBefore}`))
  assert.deepEqual(
    out.items.map(i => i.day),
    [3, 2],
  )
  out = ok(await history('?limit=2&before=2'))
  assert.deepEqual(
    out.items.map(i => i.day),
    [1],
  )
  assert.equal(out.nextBefore, null)
  err(await history('?before=abc'), 400, 'empty')
  err(await history('?limit=-3'), 400, 'empty')
})

test('history reads are rate limited', async () => {
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await history())
  err(await history(), 429, 'rate_limited')
})

test('reset needs confirmation, clears data and is rate limited', async () => {
  await recordDay('t2_alice', 1, rec('sync'))
  await recordDay('t2_alice', 2, rec('off'))
  err(await reset({}), 400, 'empty')
  err(await reset({confirm: 'yes'}), 400, 'empty')
  const out = ok(await reset({confirm: true}))
  assert.equal(out.cleared, 2)
  assert.deepEqual(out.summary, emptyHivemindSummary())
  assert.equal(xOf(await state())?.summary.days, 0)
  assert.equal(ok(await history()).total, 0)
  // Other players are untouched.
  await recordDay('t2_bob', 1, rec('sync'))
  ok(await reset({confirm: true}))
  assert.equal((await redis.hGetAll(HMK.user('t2_bob'))).n, '1')
  for (let i = 2; i < WRITES_PER_MINUTE; i++) ok(await reset({confirm: true}))
  err(await reset({confirm: true}), 429, 'rate_limited')
})

test('state extras survive corrupt stored data', async () => {
  await redis.hSet(HMK.user('t2_alice'), {
    n: 'junk',
    'd:1': '{bad',
    'd:2': JSON.stringify({o: 'sync', a: 'ok', sh: 100}),
  })
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.summary.days, 0)
  assert.equal(x.last?.day, 2)
  assert.equal(x.last?.answer, 'ok')
})

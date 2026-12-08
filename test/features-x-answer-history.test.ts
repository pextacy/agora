// Feature tests: answer-history ("My answers"). Pure helpers are unit-tested; the answer hook,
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
import '../src/server/features/answer-history.ts'
import type {Cluster} from '../src/cluster/types.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, removeTile, type StoredBoard} from '../src/server/board.ts'
import {getDayMeta} from '../src/server/days.ts'
import {
  AHK,
  fromCoreRecord,
  liveOutcome,
  pageOf,
  parseEntry,
  parseLimit,
  parsePositiveInt,
  READS_PER_MINUTE,
  recordAnswer,
  resolveDay,
  resolveResult,
  type StoredEntry,
  sortedEntries,
  WRITES_PER_MINUTE,
} from '../src/server/features/answer-history.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  ANSWER_HISTORY_MAX_ENTRIES,
  ANSWER_HISTORY_MAX_PAGE,
  ANSWER_HISTORY_PAGE_SIZE,
  type AnswerHistoryClearRsp,
  AnswerHistoryEndpoint,
  type AnswerHistoryExtras,
  type AnswerHistoryListRsp,
  type AnswerHistoryRemoveRsp,
  outcomeBadge,
  outcomeText,
} from '../src/shared/features/answer-history.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'answer-history'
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
const list = (q = '') =>
  get<AnswerHistoryListRsp | ErrorRsp>(`${AnswerHistoryEndpoint.List}${q}`)
const remove = (body: unknown) =>
  post<AnswerHistoryRemoveRsp | ErrorRsp>(AnswerHistoryEndpoint.Remove, body)
const clearAll = (body: unknown) =>
  post<AnswerHistoryClearRsp | ErrorRsp>(AnswerHistoryEndpoint.Clear, body)
const xOf = (s: StateRsp) => s.extras?.[ID] as AnswerHistoryExtras | undefined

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
  ['t2_zed', 'Kombucha mushroom'],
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

const entry = (d: number, extra: Partial<StoredEntry> = {}): StoredEntry => ({
  d,
  p: `Prompt ${d}`,
  a: `Answer ${d}`,
  t: 1000 + d,
  ...extra,
})

// ------------------------------------------------------------------ pure helpers

test('parseEntry: valid, junk and bad results', () => {
  assert.equal(parseEntry(null), null)
  assert.equal(parseEntry('nope{'), null)
  assert.equal(parseEntry(JSON.stringify({d: 0, a: 'x'})), null)
  assert.equal(parseEntry(JSON.stringify({d: 1.5, a: 'x'})), null)
  assert.equal(parseEntry(JSON.stringify({d: 2})), null)
  assert.deepEqual(parseEntry(JSON.stringify({d: 2, a: 'x'})), {
    d: 2,
    p: '',
    a: 'x',
    t: 0,
  })
  const withBadRes = parseEntry(
    JSON.stringify({...entry(3), res: {s: 'ranked', l: 'X'}}),
  )
  assert.equal(withBadRes?.res, undefined)
  const good = parseEntry(
    JSON.stringify({
      ...entry(3),
      res: {s: 'ranked', l: 'Tea', r: 2, sh: 140, ob: true, k: 'tea'},
    }),
  )
  assert.deepEqual(good?.res, {
    s: 'ranked',
    l: 'Tea',
    r: 2,
    sh: 100,
    ob: true,
    k: 'tea',
  })
  assert.deepEqual(
    parseEntry(JSON.stringify({...entry(4), res: {s: 'seeded'}}))?.res,
    {s: 'seeded'},
  )
})

test('sortedEntries: newest first, drops junk and mismatched fields', () => {
  const out = sortedEntries({
    '1': JSON.stringify(entry(1)),
    '3': JSON.stringify(entry(3)),
    '2': JSON.stringify(entry(2)),
    '9': JSON.stringify(entry(4)),
    x: 'junk',
  })
  assert.deepEqual(
    out.map(e => e.d),
    [3, 2, 1],
  )
})

test('pageOf: cursor and limit', () => {
  const all = [5, 4, 3, 2, 1].map(d => entry(d))
  let p = pageOf(all, null, 2)
  assert.deepEqual(
    p.page.map(e => e.d),
    [5, 4],
  )
  assert.equal(p.nextBefore, 4)
  p = pageOf(all, 4, 2)
  assert.deepEqual(
    p.page.map(e => e.d),
    [3, 2],
  )
  assert.equal(p.nextBefore, 2)
  p = pageOf(all, 2, 2)
  assert.deepEqual(
    p.page.map(e => e.d),
    [1],
  )
  assert.equal(p.nextBefore, null)
  assert.deepEqual(pageOf(all, null, 5).nextBefore, null)
  assert.deepEqual(pageOf([], null, 5), {page: [], nextBefore: null})
})

test('resolveResult: seeded, ranked on/off board, unranked', () => {
  assert.deepEqual(resolveResult('coffee', board({seeded: true}), ranked), {
    s: 'seeded',
  })
  assert.deepEqual(resolveResult('Coffees', board(), ranked), {
    s: 'ranked',
    l: 'Coffee',
    r: 1,
    sh: 40,
    ob: true,
    k: 'coffee',
  })
  assert.deepEqual(resolveResult('juice', board(), ranked), {
    s: 'ranked',
    l: 'Juice',
    r: 3,
    sh: 5,
    ob: false,
    k: 'juice',
  })
  assert.deepEqual(resolveResult('xylophone', board(), ranked), {
    s: 'unranked',
  })
  assert.equal(
    (resolveResult('tea', board({total: 0}), ranked) as {sh: number}).sh,
    0,
  )
})

test('fromCoreRecord maps the core "your answer" record', () => {
  assert.equal(fromCoreRecord(null), null)
  assert.equal(fromCoreRecord('{bad'), null)
  assert.deepEqual(
    fromCoreRecord(
      JSON.stringify({
        answer: 'tea',
        label: 'Tea',
        rank: 2,
        share: 30,
        onBoard: true,
        status: 'ranked',
        key: 'tea',
      }),
    ),
    {s: 'ranked', l: 'Tea', r: 2, sh: 30, ob: true, k: 'tea'},
  )
  assert.deepEqual(
    fromCoreRecord(JSON.stringify({rank: null, status: 'seeded'})),
    {s: 'seeded'},
  )
  assert.deepEqual(
    fromCoreRecord(JSON.stringify({rank: null, status: 'unranked'})),
    {s: 'unranked'},
  )
  // Legacy records without status.
  assert.deepEqual(fromCoreRecord(JSON.stringify({rank: null})), {s: 'seeded'})
  assert.equal(
    (fromCoreRecord(JSON.stringify({rank: 4, label: 'X'})) as {r: number}).r,
    4,
  )
})

test('liveOutcome applies mod removals and never echoes a removed group', () => {
  const res = {
    s: 'ranked' as const,
    l: 'Tea',
    r: 2,
    sh: 30,
    ob: true,
    k: 'tea',
  }
  assert.deepEqual(liveOutcome(res, null), {
    status: 'ranked',
    label: 'Tea',
    rank: 2,
    share: 30,
    onBoard: true,
  })
  // Coffee removed: tea moves up to #1.
  const b = board({
    tiles: [{key: 'tea', label: 'Tea', count: 30, share: 30, aliases: []}],
    removed: ['coffee'],
  })
  assert.equal((liveOutcome(res, b) as {rank: number}).rank, 1)
  // Tea itself removed.
  assert.deepEqual(liveOutcome(res, board({removed: ['tea']})), {
    status: 'unranked',
  })
  // Off-board group shifts up by the number of removed tiles.
  const off = {s: 'ranked' as const, l: 'Juice', r: 5, sh: 5, ob: false}
  assert.equal(
    (liveOutcome(off, board({removed: ['a', 'b']})) as {rank: number}).rank,
    3,
  )
  assert.deepEqual(liveOutcome({s: 'seeded'}, b), {status: 'seeded'})
  assert.deepEqual(liveOutcome({s: 'unranked'}, b), {status: 'unranked'})
})

test('parsePositiveInt / parseLimit validate input', () => {
  assert.equal(parsePositiveInt(null, 'x'), null)
  assert.equal(parsePositiveInt('', 'x'), null)
  assert.equal(parsePositiveInt('12', 'x'), 12)
  assert.equal(parsePositiveInt(7, 'x'), 7)
  assert.throws(
    () => parsePositiveInt(undefined, 'x', {required: true}),
    FeatureError,
  )
  for (const bad of ['0', '-1', '1.5', 'abc', '1e3', 0, -2, 2.5, true, {}]) {
    assert.throws(() => parsePositiveInt(bad, 'x'), FeatureError, String(bad))
  }
  assert.equal(parseLimit(null), ANSWER_HISTORY_PAGE_SIZE)
  assert.equal(parseLimit('3'), 3)
  assert.equal(parseLimit('0'), 1)
  assert.equal(parseLimit('9999'), ANSWER_HISTORY_MAX_PAGE)
  assert.throws(() => parseLimit('x'), FeatureError)
})

test('outcomeText / outcomeBadge cover every status', () => {
  const r = {
    status: 'ranked' as const,
    label: 'Tea',
    rank: 3,
    share: 11,
    onBoard: true,
  }
  assert.equal(outcomeText(r), '#3 as “Tea” · 11% · on the board')
  assert.equal(
    outcomeText({...r, onBoard: false, label: ''}),
    '#3 · 11% · off the board',
  )
  assert.equal(outcomeBadge(r), '#3')
  for (const status of ['pending', 'seeded', 'unranked', 'unknown'] as const) {
    assert.ok(outcomeText({status}).length > 0)
    assert.ok(outcomeBadge({status}).length > 0)
  }
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 on every route and no extras', async () => {
  as(undefined)
  err(await list(), 401, 'login_required')
  err(await remove({day: 1}), 401, 'login_required')
  err(await clearAll({confirm: true}), 401, 'login_required')
  assert.equal(xOf(await state()), undefined)
})

test('an accepted answer is recorded with its prompt and shows as pending', async () => {
  const empty = ok(await list())
  assert.deepEqual(empty.items, [])
  assert.equal(empty.total, 0)
  assert.deepEqual(xOf(await state()), {count: 0, unseen: false})

  ok(await answer('  Coffee  '))
  const meta = await getDayMeta(1)
  const out = ok(await list())
  assert.equal(out.total, 1)
  assert.equal(out.nextBefore, null)
  assert.equal(out.currentDay, 1)
  const item = out.items[0]
  assert.ok(item)
  assert.equal(item.day, 1)
  assert.equal(item.answer, 'Coffee')
  assert.equal(item.prompt, meta?.prompt)
  assert.ok(item.at > 0)
  assert.deepEqual(item.outcome, {status: 'pending'})
  assert.equal(xOf(await state())?.count, 1)
  assert.equal(mem.ttls.get(AHK.entries('t2_alice')), 30 * 24 * 60 * 60)

  // Rejected answers are not recorded.
  as('t2_bob')
  err(await answer(''), 400, 'empty')
  assert.equal(ok(await list()).total, 0)
})

test('a withdrawn answer disappears from the list', async () => {
  ok(await answer('Coffee'))
  ok(await post(Endpoint.AnswerWithdraw, {}))
  const out = ok(await list())
  assert.deepEqual(out.items, [])
  assert.equal(out.total, 0)
  assert.equal(await redis.hGet(AHK.entries('t2_alice'), '1'), undefined)
  // Answering again records the new answer.
  ok(await answer('Tea'))
  assert.equal(ok(await list()).items[0]?.answer, 'Tea')
})

test('rollover resolves ranks from the real board; unseen badge until opened', async () => {
  await answerCrowd()
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  const b = await getBoard(1)
  assert.ok(b)
  assert.equal(b.seeded, false, 'crowd builds a real board')

  // The hook stored the result.
  const stored = parseEntry(await redis.hGet(AHK.entries('t2_alice'), '1'))
  assert.equal(stored?.res?.s, 'ranked')

  as('t2_alice', 't3_post2')
  assert.deepEqual(xOf(await state()), {count: 1, unseen: true})
  const out = ok(await list())
  const item = out.items[0]
  assert.ok(item)
  assert.equal(item.outcome.status, 'ranked')
  if (item.outcome.status === 'ranked') {
    assert.equal(item.outcome.rank, 1)
    assert.equal(item.outcome.label, 'Coffee')
    assert.equal(item.outcome.onBoard, true)
    assert.equal(item.outcome.share, Math.round((10 / 23) * 100))
  }
  assert.deepEqual(xOf(await state()), {count: 1, unseen: false})

  // Tea answerer: #2.
  as('t2_t0', 't3_post2')
  const tea = ok(await list()).items[0]
  assert.equal(tea?.outcome.status === 'ranked' && tea.outcome.rank, 2)

  // A rare answer either ranks off the board or is unranked; never pending.
  as('t2_zed', 't3_post2')
  const zed = ok(await list()).items[0]
  assert.ok(zed)
  assert.ok(
    zed.outcome.status === 'unranked' ||
      (zed.outcome.status === 'ranked' && !zed.outcome.onBoard),
    JSON.stringify(zed.outcome),
  )
})

test('mod tile removal after rollover hides the group and shifts ranks', async () => {
  await answerCrowd()
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  const b = await getBoard(1)
  const coffee = b?.tiles[0]
  assert.ok(coffee)
  await removeTile(1, coffee.key)

  as('t2_alice', 't3_post2')
  assert.deepEqual(ok(await list()).items[0]?.outcome, {status: 'unranked'})
  as('t2_t0', 't3_post2')
  const tea = ok(await list()).items[0]
  assert.equal(tea?.outcome.status === 'ranked' && tea.outcome.rank, 1)
})

test('seeded day: few answers resolve as seeded', async () => {
  ok(await answer('Coffee'))
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post2')
  assert.deepEqual(ok(await list()).items[0]?.outcome, {status: 'seeded'})
})

test('lazy resolution from the core record when the hook missed an entry', async () => {
  await answerCrowd()
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  // Simulate the hook running out of budget: strip the stored result.
  const key = AHK.entries('t2_alice')
  const e = parseEntry(await redis.hGet(key, '1'))
  assert.ok(e)
  const {res: _drop, ...bare} = e
  await redis.hSet(key, {'1': JSON.stringify(bare)})

  as('t2_alice', 't3_post2')
  const item = ok(await list()).items[0]
  assert.equal(item?.outcome.status === 'ranked' && item.outcome.rank, 1)
  // Cached back into the entry.
  assert.equal(parseEntry(await redis.hGet(key, '1'))?.res?.s, 'ranked')

  // Entry of a closed day with no core record at all: unknown, kept.
  await recordAnswer('t2_alice', 1, 'Old', Date.now())
  await redis.del(K.yourAnswer(1))
  assert.deepEqual(ok(await list()).items[0]?.outcome, {status: 'unknown'})
  assert.equal(ok(await list()).total, 1)
})

test('entries of a closed day the player withdrew from are dropped', async () => {
  await answerCrowd()
  // Alice withdraws before the close, but a stale entry is left behind.
  as('t2_alice')
  ok(await post(Endpoint.AnswerWithdraw, {}))
  await recordAnswer('t2_alice', 1, 'Coffee', Date.now())
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post2')
  const out = ok(await list())
  assert.deepEqual(out.items, [])
  assert.equal(out.total, 0)
})

test('resolveDay respects its budget and skips resolved entries', async () => {
  await recordAnswer('t2_a', 1, 'coffee', 1)
  await recordAnswer('t2_b', 1, 'tea', 1)
  const c = {
    fromDay: 1,
    board: board(),
    ranked,
    answers: {t2_a: 'coffee', t2_b: 'tea', t2_none: 'juice'},
  }
  assert.deepEqual(await resolveDay(c, -1), {resolved: 0, complete: false})
  assert.deepEqual(await resolveDay(c), {resolved: 2, complete: true})
  assert.deepEqual(await resolveDay(c), {resolved: 0, complete: true})
  assert.equal(await redis.hGet(AHK.entries('t2_none'), '1'), undefined)
})

test('pagination: newest first with a stable cursor and validated params', async () => {
  for (let d = 1; d <= 25; d++) {
    await recordAnswer('t2_alice', d, `a${d}`, d)
  }
  // Pretend day 30 is current so all entries are closed (no core records -> unknown).
  await redis.set(K.currentDay, '30')
  const p1 = ok(await list())
  assert.equal(p1.total, 25)
  assert.equal(p1.items.length, ANSWER_HISTORY_PAGE_SIZE)
  assert.deepEqual(
    p1.items.map(i => i.day),
    [25, 24, 23, 22, 21, 20, 19, 18, 17, 16],
  )
  assert.equal(p1.nextBefore, 16)
  const p2 = ok(await list(`?before=${p1.nextBefore}&limit=12`))
  assert.deepEqual(
    p2.items.map(i => i.day),
    [15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4],
  )
  const p3 = ok(await list(`?before=${p2.nextBefore}`))
  assert.deepEqual(
    p3.items.map(i => i.day),
    [3, 2, 1],
  )
  assert.equal(p3.nextBefore, null)
  assert.equal(
    ok(await list('?limit=999')).items.length,
    Math.min(ANSWER_HISTORY_MAX_PAGE, 25),
  )

  err(await list('?before=abc'), 400, 'empty')
  err(await list('?before=0'), 400, 'empty')
  err(await list('?limit=-3'), 400, 'empty')
})

test('history keeps at most ANSWER_HISTORY_MAX_ENTRIES, dropping the oldest', async () => {
  const fields: Record<string, string> = {}
  for (let d = 1; d <= ANSWER_HISTORY_MAX_ENTRIES; d++) {
    fields[String(d)] = JSON.stringify(entry(d))
  }
  await redis.hSet(AHK.entries('t2_alice'), fields)
  await recordAnswer('t2_alice', ANSWER_HISTORY_MAX_ENTRIES + 1, 'new', 5)
  const all = await redis.hGetAll(AHK.entries('t2_alice'))
  assert.equal(Object.keys(all).length, ANSWER_HISTORY_MAX_ENTRIES)
  assert.equal(all['1'], undefined)
  assert.ok(all[String(ANSWER_HISTORY_MAX_ENTRIES + 1)])
})

test('remove and clear routes validate, delete and rate-limit', async () => {
  ok(await answer('Coffee'))
  await recordAnswer('t2_alice', 7, 'x', 1)
  for (const bad of [{}, {day: 0}, {day: 'x'}, {day: 1.5}, {day: -1}]) {
    err(await remove(bad), 400, 'empty')
  }
  const r = ok(await remove({day: 7}))
  assert.deepEqual(r, {removed: true, total: 1})
  assert.deepEqual(ok(await remove({day: 7})), {removed: false, total: 1})

  err(await clearAll({}), 400, 'empty')
  err(await clearAll({confirm: 'yes'}), 400, 'empty')
  assert.deepEqual(ok(await clearAll({confirm: true})), {cleared: 1})
  assert.equal(ok(await list()).total, 0)
  assert.equal(await redis.get(AHK.seen('t2_alice')), undefined)

  // Writes: WRITES_PER_MINUTE allowed (3 used above), then 429.
  for (let i = 3; i < WRITES_PER_MINUTE; i++) ok(await remove({day: 9}))
  err(await remove({day: 9}), 429, 'rate_limited')
})

test('list is rate-limited per user', async () => {
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await list())
  err(await list(), 429, 'rate_limited')
  as('t2_bob')
  ok(await list())
})

test('a failing redis write in the answer hook never breaks answering', async () => {
  const realHSet = redis.hSet.bind(redis)
  const own = Object.getOwnPropertyDescriptor(redis, 'hSet')
  Object.defineProperty(redis, 'hSet', {
    configurable: true,
    writable: true,
    value: async (key: string, fields: Record<string, string>) => {
      if (key.startsWith('agora:f:answer-history:')) throw Error('boom')
      return realHSet(key, fields)
    },
  })
  try {
    ok(await answer('Coffee'))
  } finally {
    if (own) Object.defineProperty(redis, 'hSet', own)
  }
  assert.equal(ok(await list()).total, 0)
})

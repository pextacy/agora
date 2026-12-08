// Feature tests: answer-timeline. Pure helpers are unit-tested; the answer hook, state extras and
// routes are exercised end to end through the real router (src/server/server.ts) with the
// in-memory Redis/Reddit mocks. The feature module is imported for its side-effect registration
// (the registry index does not list it yet). Calls the shared mock lacks are patched locally.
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
import '../src/server/features/answer-timeline.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getDayMeta} from '../src/server/days.ts'
import {
  ACTIONS_PER_MINUTE,
  ATK,
  bucketIndex,
  buildTimeline,
  hourCount,
  parseLimit,
  recordAnswer,
  TIMELINE_TTL_SECONDS,
} from '../src/server/features/answer-timeline.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  AnswerTimelineEndpoint,
  type AnswerTimelineExtras,
  type AnswerTimelineHistoryRsp,
  answersText,
  HOUR_MS,
  peakIndex,
  TIMELINE_DEFAULT_HOURS,
  TIMELINE_MAX_HOURS,
} from '../src/shared/features/answer-timeline.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'answer-timeline'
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

/** Like stub(), but restorable immediately (for one test). */
function stubOnce<T extends object>(target: T, name: string, value: unknown) {
  const own = Object.getOwnPropertyDescriptor(target, name)
  Object.defineProperty(target, name, {
    value,
    configurable: true,
    writable: true,
  })
  return () => {
    if (own) Object.defineProperty(target, name, own)
    else delete (target as Record<string, unknown>)[name]
  }
}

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
const today = () =>
  get<AnswerTimelineExtras | ErrorRsp>(AnswerTimelineEndpoint.Today)
const history = (q = '') =>
  get<AnswerTimelineHistoryRsp | ErrorRsp>(
    `${AnswerTimelineEndpoint.History}${q}`,
  )
const xOf = (s: StateRsp) => s.extras?.[ID] as AnswerTimelineExtras | undefined

/** Each user answers once on the current post. */
async function answerAs(users: readonly string[], text = 'Coffee') {
  for (const u of users) {
    as(u)
    ok(await answer(text))
  }
}

// ------------------------------------------------------------------ pure helpers

test('peakIndex: earliest max, null when empty', () => {
  assert.equal(peakIndex([]), null)
  assert.equal(peakIndex([0, 0, 0]), null)
  assert.equal(peakIndex([1, 3, 2, 3]), 1)
  assert.equal(peakIndex([0, 0, 5]), 2)
})

test('answersText pluralises', () => {
  assert.equal(answersText(0), '0 answers')
  assert.equal(answersText(1), '1 answer')
  assert.equal(answersText(7), '7 answers')
})

test('bucketIndex: hours since start, clamped', () => {
  const start = 1_000_000_000_000
  assert.equal(bucketIndex(start, start), 0)
  assert.equal(bucketIndex(start + HOUR_MS - 1, start), 0)
  assert.equal(bucketIndex(start + HOUR_MS, start), 1)
  assert.equal(bucketIndex(start + 5.5 * HOUR_MS, start), 5)
  assert.equal(bucketIndex(start - HOUR_MS * 3, start), 0)
  assert.equal(
    bucketIndex(start + 500 * HOUR_MS, start),
    TIMELINE_MAX_HOURS - 1,
  )
  assert.equal(bucketIndex(Number.NaN, start), 0)
})

test('hourCount: from the day span, default when unknown, capped', () => {
  const s = 1_000_000_000_000
  assert.equal(hourCount(s, s + 24 * HOUR_MS), 24)
  assert.equal(hourCount(s, s + 29.5 * HOUR_MS), 30)
  assert.equal(hourCount(s, 0), TIMELINE_DEFAULT_HOURS)
  assert.equal(hourCount(0, s), TIMELINE_DEFAULT_HOURS)
  assert.equal(hourCount(s, s + 1000 * HOUR_MS), TIMELINE_MAX_HOURS)
  assert.equal(hourCount(s, s + 1), 1)
})

test('buildTimeline: pads, ignores junk fields, extends past end, peak', () => {
  const s = 1_000_000_000_000
  const v = buildTimeline(
    3,
    {
      start: String(s),
      end: String(s + 6 * HOUR_MS),
      'h:0': '2',
      'h:4': '5',
      'h:x': '9',
      'h:2': 'nope',
      'h:-1': '4',
      'h:99': '7',
      other: '3',
    },
    {open: true},
  )
  assert.ok(v)
  assert.deepEqual(v, {
    day: 3,
    start: s,
    hours: [2, 0, 0, 0, 5, 0],
    total: 7,
    peak: 4,
    open: true,
  })
  // A bucket past the stored end grows the array.
  const w = buildTimeline(
    1,
    {start: String(s), end: String(s + 2 * HOUR_MS), 'h:4': '1'},
    {open: false},
  )
  assert.deepEqual(w?.hours, [0, 0, 0, 0, 1])
  // Missing start falls back to meta, then null.
  const f = buildTimeline(
    1,
    {'h:1': '1'},
    {open: false, fallbackStart: s, fallbackEnd: s + 3 * HOUR_MS},
  )
  assert.deepEqual(f?.hours, [0, 1, 0])
  assert.equal(buildTimeline(1, {'h:1': '1'}, {open: false}), null)
  assert.equal(buildTimeline(1, null, {open: false}), null)
  // Unknown end: default length.
  assert.equal(
    buildTimeline(1, {start: String(s)}, {open: true})?.hours.length,
    TIMELINE_DEFAULT_HOURS,
  )
})

test('parseLimit: default, clamp and reject junk', () => {
  assert.equal(parseLimit(null, 14), 14)
  assert.equal(parseLimit('', 14), 14)
  assert.equal(parseLimit('3', 14), 3)
  assert.equal(parseLimit('0', 14), 1)
  assert.equal(parseLimit('999', 14), 14)
  assert.throws(() => parseLimit('-1', 14), FeatureError)
  assert.throws(() => parseLimit('2.5', 14), FeatureError)
  assert.throws(() => parseLimit('abc', 14), FeatureError)
})

// ------------------------------------------------------------------ recording

test('recordAnswer: buckets by hour since the day start, sets start/end and TTL', async () => {
  const meta = await getDayMeta(1)
  assert.ok(meta)
  const key = ATK.day(1)
  await recordAnswer(1, meta.startedAt + 10)
  await recordAnswer(1, meta.startedAt + 2 * HOUR_MS + 5)
  await recordAnswer(1, meta.startedAt + 2 * HOUR_MS + 99)
  const raw = mem.hGetAll(key)
  assert.equal(raw.start, String(meta.startedAt))
  assert.equal(raw.end, String(meta.closesAt))
  assert.equal(raw['h:0'], '1')
  assert.equal(raw['h:2'], '2')
  assert.equal(mem.ttls.get(key), TIMELINE_TTL_SECONDS)
  // No user ids are stored.
  assert.ok(
    Object.keys(raw).every(
      f => f === 'start' || f === 'end' || f.startsWith('h:'),
    ),
  )
})

test('recordAnswer: first start wins; answers before the start land in hour 0', async () => {
  const key = ATK.day(7)
  const t = Date.UTC(2026, 0, 1, 10, 30)
  // No meta for day 7: start is the hour of the first answer.
  await recordAnswer(7, t)
  assert.equal(mem.hGet(key, 'start'), String(Date.UTC(2026, 0, 1, 10)))
  assert.equal(mem.hGet(key, 'end'), undefined)
  await recordAnswer(7, t - 5 * HOUR_MS)
  await recordAnswer(7, t + 3 * HOUR_MS)
  assert.equal(mem.hGet(key, 'h:0'), '2')
  assert.equal(mem.hGet(key, 'h:3'), '1')
})

test('answers through the core route are counted; failures never block answering', async () => {
  await answerAs(['t2_a', 't2_b', 't2_c'])
  const raw = mem.hGetAll(ATK.day(1))
  const total = Object.entries(raw)
    .filter(([f]) => f.startsWith('h:'))
    .reduce((a, [, v]) => a + Number(v), 0)
  assert.equal(total, 3)
  // A rejected answer (already answered) is not counted.
  as('t2_a')
  err(await answer('Tea'), 409, 'already_answered')
  // A broken counter is logged and skipped: the answer is still stored.
  const undo = stubOnce(redis, 'hIncrBy', async () => {
    throw Error('redis down')
  })
  const quiet = console.error
  console.error = () => {}
  try {
    as('t2_d')
    const r = ok(await answer('Juice'))
    assert.equal(r.answerCount, 4)
  } finally {
    console.error = quiet
    undo()
  }
})

// ------------------------------------------------------------------ state extras

test('state extras only for players who answered the viewed day', async () => {
  // Not answered yet: nothing.
  assert.equal(xOf(await state()), undefined)
  as(undefined)
  assert.equal(xOf(await state()), undefined)

  await answerAs(['t2_a', 't2_b'])
  as('t2_alice')
  assert.equal(xOf(await state()), undefined, 'non-answerer sees nothing')
  as(undefined)
  assert.equal(xOf(await state()), undefined, 'logged out sees nothing')

  as('t2_a')
  const s = await state()
  const x = xOf(s)
  assert.ok(x)
  assert.equal(x.day, 1)
  assert.equal(x.total, 2)
  assert.equal(x.open, true)
  assert.equal(x.peak, x.hours.indexOf(2))
  assert.ok(x.hours.length >= 1 && x.hours.length <= TIMELINE_MAX_HOURS)
  const meta = await getDayMeta(1)
  assert.equal(x.start, meta?.startedAt)
})

// ------------------------------------------------------------------ today route

test('today route: login, answered check, data, rate limit', async () => {
  as(undefined)
  err(await today(), 401, 'login_required')
  as('t2_alice')
  err(await today(), 404, 'not_found')

  await answerAs(['t2_alice', 't2_bob'])
  as('t2_alice')
  const x = ok(await today())
  assert.equal(x.total, 2)
  assert.equal(x.day, 1)
  assert.equal(x.open, true)

  // The 404 above and this read already used two of the budget.
  for (let i = 2; i < ACTIONS_PER_MINUTE; i++) ok(await today())
  err(await today(), 429, 'rate_limited')
  // Another user has their own budget.
  as('t2_bob')
  ok(await today())
})

// ------------------------------------------------------------------ history route

test('history route lists earlier days with prompt, newest first', async () => {
  as(undefined)
  err(await history(), 401, 'login_required')
  as('t2_alice')
  assert.deepEqual(ok(await history()).days, [], 'no earlier days yet')

  await answerAs(['t2_a', 't2_b', 't2_c'])
  const meta1 = await getDayMeta(1)
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)

  // Day 1 is now closed: it shows in history; its own post's extras say closed.
  as('t2_a')
  const s = await state()
  const x = xOf(s)
  assert.ok(x)
  assert.equal(x.open, false)

  as('t2_a', 't3_post2')
  assert.equal(xOf(await state()), undefined, 'not answered day 2 yet')
  ok(await answer('Water'))
  const x2 = xOf(await state())
  assert.equal(x2?.day, 2)
  assert.equal(x2?.total, 1)
  assert.equal(x2?.open, true)

  const h = ok(await history())
  assert.equal(h.days.length, 1, 'current day is not history')
  const d = h.days[0]
  assert.ok(d)
  assert.equal(d.day, 1)
  assert.equal(d.total, 3)
  assert.equal(d.open, false)
  assert.equal(d.prompt, meta1?.prompt)

  // Third day: two earlier days, newest first; limit trims.
  as('t2_b', 't3_post2')
  ok(await answer('Milk'))
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_b', 't3_post3')
  const h3 = ok(await history())
  assert.deepEqual(
    h3.days.map(x => [x.day, x.total]),
    [
      [2, 2],
      [1, 3],
    ],
  )
  assert.deepEqual(
    ok(await history('?limit=1')).days.map(x => x.day),
    [2],
  )
  err(await history('?limit=abc'), 400, 'empty')
})

test('history skips days without a timeline', async () => {
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  as('t2_alice', 't3_post2')
  assert.deepEqual(ok(await history()).days, [])
})

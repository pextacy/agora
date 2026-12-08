// Feature test: score-distribution. Pure bucket/percentile maths, the idempotent counter and
// backfill, then the finish/state hooks and the Today route end to end through the real router
// with the in-memory Redis/Reddit mocks. Calls other features might make are stubbed locally.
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
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import '../src/server/features/score-distribution.ts'
import {
  backfill,
  cleanScore,
  countScore,
  parseCounts,
  readCounts,
  SDK,
  summarize,
  toBuckets,
} from '../src/server/features/score-distribution.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  bucketLabel,
  bucketOf,
  ordinal,
  percentileText,
  SCORE_BUCKETS_MAX,
  SCORE_BUCKETS_MIN,
  SCORE_MAX,
  ScoreDistributionEndpoint,
  type ScoreDistributionRsp,
  type ScoreDistributionView,
} from '../src/shared/features/score-distribution.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'score-distribution'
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

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  // Commands the shared mock lacks that other features' hooks may call during a finish.
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hScan', async (key: string) => ({
    cursor: 0,
    fieldValues: Object.entries(mem.hGetAll(key)).map(([field, value]) => ({
      field,
      value,
    })),
  }))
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

const guess = async (g: string) =>
  ok(await post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g}))
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const distOf = (x: {extras?: {[k: string]: unknown}}) =>
  x.extras?.[ID] as ScoreDistributionView | undefined

const HITS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

/** Plays the current user's game to the end with `hits` correct guesses first. */
async function play(hits: number): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of HITS.slice(0, hits)) last = await guess(h)
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = await guess(j)
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

// ================================================================== pure helpers

test('bucketOf / bucketLabel / ordinal', () => {
  assert.equal(bucketOf(0), 0)
  assert.equal(bucketOf(9), 0)
  assert.equal(bucketOf(10), 1)
  assert.equal(bucketOf(99), 9)
  assert.equal(bucketOf(100), 10)
  assert.equal(bucketOf(-5), 0)
  assert.equal(bucketOf(Number.NaN), 0)
  assert.equal(bucketOf(99999), SCORE_BUCKETS_MAX - 1)
  assert.equal(bucketLabel({min: 10, max: 19, count: 0}), '10 to 19')
  assert.equal(bucketLabel({min: 190, max: null, count: 0}), '190+')
  assert.deepEqual(
    [1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal),
    [
      '1st',
      '2nd',
      '3rd',
      '4th',
      '11th',
      '12th',
      '13th',
      '21st',
      '22nd',
      '23rd',
      '101st',
      '111th',
    ],
  )
})

test('cleanScore / parseCounts never trust stored junk', () => {
  assert.equal(cleanScore(12.6), 13)
  assert.equal(cleanScore('40'), 40)
  assert.equal(cleanScore(-3), 0)
  assert.equal(cleanScore(1e9), SCORE_MAX)
  assert.equal(cleanScore('x'), null)
  assert.equal(cleanScore(Number.POSITIVE_INFINITY), null)
  const m = parseCounts({
    '10': '2',
    '55': '1',
    '-3': '4',
    abc: '9',
    '20': 'zero',
    '30': '-2',
    '1e3': '1',
  })
  assert.deepEqual([...m.entries()].sort(), [
    [10, 2],
    [55, 1],
  ])
  assert.equal(parseCounts(undefined).size, 0)
})

test('toBuckets: full 0–99 axis, grows with high scores, open last bucket', () => {
  const empty = toBuckets(new Map())
  assert.equal(empty.length, SCORE_BUCKETS_MIN)
  assert.deepEqual(empty[0], {min: 0, max: 9, count: 0})
  assert.deepEqual(empty[9], {min: 90, max: 99, count: 0})
  const b = toBuckets(
    new Map([
      [5, 2],
      [9, 1],
      [10, 4],
      [120, 1],
    ]),
  )
  assert.equal(b.length, 13)
  assert.equal(b[0]?.count, 3)
  assert.equal(b[1]?.count, 4)
  assert.equal(b[12]?.count, 1)
  const huge = toBuckets(new Map([[SCORE_MAX, 1]]))
  assert.equal(huge.length, SCORE_BUCKETS_MAX)
  assert.equal(huge[SCORE_BUCKETS_MAX - 1]?.max, null)
  assert.equal(huge[SCORE_BUCKETS_MAX - 1]?.count, 1)
  assert.equal(toBuckets(new Map(), 150).length, 16, 'ensures own bucket')
})

test('summarize: percentile, ties, average, median', () => {
  const counts = new Map([
    [10, 2],
    [30, 3],
    [50, 1],
    [80, 4],
  ])
  const v = summarize(3, counts, 30)
  assert.equal(v.postDay, 3)
  assert.equal(v.total, 10)
  assert.equal(v.bucket, 3)
  assert.equal(v.below, 2)
  assert.equal(v.tied, 2)
  assert.equal(v.above, 5)
  assert.equal(v.percentile, 22) // 2 of 9 others
  assert.equal(v.topPercent, 60) // 6 of 10 at or above
  assert.equal(v.average, 48)
  assert.equal(v.median, 40) // (30 + 50) / 2
  assert.equal(v.buckets[3]?.count, 3)
  assert.match(percentileText(v), /higher than 22% of players/)
  assert.match(percentileText(v), /22nd percentile, top 60%/)

  const top = summarize(3, counts, 80)
  assert.equal(top.above, 0)
  assert.equal(top.tied, 3)
  assert.match(percentileText(top), /share the top score with 3 other players/)

  const best = summarize(
    3,
    new Map([
      [10, 3],
      [90, 1],
    ]),
    90,
  )
  assert.equal(best.percentile, 100)
  assert.equal(best.topPercent, 25)
  assert.match(percentileText(best), /beat all 3 other players/)

  // The owner is counted even when the counts lag behind them.
  const alone = summarize(1, new Map(), 42)
  assert.equal(alone.total, 1)
  assert.equal(alone.percentile, null)
  assert.equal(alone.topPercent, 100)
  assert.equal(alone.median, 42)
  assert.match(percentileText(alone), /first to finish/)
  const lag = summarize(1, new Map([[10, 1]]), 42)
  assert.equal(lag.total, 2)
  assert.equal(lag.percentile, 100)
})

// ================================================================== redis helpers

test('countScore counts each player once, atomically, with TTLs', async () => {
  assert.equal(await countScore(5, 't2_bob', 34), true)
  assert.equal(await countScore(5, 't2_bob', 34), false, 'idempotent')
  assert.equal(await countScore(5, 't2_bob', 90), false, 'first score wins')
  assert.equal(await countScore(5, 't2_x', Number.NaN), false)
  await Promise.all(
    Array.from({length: 6}, () => countScore(5, 't2_carol', 12)),
  )
  await countScore(5, 't2_dave', 12.4)
  const counts = await readCounts(5)
  assert.deepEqual(
    [...counts.entries()].sort((a, b) => a[0] - b[0]),
    [
      [12, 2],
      [34, 1],
    ],
  )
  assert.equal(mem.ttls.get(SDK.counts(5)), userDataTtlSeconds)
  assert.equal(mem.ttls.get(SDK.counted(5)), userDataTtlSeconds)
  assert.ok(SDK.counts(5).startsWith('agora:f:score-distribution:'))
})

test('backfill reconciles leaderboard entries without double counting', async () => {
  mem.zAdd(
    K.leaderboard(7),
    {member: 't2_a', score: 20},
    {member: 't2_b', score: 45},
    {member: 't2_c', score: 45},
  )
  await countScore(7, 't2_a', 20)
  assert.equal(await backfill(7), 2)
  assert.equal(await backfill(7), 0, 'nothing left to reconcile')
  const counts = await readCounts(7)
  assert.equal(counts.get(20), 1)
  assert.equal(counts.get(45), 2)
})

// ================================================================== end to end

test('no distribution while playing or logged out', async () => {
  const s = await state()
  assert.equal(distOf(s), undefined)
  const r = await guess(HITS[0] ?? '')
  assert.equal(r.result, 'hit')
  assert.equal(distOf(r), undefined, 'not on an in-progress guess')
  as(undefined)
  assert.equal(distOf(await state()), undefined)
})

test('finishing returns the distribution; others see themselves placed', async () => {
  const a = await play(4)
  const ax = distOf(a)
  assert.ok(ax, 'finish extras present')
  assert.equal(ax.postDay, 1)
  assert.equal(ax.total, 1)
  assert.equal(ax.score, a.finalScore)
  assert.equal(ax.percentile, null)
  assert.equal(ax.buckets[ax.bucket]?.count, 1)

  as('t2_bob')
  const b = await play(1)
  const bx = distOf(b)
  assert.ok(bx)
  assert.equal(bx.total, 2)
  assert.equal(bx.score, b.finalScore)
  assert.ok((b.finalScore ?? 0) < (a.finalScore ?? 0))
  assert.equal(bx.below, 0)
  assert.equal(bx.above, 1)
  assert.equal(bx.percentile, 0)

  as('t2_carol')
  const c = await play(0)
  const cx = distOf(c)
  assert.ok(cx)
  assert.equal(cx.total, 3)
  assert.equal(cx.score, 0)
  assert.equal(cx.bucket, 0)

  // Alice reloads: she is now placed above both.
  as('t2_alice')
  const s = distOf(await state())
  assert.ok(s)
  assert.equal(s.total, 3)
  assert.equal(s.below, 2)
  assert.equal(s.percentile, 100)
  const total = s.buckets.reduce((n, b) => n + b.count, 0)
  assert.equal(total, 3, 'every finish counted exactly once')

  const route = ok(
    await get<ScoreDistributionRsp>(ScoreDistributionEndpoint.Today),
  )
  assert.deepEqual(route.distribution, s)
})

test('the score is the leaderboard one, never the client', async () => {
  const a = await play(2)
  // A tampered request body/query is ignored: the route has no score input at all.
  const r = ok(
    await get<ScoreDistributionRsp>(
      `${ScoreDistributionEndpoint.Today}?score=999`,
    ),
  )
  assert.equal(r.distribution.score, a.finalScore)
  assert.equal(
    mem.hGet(SDK.counted(1), 't2_alice'),
    String(a.finalScore),
    'counted from the server score',
  )
})

test('today route: login required, unfinished players, rate limit', async () => {
  as(undefined)
  err(await get(ScoreDistributionEndpoint.Today), 401, 'login_required')
  as('t2_alice')
  err(await get(ScoreDistributionEndpoint.Today), 404, 'not_found')
  await guess(HITS[0] ?? '')
  err(await get(ScoreDistributionEndpoint.Today), 404, 'not_found')
  let limited = false
  for (let i = 0; i < 40 && !limited; i++) {
    const r = await get<ErrorRsp>(ScoreDistributionEndpoint.Today)
    if (r.status === 429) {
      err(r, 429, 'rate_limited')
      limited = true
    }
  }
  assert.ok(limited)
})

test('route self-heals finishes the hook never counted (backfill)', async () => {
  const a = await play(3)
  // Simulate finishes recorded before the feature existed / a timed-out hook.
  mem.zAdd(
    K.leaderboard(1),
    {member: 't2_old1', score: 5},
    {member: 't2_old2', score: 95},
  )
  mem.del(SDK.counted(1), SDK.counts(1))
  const r = ok(await get<ScoreDistributionRsp>(ScoreDistributionEndpoint.Today))
  assert.equal(r.distribution.total, 3)
  assert.equal(r.distribution.score, a.finalScore)
  assert.equal(r.distribution.below, 1)
  assert.equal(r.distribution.above, 1)
  const again = ok(
    await get<ScoreDistributionRsp>(ScoreDistributionEndpoint.Today),
  )
  assert.equal(again.distribution.total, 3, 'no double counting')
})

test('a broken counts hash never breaks the game', async () => {
  mem.set(SDK.counts(1), 'not a hash')
  const a = await play(2)
  assert.notEqual(a.state.status, 'playing')
  assert.equal(distOf(a), undefined, 'hook failed quietly')
  const s = await state()
  assert.notEqual(s.guess?.status, 'playing')
  assert.equal(distOf(s), undefined)
  mem.del(SDK.counts(1))
  const healed = distOf(await state())
  assert.ok(healed)
  assert.equal(healed.total, 1)
})

// Feature tests: community-milestones. Pure helpers (ladder, parsing, banner choice) are
// unit-tested; routes and hooks run end to end through the real router (src/server/server.ts)
// with the in-memory Redis/Reddit mocks. The feature module is imported for its side-effect
// registration (the registry index does not list it yet). Redis/reddit calls the shared mock
// lacks are patched locally and restored after.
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
import '../src/server/features/community-milestones.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  bump,
  CMK,
  DISMISSALS_PER_MINUTE,
  isPerfect,
  listReached,
  metricViews,
  parseCount,
  parseReached,
  pickBanner,
  READS_PER_MINUTE,
} from '../src/server/features/community-milestones.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
  type WithdrawAnswerRsp,
} from '../src/shared/api.ts'
import {
  BANNER_WINDOW_MS,
  type CommunityMilestonesDismissRsp,
  CommunityMilestonesEndpoint,
  type CommunityMilestonesExtras,
  type CommunityMilestonesFinishExtras,
  type CommunityMilestonesOverviewRsp,
  crossedThresholds,
  describeMilestone,
  formatCount,
  MILESTONE_LADDER,
  type MilestoneView,
  milestoneId,
  nextThreshold,
  parseMilestoneId,
  previousThreshold,
  progressToNext,
} from '../src/shared/features/community-milestones.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'community-milestones'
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
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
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
const answer = (a: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: a})
const withdraw = () =>
  post<WithdrawAnswerRsp | ErrorRsp>(Endpoint.AnswerWithdraw, {})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const overview = () =>
  get<CommunityMilestonesOverviewRsp | ErrorRsp>(
    CommunityMilestonesEndpoint.Overview,
  )
const dismiss = (body: unknown) =>
  post<CommunityMilestonesDismissRsp | ErrorRsp>(
    CommunityMilestonesEndpoint.Dismiss,
    body,
  )

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
    if (last.state.status !== 'playing') return last
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const counter = (metric: string) => Number(mem.hGet(CMK.counters, metric) ?? 0)
const finishX = (r: GuessRsp) =>
  r.extras?.[ID] as CommunityMilestonesFinishExtras | undefined
const stateX = (s: StateRsp) => s.extras?.[ID] as CommunityMilestonesExtras

const ms = (
  metric: MilestoneView['metric'],
  threshold: number,
  at: number,
  day = 1,
): MilestoneView => ({
  id: milestoneId(metric, threshold),
  metric,
  threshold,
  day,
  at,
})

// ------------------------------------------------------------------ pure helpers

test('ladder is 100, 500, 1000, 5000 ... strictly increasing', () => {
  assert.deepEqual(
    MILESTONE_LADDER.slice(0, 6),
    [100, 500, 1000, 5000, 10_000, 50_000],
  )
  for (let i = 1; i < MILESTONE_LADDER.length; i++) {
    assert.ok((MILESTONE_LADDER[i] ?? 0) > (MILESTONE_LADDER[i - 1] ?? 0))
  }
  assert.equal(MILESTONE_LADDER.at(-1), 1_000_000_000)
})

test('crossedThresholds / next / previous / progress', () => {
  assert.deepEqual(crossedThresholds(99, 100), [100])
  assert.deepEqual(crossedThresholds(100, 101), [])
  assert.deepEqual(crossedThresholds(0, 1200), [100, 500, 1000])
  assert.deepEqual(crossedThresholds(5, 5), [])
  assert.deepEqual(crossedThresholds(10, 5), [])
  assert.deepEqual(crossedThresholds(Number.NaN, 500), [])
  assert.equal(nextThreshold(0), 100)
  assert.equal(nextThreshold(100), 500)
  assert.equal(nextThreshold(2_000_000_000), null)
  assert.equal(previousThreshold(0), 0)
  assert.equal(previousThreshold(499), 100)
  assert.equal(previousThreshold(500), 500)
  assert.equal(progressToNext(0), 0)
  assert.equal(progressToNext(50), 0.5)
  assert.equal(progressToNext(300), 0.5)
  assert.equal(progressToNext(5_000_000_000), 1)
})

test('milestone ids round-trip and reject junk', () => {
  assert.equal(milestoneId('games', 1000), 'games:1000')
  assert.deepEqual(parseMilestoneId('games:1000'), {
    metric: 'games',
    threshold: 1000,
  })
  for (const bad of [
    'games:1001',
    'nope:100',
    'games:',
    'games:100:1',
    '__proto__:100',
    ' games:100',
    5,
    null,
    'x'.repeat(100),
  ]) {
    assert.equal(parseMilestoneId(bad), null, String(bad))
  }
})

test('formatCount / describeMilestone', () => {
  assert.equal(formatCount(1234567), '1,234,567')
  assert.equal(formatCount(-3), '0')
  assert.equal(formatCount(Number.NaN), '0')
  assert.equal(describeMilestone('games', 1000), '1,000 games finished')
  assert.equal(describeMilestone('perfect', 100), '100 perfect boards')
})

test('parseCount / parseReached / listReached', () => {
  assert.equal(parseCount(undefined), 0)
  assert.equal(parseCount('abc'), 0)
  assert.equal(parseCount('-4'), 0)
  assert.equal(parseCount('42'), 42)
  assert.equal(parseReached('games:100', '{bad'), null)
  assert.equal(parseReached('games:100', 'null'), null)
  assert.equal(parseReached('games:100', JSON.stringify({day: 1})), null)
  assert.equal(parseReached('games:101', JSON.stringify({day: 1, at: 5})), null)
  assert.equal(
    parseReached('games:100', JSON.stringify({day: 1.5, at: 5})),
    null,
  )
  assert.deepEqual(parseReached('games:100', JSON.stringify({day: 3, at: 5})), {
    id: 'games:100',
    metric: 'games',
    threshold: 100,
    day: 3,
    at: 5,
  })
  const list = listReached({
    'games:100': JSON.stringify({day: 1, at: 10}),
    'answers:500': JSON.stringify({day: 2, at: 20}),
    'answers:100': JSON.stringify({day: 2, at: 20}),
    junk: 'x',
  })
  assert.deepEqual(
    list.map(m => m.id),
    ['answers:500', 'answers:100', 'games:100'],
  )
  assert.deepEqual(listReached(null), [])
})

test('pickBanner: newest within 24h, skips dismissed and future', () => {
  const now = 10 * BANNER_WINDOW_MS
  const list = [
    ms('games', 500, now + 1000),
    ms('games', 100, now - 1000),
    ms('answers', 100, now - 2000),
    ms('players', 100, now - BANNER_WINDOW_MS - 1),
  ]
  assert.equal(pickBanner(list, new Set(), now)?.id, 'games:100')
  assert.equal(pickBanner(list, new Set(['games:100']), now)?.id, 'answers:100')
  assert.equal(
    pickBanner(list, new Set(['games:100', 'answers:100']), now),
    null,
  )
  assert.equal(pickBanner([], new Set(), now), null)
})

test('metricViews and isPerfect', () => {
  const v = metricViews({games: '120', answers: 'bad'})
  assert.deepEqual(
    v.map(x => x.metric),
    ['answers', 'games', 'perfect', 'players'],
  )
  const games = v.find(x => x.metric === 'games')
  assert.deepEqual(games, {
    metric: 'games',
    value: 120,
    next: 500,
    prev: 100,
    progress: 0.05,
  })
  assert.equal(v.find(x => x.metric === 'answers')?.value, 0)
  assert.equal(isPerfect({status: 'won', tiles: [{found: true}]}), true)
  assert.equal(
    isPerfect({status: 'won', tiles: [{found: true}, {found: false}]}),
    false,
  )
  assert.equal(isPerfect({status: 'lost', tiles: [{found: true}]}), false)
  assert.equal(isPerfect({status: 'won', tiles: []}), false)
})

test('bump records each milestone exactly once under concurrency', async () => {
  mem.hSet(CMK.counters, {games: '90'})
  const out = await Promise.all(
    Array.from({length: 20}, () => bump('games', 4, 1234)),
  )
  const recorded = out.flat()
  assert.equal(recorded.length, 1)
  assert.deepEqual(recorded[0], ms('games', 100, 1234, 4))
  assert.equal(counter('games'), 110)
  assert.deepEqual(JSON.parse(mem.hGet(CMK.reached, 'games:100') ?? ''), {
    day: 4,
    at: 1234,
  })
  for (const k of [
    CMK.counters,
    CMK.reached,
    CMK.seen('u'),
    CMK.answered(1),
    CMK.finished(1),
    CMK.dismissed('u'),
    CMK.rate('read', 'u', 1),
  ]) {
    assert.ok(k.startsWith('agora:f:community-milestones:'), k)
  }
})

// ------------------------------------------------------------------ routes + hooks

test('overview is readable logged out; dismiss needs login', async () => {
  as(undefined)
  const o = ok(await overview())
  assert.equal(o.subreddit, 'testsub')
  assert.equal(o.metrics.length, 4)
  for (const m of o.metrics) {
    assert.equal(m.value, 0)
    assert.equal(m.next, 100)
  }
  assert.deepEqual(o.reached, [])
  assert.equal(o.banner, null)
  err(await dismiss({id: 'games:100'}), 401, 'login_required')
  const s = await state()
  assert.deepEqual(stateX(s), {banner: null})
})

test('answers are counted once per user per day and players once', async () => {
  ok(await answer('Coffee'))
  assert.equal(counter('answers'), 1)
  assert.equal(counter('players'), 1)
  assert.equal(mem.ttls.get(CMK.seen('t2_alice')), userDataTtlSeconds)
  assert.ok((mem.ttls.get(CMK.answered(1)) ?? 0) > 0)
  // Withdraw and answer again: still one answer for the day.
  ok(await withdraw())
  ok(await answer('Tea'))
  assert.equal(counter('answers'), 1)
  assert.equal(counter('players'), 1)
  as('t2_bob')
  ok(await answer('Coffee'))
  assert.equal(counter('answers'), 2)
  assert.equal(counter('players'), 2)
  const o = ok(await overview())
  assert.equal(o.metrics.find(m => m.metric === 'answers')?.value, 2)
})

test('finishing counts games, perfect boards and the player', async () => {
  const lost = await play([labels[0] ?? ''])
  assert.equal(lost.state.status, 'lost')
  assert.equal(finishX(lost), undefined)
  assert.equal(counter('games'), 1)
  assert.equal(counter('perfect'), 0)
  assert.equal(counter('players'), 1)
  assert.equal(mem.ttls.get(CMK.finished(1)), userDataTtlSeconds)

  as('t2_carol')
  const won = await play(labels)
  assert.equal(won.state.status, 'won')
  assert.equal(counter('games'), 2)
  assert.equal(counter('perfect'), 1)
  assert.equal(counter('players'), 2)
})

test('crossing a milestone: finish extras, banner, overview, dismiss', async () => {
  mem.hSet(CMK.counters, {games: '99', perfect: '99', players: '5'})
  const won = await play(labels)
  const x = finishX(won)
  assert.ok(x)
  assert.deepEqual(x.crossed.map(m => m.id).sort(), [
    'games:100',
    'perfect:100',
  ])
  for (const m of x.crossed) assert.equal(m.day, 1)

  const s = await state()
  const b = stateX(s).banner
  assert.ok(b)
  assert.ok(['games:100', 'perfect:100'].includes(b.id))

  const o = ok(await overview())
  assert.equal(o.reached.length, 2)
  const games = o.metrics.find(m => m.metric === 'games')
  assert.equal(games?.value, 100)
  assert.equal(games?.next, 500)
  assert.equal(games?.prev, 100)

  // Dismiss both: the banner disappears for this user only.
  for (const m of o.reached) {
    assert.deepEqual(ok(await dismiss({id: m.id})), {dismissed: m.id})
  }
  assert.ok((mem.ttls.get(CMK.dismissed('t2_alice')) ?? 0) > 0)
  assert.equal(stateX(await state()).banner, null)
  assert.equal(ok(await overview()).banner, null)
  as('t2_bob')
  assert.ok(stateX(await state()).banner)
})

test('banner expires after 24 hours', async () => {
  const old = Date.now() - BANNER_WINDOW_MS - 1000
  mem.hSet(CMK.reached, {
    'answers:100': JSON.stringify({day: 1, at: old}),
  })
  assert.equal(stateX(await state()).banner, null)
  const o = ok(await overview())
  assert.equal(o.reached.length, 1)
  assert.equal(o.banner, null)
})

test('dismiss validates input', async () => {
  err(await dismiss({}), 400, 'empty')
  err(await dismiss({id: 5}), 400, 'empty')
  err(await dismiss({id: 'games:123'}), 400, 'empty')
  err(await dismiss({id: '__proto__:100'}), 400, 'empty')
  err(await dismiss({id: 'games:100'}), 404, 'not_found')
  assert.equal(mem.hLen(CMK.dismissed('t2_alice')), 0)
})

test('writes and reads are rate limited per user', async () => {
  mem.hSet(CMK.reached, {
    'games:100': JSON.stringify({day: 1, at: Date.now()}),
  })
  for (let i = 0; i < DISMISSALS_PER_MINUTE; i++) {
    ok(await dismiss({id: 'games:100'}))
  }
  err(await dismiss({id: 'games:100'}), 429, 'rate_limited')
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await overview())
  err(await overview(), 429, 'rate_limited')
  // Another user is unaffected.
  as('t2_bob')
  ok(await overview())
})

test('a redis failure in a hook never breaks the core game', async () => {
  const real = redis.hIncrBy
  stub(redis, 'hIncrBy', async () => {
    const e = Error('redis down')
    e.stack = e.message
    throw e
  })
  try {
    ok(await answer('Coffee'))
    const r = await play([labels[0] ?? ''])
    assert.equal(r.state.status, 'lost')
    assert.equal(finishX(r), undefined)
  } finally {
    stub(redis, 'hIncrBy', real)
  }
})

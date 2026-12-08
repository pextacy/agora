// Feature tests: streak-milestones. Pure helpers are unit-tested; the seen route and the
// finish / state hooks run end to end through src/server/server.ts with the in-memory mocks.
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
import '../src/server/features/streak-milestones.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildExtras,
  recordStreak,
  SMK,
  WRITES_PER_MINUTE,
} from '../src/server/features/streak-milestones.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  isStreakMilestone,
  isStreakMilestonesExtras,
  milestoneLine,
  milestoneShareText,
  milestonesReached,
  nextMilestone,
  STREAK_MILESTONES,
  StreakMilestonesEndpoint,
  type StreakMilestonesExtras,
} from '../src/shared/features/streak-milestones.ts'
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
const label = (i: number) => labels[i] ?? ''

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

const ID = 'streak-milestones'
const seen = (milestone: unknown) =>
  post<{ok: true} | ErrorRsp>(StreakMilestonesEndpoint.Seen, {milestone})
/** The core streak as if the player finished every day up to day 0 (post day 1 extends it). */
const setStreak = (userId: string, current: number) =>
  mem.hSet(K.streak(userId), {
    current: String(current),
    best: String(current),
    lastDay: '0',
  })

// ------------------------------------------------------------------ pure helpers

test('milestone helpers', () => {
  assert.deepEqual(milestonesReached(2), [])
  assert.deepEqual(milestonesReached(7), [3, 7])
  assert.deepEqual(milestonesReached(1000), [...STREAK_MILESTONES])
  assert.equal(nextMilestone(0), 3)
  assert.equal(nextMilestone(7), 14)
  assert.equal(nextMilestone(100), null)
  assert.ok(isStreakMilestone(30))
  assert.ok(!isStreakMilestone(31))
  assert.ok(!isStreakMilestone('7'))
  for (const m of STREAK_MILESTONES) {
    const share = milestoneShareText(m, 'testsub')
    assert.ok(share.includes(`${m}-day`), share)
    assert.ok(share.includes('r/testsub'))
    assert.ok(!/[—!]/.test(share + milestoneLine(m)), share)
  }
  assert.ok(!milestoneShareText(3, '').includes('r/'))
})

test('buildExtras: pending is the highest unseen milestone', () => {
  const x = buildExtras({'r:3': '10', 's:3': '1', 'r:7': '20', junk: '1'}, 8)
  assert.deepEqual(x, {
    current: 8,
    next: 14,
    reached: [
      {milestone: 3, at: 10},
      {milestone: 7, at: 20},
    ],
    pending: 7,
  })
  assert.equal(buildExtras({'r:3': '10', 's:3': '1'}, 3).pending, null)
  assert.equal(buildExtras({'r:3': 'x'}, -2).reached.length, 0)
  assert.equal(buildExtras({}, -2).current, 0)
  assert.ok(isStreakMilestonesExtras(buildExtras({}, 0)))
  assert.ok(!isStreakMilestonesExtras({current: 1, reached: [], pending: 5}))
})

test('recordStreak records once and only celebrates the highest new one', async () => {
  assert.deepEqual(await recordStreak('t2_x', 2, 1), [])
  assert.deepEqual(await recordStreak('t2_x', 15, 5), [3, 7, 14])
  const key = SMK.user('t2_x')
  assert.equal(mem.hGet(key, 's:3'), '1')
  assert.equal(mem.hGet(key, 's:7'), '1')
  assert.equal(mem.hGet(key, 's:14'), undefined)
  assert.equal(mem.ttls.get(key), userDataTtlSeconds)
  assert.deepEqual(await recordStreak('t2_x', 15, 6), [])
  assert.equal(mem.hGet(key, 'r:3'), '5')
  const runs = await Promise.all(
    Array.from({length: 5}, () => recordStreak('t2_y', 3, 1)),
  )
  assert.equal(runs.flat().length, 1)
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 and no extras', async () => {
  as(undefined)
  err(await seen(3), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('a first game reaches nothing', async () => {
  const last = await play([label(0)])
  const x = xOf<StreakMilestonesExtras>(last)
  assert.ok(x)
  assert.equal(x.current, 1)
  assert.equal(x.pending, null)
  assert.equal(x.next, 3)
})

test('reaching 7 days celebrates 7 once, after seen it is gone', async () => {
  setStreak('t2_alice', 6)
  const last = await play([label(0)])
  const x = xOf<StreakMilestonesExtras>(last)
  assert.ok(x)
  assert.equal(x.current, 7)
  assert.equal(x.pending, 7)
  assert.deepEqual(
    x.reached.map(r => r.milestone),
    [3, 7],
  )
  const s1 = await state()
  assert.equal(
    (s1.extras?.[ID] as StreakMilestonesExtras | undefined)?.pending,
    7,
  )
  ok(await seen(7))
  const s2 = await state()
  assert.equal(
    (s2.extras?.[ID] as StreakMilestonesExtras | undefined)?.pending,
    null,
  )
})

test('seen validates the milestone and that it was reached', async () => {
  err(await seen(8), 400, 'empty')
  err(await seen('7'), 400, 'empty')
  err(await seen(null), 400, 'empty')
  err(await seen(30), 404, 'not_found')
  assert.equal(mem.hGet(SMK.user('t2_alice'), 's:30'), undefined)
})

test('seen is rate-limited', async () => {
  await recordStreak('t2_alice', 3, 1)
  for (let i = 0; i < WRITES_PER_MINUTE; i++) ok(await seen(3))
  err(await seen(3), 429, 'rate_limited')
})

test('players only see their own milestones', async () => {
  await recordStreak('t2_bob', 30, 1)
  const s = await state()
  const x = s.extras?.[ID] as StreakMilestonesExtras
  assert.deepEqual(x.reached, [])
})

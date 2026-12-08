// Feature tests: community-goal. Pure helpers are unit-tested; the route and hooks are exercised
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration (the registry index does not
// list it yet). Redis/reddit calls the shared mock lacks are patched locally and restored after.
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
import '../src/server/features/community-goal.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildExtras,
  computeTarget,
  creditAllPlayers,
  creditLaurel,
  ensureGoal,
  GK,
  GOAL_TTL_SECONDS,
  HISTORY_READS_PER_MINUTE,
  isAchieved,
  niceTarget,
  parseGoal,
  recordFinisher,
} from '../src/server/features/community-goal.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  CommunityGoalEndpoint,
  type CommunityGoalExtras,
  type CommunityGoalHistoryRsp,
  GOAL_HISTORY_DAYS,
  GOAL_MAX,
  GOAL_MIN,
  goalPercent,
  goalRemaining,
  isCommunityGoalExtras,
} from '../src/shared/features/community-goal.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'community-goal'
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
  // Paged like the real HSCAN so multi-page crediting is exercised.
  stub(
    redis,
    'hScan',
    async (key: string, cursor: number, _p?: string, count = 10) => {
      const entries = Object.entries(mem.hGetAll(key))
      const page = entries.slice(cursor, cursor + count)
      const next = cursor + count >= entries.length ? 0 : cursor + count
      return {
        cursor: next,
        fieldValues: page.map(([field, value]) => ({field, value})),
      }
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
const history = () =>
  get<CommunityGoalHistoryRsp | ErrorRsp>(CommunityGoalEndpoint.History)

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Misses until the game ends; returns the last response. */
async function finishGame(): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as CommunityGoalExtras | undefined

function setTarget(day: number, target: number): void {
  mem.hSet(GK.goal(day), {target: String(target)})
}

// ------------------------------------------------------------------ pure helpers

test('niceTarget rounds to friendly numbers', () => {
  assert.equal(niceTarget(0), 0)
  assert.equal(niceTarget(-3), 0)
  assert.equal(niceTarget(Number.NaN), 0)
  assert.equal(niceTarget(11.2), 12)
  assert.equal(niceTarget(50), 50)
  assert.equal(niceTarget(52), 50)
  assert.equal(niceTarget(53), 55)
  assert.equal(niceTarget(198), 200)
  assert.equal(niceTarget(204), 200)
  assert.equal(niceTarget(1234), 1230)
})

test('computeTarget scales with recent players and clamps', () => {
  assert.equal(computeTarget([]), GOAL_MIN)
  assert.equal(computeTarget([0, 0]), GOAL_MIN)
  assert.equal(computeTarget([4, 6]), GOAL_MIN)
  assert.equal(computeTarget([40]), 30)
  assert.equal(computeTarget([20, 40, 60]), 30)
  assert.equal(computeTarget([100, 100]), 75)
  assert.equal(computeTarget([1e9]), GOAL_MAX)
  assert.equal(computeTarget([Number.NaN, -5, 40]), 30)
})

test('parseGoal keeps valid records only', () => {
  assert.equal(parseGoal(null), null)
  assert.equal(parseGoal({}), null)
  assert.equal(parseGoal({target: 'x'}), null)
  assert.equal(parseGoal({target: '0', finishers: '4'}), null)
  assert.deepEqual(parseGoal({target: '12'}), {
    target: 12,
    finishers: 0,
    players: 0,
    achievedAt: null,
  })
  assert.deepEqual(
    parseGoal({
      target: '12',
      finishers: '13',
      players: 'junk',
      achievedAt: '1700',
    }),
    {target: 12, finishers: 13, players: 0, achievedAt: 1700},
  )
  assert.equal(parseGoal({target: '5', achievedAt: 'nope'})?.achievedAt, null)
})

test('goalPercent / goalRemaining / isAchieved', () => {
  assert.equal(goalPercent(0, 10), 0)
  assert.equal(goalPercent(5, 10), 50)
  assert.equal(goalPercent(9.99, 10), 99)
  assert.equal(goalPercent(30, 10), 100)
  assert.equal(goalPercent(3, 0), 0)
  assert.equal(goalPercent(Number.NaN, 10), 0)
  assert.equal(goalRemaining(3, 10), 7)
  assert.equal(goalRemaining(12, 10), 0)
  assert.equal(goalRemaining(Number.NaN, 10), 0)
  const g = {target: 3, finishers: 2, players: 4, achievedAt: null}
  assert.equal(isAchieved(g), false)
  assert.equal(isAchieved({...g, finishers: 3}), true)
  assert.equal(isAchieved({...g, achievedAt: 5}), true)
})

test('buildExtras + isCommunityGoalExtras', () => {
  const g = {target: 3, finishers: 3, players: 4, achievedAt: 9}
  const x = buildExtras(2, g, {played: true, laurels: 1}, true)
  assert.deepEqual(x, {
    day: 2,
    target: 3,
    finishers: 3,
    players: 4,
    achieved: true,
    achievedAt: 9,
    played: true,
    earned: true,
    laurels: 1,
    achievedNow: true,
  })
  assert.equal(isCommunityGoalExtras(x), true)
  const anon = buildExtras(
    2,
    {...g, finishers: 1, achievedAt: null},
    {
      played: false,
      laurels: null,
    },
  )
  assert.equal(anon.earned, false)
  assert.equal(anon.achieved, false)
  assert.equal(isCommunityGoalExtras(anon), true)
  assert.equal(isCommunityGoalExtras(null), false)
  assert.equal(isCommunityGoalExtras({...x, target: 0}), false)
  assert.equal(isCommunityGoalExtras({...x, laurels: -1}), false)
  assert.equal(isCommunityGoalExtras({...x, achievedNow: 'yes'}), false)
})

test('keys are namespaced', () => {
  for (const k of [GK.goal(1), GK.players(1), GK.laurels('u'), GK.rate('u', 1)])
    assert.ok(k.startsWith('agora:f:community-goal:'), k)
})

test('recordFinisher: exactly one caller completes the goal', async () => {
  setTarget(5, 5)
  const results = await Promise.all(
    Array.from({length: 12}, () => recordFinisher(5, 1234)),
  )
  assert.equal(results.filter(r => r.achievedNow).length, 1)
  const g = parseGoal(mem.hGetAll(GK.goal(5)))
  assert.equal(g?.finishers, 12)
  assert.equal(g?.achievedAt, 1234)
  assert.equal(mem.ttls.get(GK.goal(5)), GOAL_TTL_SECONDS)
  for (const r of results.filter(x => x.goal.finishers >= 5))
    assert.equal(r.goal.achievedAt, 1234)
})

test('ensureGoal sets the target once from previous days', async () => {
  mem.hSet(GK.goal(6), {target: '10', players: '40'})
  mem.hSet(GK.goal(5), {target: '10', players: '20'})
  // Day 4 has no record: it is not averaged in as zero.
  const g = await ensureGoal(7)
  assert.equal(g.target, niceTarget(30 * 0.75))
  // Fixed for the day even if recent numbers change.
  mem.hSet(GK.goal(6), {players: '400'})
  assert.equal((await ensureGoal(7)).target, g.target)
})

test('creditLaurel is idempotent and sets the TTL', async () => {
  assert.equal(await creditLaurel('t2_x', 3, 99), true)
  assert.equal(await creditLaurel('t2_x', 3, 99), false)
  assert.equal(await creditLaurel('t2_x', 4, 100), true)
  assert.equal(mem.hLen(GK.laurels('t2_x')), 2)
  assert.equal(mem.ttls.get(GK.laurels('t2_x')), userDataTtlSeconds)
})

test('creditAllPlayers pages through every player of an achieved day only', async () => {
  for (let i = 0; i < 25; i++) mem.hSet(GK.players(8), {[`t2_p${i}`]: '1'})
  mem.hSet(GK.goal(8), {target: '10', finishers: '3'})
  assert.deepEqual(await creditAllPlayers(8), {credited: 0, complete: true})
  assert.equal(mem.hLen(GK.laurels('t2_p0')), 0)
  mem.hSet(GK.goal(8), {finishers: '10', achievedAt: '77'})
  assert.deepEqual(await creditAllPlayers(8), {credited: 25, complete: true})
  assert.equal(mem.hGet(GK.laurels('t2_p24'), '8'), '77')
  // Re-running credits nobody twice.
  assert.deepEqual(await creditAllPlayers(8), {credited: 0, complete: true})
  // An exhausted budget stops early.
  mem.hSet(GK.players(8), {t2_late: '1'})
  const out = await creditAllPlayers(8, -1)
  assert.equal(out.complete, false)
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out viewers see the goal but no laurels; history needs login', async () => {
  as(undefined)
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.day, 1)
  assert.equal(x.target, GOAL_MIN)
  assert.equal(x.finishers, 0)
  assert.equal(x.played, false)
  assert.equal(x.laurels, null)
  assert.equal(x.earned, false)
  err(await history(), 401, 'login_required')
})

test('a guess marks the player; the target is fixed for the day', async () => {
  const s0 = xOf(await state())
  assert.equal(s0?.played, false)
  assert.equal(s0?.laurels, 0)
  const g = ok(await guess('Volcano'))
  const x = xOf(g)
  assert.equal(x?.played, true)
  assert.equal(x?.players, 1)
  assert.equal(x?.finishers, 0)
  assert.equal(mem.hGet(GK.players(1), 't2_alice'), '1')
  assert.equal(mem.ttls.get(GK.players(1)), userDataTtlSeconds)
  assert.equal(mem.ttls.get(GK.goal(1)), GOAL_TTL_SECONDS)
  ok(await guess('Dinosaur'))
  assert.equal(xOf(await state())?.players, 1, 'counted once')
})

test('reaching the goal credits everyone who played', async () => {
  setTarget(1, 2)
  // Alice plays but does not finish yet.
  ok(await guess('Volcano'))
  // Bob finishes: 1/2.
  as('t2_bob')
  const b = xOf(await finishGame())
  assert.equal(b?.finishers, 1)
  assert.equal(b?.achieved, false)
  assert.equal(b?.achievedNow, false)
  assert.equal(b?.laurels, 0)
  // Carol's finish completes the goal.
  as('t2_carol')
  ok(await guess(labels[0] ?? 'x'))
  const c = xOf(await finishGame())
  assert.equal(c?.finishers, 2)
  assert.equal(c?.achieved, true)
  assert.equal(c?.achievedNow, true)
  assert.equal(c?.earned, true)
  assert.equal(c?.laurels, 1)
  assert.ok((c?.achievedAt ?? 0) > 0)
  // Bob and Alice (unfinished) earn theirs on their next load; repeated loads do not add more.
  as('t2_bob')
  assert.equal(xOf(await state())?.laurels, 1)
  assert.equal(xOf(await state())?.laurels, 1)
  as('t2_alice')
  const a = xOf(await state())
  assert.equal(a?.earned, true)
  assert.equal(a?.laurels, 1)
  assert.equal(a?.achievedNow, false)
  // Someone who has not played sees the goal reached but no laurel yet.
  as('t2_dave')
  const d0 = xOf(await state())
  assert.equal(d0?.achieved, true)
  assert.equal(d0?.earned, false)
  assert.equal(d0?.laurels, 0)
  // ...and earns one with their first guess; finishing later does not re-trigger achievedNow.
  const d1 = xOf(ok(await guess('Volcano')))
  assert.equal(d1?.earned, true)
  assert.equal(d1?.laurels, 1)
  const d2 = xOf(await finishGame())
  assert.equal(d2?.achievedNow, false)
  assert.equal(d2?.finishers, 3)
  assert.equal(d2?.laurels, 1)
})

test('rollover credits absent players and sets the next goal', async () => {
  setTarget(1, 1)
  ok(await guess('Volcano')) // alice plays, never returns
  as('t2_bob')
  const b = xOf(await finishGame())
  assert.equal(b?.achievedNow, true)
  // Pretend the day was busier so the next goal scales up.
  mem.hSet(GK.goal(1), {players: '40'})
  assert.equal(mem.hLen(GK.laurels('t2_alice')), 0)
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  assert.equal(mem.hGet(GK.laurels('t2_alice'), '1') !== undefined, true)
  const g2 = parseGoal(mem.hGetAll(GK.goal(2)))
  assert.equal(g2?.target, 30)
  // Old post: shows today's goal (day 2) and its guesses do not count toward it.
  as('t2_carol', 't3_post1')
  const s = await state()
  assert.equal(s.isCurrentDay, false)
  assert.equal(xOf(s)?.day, 2)
  const g = ok(await guess('Volcano'))
  assert.equal(xOf(g), undefined)
  assert.equal(mem.hGet(GK.players(1), 't2_carol'), undefined)
  assert.equal(mem.hGet(GK.players(2), 't2_carol'), undefined)
  // Today's post counts.
  as('t2_carol', 't3_post2')
  const g2x = xOf(ok(await guess('Volcano')))
  assert.equal(g2x?.day, 2)
  assert.equal(g2x?.players, 1)
})

test('history lists recent goals newest first and catches up laurels', async () => {
  // Synthetic past: days 1..20 with goals; the live day becomes 20.
  for (let d = 1; d <= 20; d++) {
    mem.hSet(GK.goal(d), {
      target: '10',
      finishers: d % 2 === 0 ? '12' : '4',
      players: '15',
      ...(d % 2 === 0 ? {achievedAt: String(d * 1000)} : {}),
    })
  }
  mem.hSet(GK.players(18), {t2_alice: '1'})
  mem.hSet(GK.players(17), {t2_alice: '1'})
  mem.del(GK.goal(15)) // a day with no record is omitted
  mem.set('agora:day', '20')
  const h = ok(await history())
  const days = h.days.map(d => d.day)
  assert.equal(days[0], 20)
  assert.ok(!days.includes(15))
  assert.ok(days.every(d => d > 20 - GOAL_HISTORY_DAYS))
  assert.deepEqual(
    days,
    [...days].sort((a, b) => b - a),
  )
  assert.equal(h.achievedCount, h.days.filter(d => d.achieved).length)
  const d18 = h.days.find(d => d.day === 18)
  assert.deepEqual(d18, {
    day: 18,
    target: 10,
    finishers: 12,
    players: 15,
    achieved: true,
    youPlayed: true,
    youEarned: true,
  })
  const d17 = h.days.find(d => d.day === 17)
  assert.equal(d17?.youPlayed, true)
  assert.equal(d17?.youEarned, false)
  // Day 18's laurel was missing (rollover never credited it): the history call fixes that.
  assert.equal(h.laurels, 1)
  assert.equal(h.today?.day, 20)
  assert.ok(h.today && isCommunityGoalExtras(h.today))
})

test('history is rate-limited per user', async () => {
  for (let i = 0; i < HISTORY_READS_PER_MINUTE; i++) ok(await history())
  err(await history(), 429, 'rate_limited')
  as('t2_bob')
  ok(await history())
})

test('a broken goal record never breaks the core game', async () => {
  // A wrong-typed key makes the hook throw; state and guesses still work.
  mem.set(GK.goal(1), 'oops')
  const s = await state()
  assert.equal(xOf(s), undefined)
  const g = ok(await guess('Volcano'))
  assert.equal(g.result, 'miss')
})

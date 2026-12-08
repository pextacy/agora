// Feature tests: weekly-challenge. Pure helpers (ISO weeks, the weekly pick, per-game progress)
// are unit-tested; the route and hooks run end to end through src/server/server.ts with the
// in-memory Redis/Reddit mocks. The module is imported for its side-effect registration.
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
import '../src/server/features/weekly-challenge.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {DK, parseWallet} from '../src/server/features/drachma-shop.ts'
import {
  buildView,
  parseHistory,
  settle,
  WCK,
} from '../src/server/features/weekly-challenge.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  CHALLENGE_POOL,
  challengeById,
  challengeFor,
  challengeLabel,
  gameContribution,
  hash32,
  isoWeekEnd,
  isoWeekKey,
  isoWeekOf,
  isoWeekStart,
  isWeekKey,
  isWeeklyChallengeExtras,
  WEEKLY_REWARD_DRACHMAS,
  WEEKLY_SCORE_CAP_PER_GAME,
  WeeklyChallengeEndpoint,
  type WeeklyChallengeExtras,
  type WeeklyChallengeRsp,
  weekLeftText,
} from '../src/shared/features/weekly-challenge.ts'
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

const ID = 'weekly-challenge'
const me = () => get<WeeklyChallengeRsp | ErrorRsp>(WeeklyChallengeEndpoint.Me)
const utc = (y: number, m: number, d: number, hr = 12) =>
  Date.UTC(y, m - 1, d, hr)

function view(
  found: number[],
  n: number,
  status: GuessView['status'],
  strikes: number,
): Pick<GuessView, 'status' | 'strikes' | 'tiles'> {
  return {
    status,
    strikes,
    tiles: Array.from({length: n}, (_, i) => ({
      rank: i + 1,
      label: 'x',
      share: 1,
      found: found.includes(i + 1),
    })),
  }
}

// ------------------------------------------------------------------ pure helpers

test('ISO weeks follow the ISO 8601 rules in UTC', () => {
  assert.deepEqual(isoWeekOf(utc(2026, 1, 1)), {year: 2026, week: 1})
  assert.deepEqual(isoWeekOf(utc(2021, 1, 1)), {year: 2020, week: 53})
  assert.deepEqual(isoWeekOf(utc(2024, 12, 30)), {year: 2025, week: 1})
  assert.equal(isoWeekKey(utc(2026, 12, 8)), '2026-W50')
  assert.equal(isoWeekKey(utc(2026, 12, 13, 23)), '2026-W50')
  assert.equal(isoWeekKey(utc(2026, 12, 14, 0)), '2026-W51')
  assert.equal(isoWeekStart(utc(2026, 12, 10)), Date.UTC(2026, 11, 7))
  assert.equal(isoWeekStart(utc(2026, 12, 13)), Date.UTC(2026, 11, 7))
  assert.equal(isoWeekEnd(utc(2026, 12, 7, 0)), Date.UTC(2026, 11, 14))
  assert.ok(isWeekKey('2026-W01'))
  assert.ok(isWeekKey('2020-W53'))
  assert.ok(!isWeekKey('2026-W00'))
  assert.ok(!isWeekKey('2026-W54'))
  assert.ok(!isWeekKey('nope'))
  assert.ok(!isWeekKey(5))
  assert.equal(weekLeftText(utc(2026, 12, 13, 20)), 'Ends today')
  assert.equal(weekLeftText(utc(2026, 12, 12, 20)), '1 day left')
  assert.equal(weekLeftText(utc(2026, 12, 7, 1)), '6 days left')
})

test('the weekly pick is deterministic, valid and differs from last week', () => {
  assert.equal(hash32('a'), hash32('a'))
  assert.notEqual(hash32('a'), hash32('b'))
  const seen = new Set<string>()
  let t = utc(2026, 1, 5)
  let prev = challengeFor(t - 7 * 86_400_000)
  for (let i = 0; i < 104; i++) {
    const c = challengeFor(t)
    assert.ok(CHALLENGE_POOL.includes(c))
    assert.equal(challengeFor(t + 3 * 86_400_000), c, 'same all week')
    assert.notEqual(c.id, prev.id, isoWeekKey(t))
    seen.add(c.id)
    prev = c
    t += 7 * 86_400_000
  }
  assert.equal(seen.size, CHALLENGE_POOL.length)
  assert.equal(challengeById('tiles-30')?.target, 30)
  assert.equal(challengeById('nope'), null)
})

test('labels are plain and contain the target', () => {
  for (const c of CHALLENGE_POOL) {
    const l = challengeLabel(c)
    assert.ok(l.includes(String(c.target)), l)
    assert.ok(!/[—!]/.test(l), l)
  }
})

test('gameContribution per metric', () => {
  const won0 = view([1, 2, 3, 4], 4, 'won', 0)
  const won2 = view([1, 2, 3, 4], 4, 'won', 2)
  const lost = view([2, 4], 4, 'lost', 3)
  assert.equal(gameContribution('tiles', lost, 10), 2)
  assert.equal(gameContribution('clean', won0, 10), 1)
  assert.equal(gameContribution('clean', won2, 10), 0)
  assert.equal(gameContribution('clean', view([], 4, 'lost', 0), 0), 0)
  assert.equal(gameContribution('top1', won0, 0), 1)
  assert.equal(gameContribution('top1', lost, 0), 0)
  assert.equal(gameContribution('games', lost, 0), 1)
  assert.equal(gameContribution('games', view([], 4, 'playing', 0), 0), 0)
  assert.equal(gameContribution('score', lost, 42.4), 42)
  assert.equal(gameContribution('score', lost, 9999), WEEKLY_SCORE_CAP_PER_GAME)
  assert.equal(gameContribution('score', lost, -5), 0)
  assert.equal(gameContribution('score', lost, Number.NaN), 0)
  assert.equal(gameContribution('clear', won2, 0), 1)
  assert.equal(gameContribution('clear', lost, 0), 0)
  assert.equal(gameContribution('last', lost, 0), 1)
  assert.equal(gameContribution('last', view([1], 4, 'lost', 3), 0), 0)
  assert.equal(gameContribution('answers', won0, 100), 0)
})

test('buildView clamps progress and parseHistory drops junk', () => {
  const def = CHALLENGE_POOL[0]
  assert.ok(def)
  const now = utc(2026, 12, 8)
  const v = buildView(
    def,
    '2026-W50',
    {progress: '999', done: '5', paid: '1'},
    now,
  )
  assert.equal(v.progress, def.target)
  assert.equal(v.done, true)
  assert.equal(v.completedAt, 5)
  assert.equal(v.rewardPaid, true)
  assert.equal(v.endsAt, Date.UTC(2026, 11, 14))
  const empty = buildView(def, '2026-W50', {progress: 'x'}, now)
  assert.equal(empty.progress, 0)
  assert.equal(empty.done, false)
  const hist = parseHistory({
    '2026-W48': JSON.stringify({id: 'clear-3', at: 10}),
    '2026-W49': JSON.stringify({id: 'tiles-30', at: 20}),
    '2026-W47': JSON.stringify({id: 'nope', at: 20}),
    '2026-W46': '{bad',
    junk: JSON.stringify({id: 'clear-3', at: 1}),
    '2026-W45': JSON.stringify({id: 'clear-3', at: -1}),
  })
  assert.deepEqual(
    hist.map(h => h.week),
    ['2026-W49', '2026-W48'],
  )
  assert.equal(hist[0]?.label, 'Find 30 answers this week')
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 and no extras', async () => {
  as(undefined)
  err(await me(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('state extras and the route show this week', async () => {
  const s = await state()
  const x = s.extras?.[ID]
  assert.ok(isWeeklyChallengeExtras(x))
  const def = challengeFor(Date.now())
  assert.equal(x.current.id, def.id)
  assert.equal(x.current.week, isoWeekKey(Date.now()))
  assert.equal(x.current.progress, 0)
  const r = ok(await me())
  assert.equal(r.current.id, def.id)
  assert.deepEqual(r.history, [])
})

test('a finished game adds progress once per post', async () => {
  const def = challengeFor(Date.now())
  const week = isoWeekKey(Date.now())
  const last = await play(labels)
  const x = xOf<WeeklyChallengeExtras>(last)
  assert.ok(x)
  const expected = Math.min(
    def.target,
    def.metric === 'answers'
      ? 0
      : gameContribution(def.metric, last.state, last.finalScore ?? 0),
  )
  assert.equal(x.current.progress, expected)
  const key = WCK.week('t2_alice', week)
  assert.equal(mem.hGet(key, 'g:1'), '1')
  assert.equal(mem.ttls.get(key), userDataTtlSeconds)
  // A repeat finish of the same post cannot count twice.
  err(await guess('Volcano'), 409, 'game_over')
  const r = ok(await me())
  assert.equal(r.current.progress, expected)
})

test('reaching the target completes once and pays the reward once', async () => {
  const def = challengeFor(Date.now())
  const week = isoWeekKey(Date.now())
  mem.hSet(WCK.week('t2_alice', week), {progress: String(def.target)})
  const last = await play([label(0)])
  const x = xOf<WeeklyChallengeExtras>(last)
  assert.ok(x)
  assert.equal(x.completedNow, true)
  assert.equal(x.gained, WEEKLY_REWARD_DRACHMAS)
  assert.equal(x.current.done, true)
  assert.equal(x.current.rewardPaid, true)
  const wallet = parseWallet(mem.get(DK.wallet('t2_alice')))
  const award = JSON.parse(mem.get(DK.award(1, 't2_alice')) ?? '{}') as {
    gained?: number
  }
  assert.equal(wallet.balance, (award.gained ?? 0) + WEEKLY_REWARD_DRACHMAS)
  // Settling again is a no-op.
  const again = await settle('t2_alice', week, def, Date.now())
  assert.deepEqual(again, {completedNow: false, gained: 0})
  assert.equal(
    parseWallet(mem.get(DK.wallet('t2_alice'))).balance,
    wallet.balance,
  )
  const r = ok(await me())
  assert.equal(r.history.length, 1)
  assert.equal(r.history[0]?.week, week)
})

test('concurrent settles pay once', async () => {
  const def = challengeFor(Date.now())
  const week = isoWeekKey(Date.now())
  mem.hSet(WCK.week('t2_bob', week), {progress: String(def.target)})
  const outs = await Promise.all(
    Array.from({length: 6}, () => settle('t2_bob', week, def, Date.now())),
  )
  assert.equal(outs.filter(o => o.completedNow).length, 1)
  assert.equal(
    outs.reduce((s, o) => s + o.gained, 0),
    WEEKLY_REWARD_DRACHMAS,
  )
  assert.equal(
    parseWallet(mem.get(DK.wallet('t2_bob'))).balance,
    WEEKLY_REWARD_DRACHMAS,
  )
})

test('answers move an answer goal once per day', async () => {
  const week = isoWeekKey(Date.now())
  const key = WCK.week('t2_alice', week)
  const def = challengeFor(Date.now())
  ok(await post(Endpoint.Answer, {answer: 'Sunglasses'}))
  if (def.metric === 'answers') {
    assert.equal(mem.hGet(key, 'progress'), '1')
    assert.equal(mem.hGet(key, 'a:1'), '1')
  } else {
    assert.equal(mem.hGet(key, 'progress'), undefined)
  }
})

test('the route is rate-limited', async () => {
  for (let i = 0; i < 30; i++) ok(await me())
  err(await me(), 429, 'rate_limited')
})

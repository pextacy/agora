// Feature tests: player-lookup. Pure helpers plus the lookup route end to end through the real
// router with the in-memory mocks, reading data written by the core leaderboard, the reports,
// anti-cheat and mod-dashboard features (mod-dashboard bans go through its real route).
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
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

import '../src/server/features/player-lookup.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {ACK} from '../src/server/features/anti-cheat.ts'
import {
  buildRecord,
  PLK,
  parseBan,
  reportsByKey,
  resolveUserId,
  summariseGames,
  windowDays,
} from '../src/server/features/player-lookup.ts'
import {K} from '../src/server/keys.ts'
import {ModDashboardEndpoint} from '../src/shared/features/mod-dashboard.ts'
import {
  LOOKUP_RECENT_MAX,
  LOOKUP_WINDOW_DAYS,
  PlayerLookupEndpoint,
  type PlayerLookupRsp,
  parseLookupName,
} from '../src/shared/features/player-lookup.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}
/** Acts as a moderator (the cached mod check in src/server/perm.ts). */
function asMod(userId = 't2_mod') {
  as(userId)
  mem.set(`agora:mod:name_${userId}`.toLowerCase(), '1')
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

function ok<T>(r: {status: number; body: unknown}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const state = async () => ok<StateRsp>(await get<StateRsp>(Endpoint.State))

const ID = 'player-lookup'
const lookup = (name: string) =>
  get<PlayerLookupRsp | ErrorRsp>(
    `${PlayerLookupEndpoint.Lookup}?username=${encodeURIComponent(name)}`,
  )

// ------------------------------------------------------------------ pure helpers

test('parseLookupName accepts Reddit-shaped names only', () => {
  assert.equal(parseLookupName(' u/Alice_1 '), 'Alice_1')
  assert.equal(parseLookupName('/u/bob-2'), 'bob-2')
  assert.equal(parseLookupName('ab'), '')
  assert.equal(parseLookupName('a b c'), '')
  assert.equal(parseLookupName(7), '')
})

test('windowDays and summariseGames', () => {
  assert.deepEqual(windowDays(3), [3, 2, 1])
  assert.equal(windowDays(100).length, LOOKUP_WINDOW_DAYS)
  assert.equal(windowDays(100)[0], 100)
  const days = Array.from({length: 14}, (_, i) => 20 - i)
  const scores = days.map((_, i) => (i % 3 === 2 ? null : i * 10))
  const s = summariseGames(days, scores)
  assert.equal(s.daysPlayed, 10)
  assert.equal(s.recent.length, LOOKUP_RECENT_MAX)
  assert.deepEqual(s.recent[0], {postDay: 20, score: 0})
  assert.equal(s.bestScore, 130)
  assert.deepEqual(summariseGames([1], [undefined]), {
    daysPlayed: 0,
    recent: [],
    bestScore: null,
  })
})

test('parseBan drops lapsed or malformed records', () => {
  assert.equal(parseBan(null, 0), null)
  assert.equal(parseBan('{x', 0), null)
  assert.equal(parseBan(JSON.stringify({until: 5}), 10), null)
  assert.deepEqual(
    parseBan(JSON.stringify({until: 50, reason: 'spam', by: 'mod1', x: 1}), 10),
    {
      until: 50,
      reason: 'spam',
      by: 'mod1',
    },
  )
})

// ------------------------------------------------------------------ hooks + resolve

test('answering indexes the username; Reddit is the fallback', async () => {
  as('t2_alice')
  ok(await post(Endpoint.Answer, {answer: 'Pizza'}))
  assert.equal(mem.get(PLK.id('name_t2_alice')), 't2_alice')
  assert.equal(mem.ttls.get(PLK.id('name_t2_alice')), userDataTtlSeconds)
  assert.equal(await resolveUserId('NAME_T2_ALICE'), 't2_alice')
  stub(reddit, 'getUserByUsername', async (n: string) =>
    n === 'carol' ? {id: 't2_carol'} : undefined,
  )
  assert.equal(await resolveUserId('carol'), 't2_carol')
  assert.equal(await resolveUserId('nobody'), null)
})

// ------------------------------------------------------------------ route

test('mods only, validated and rate limited', async () => {
  err(await lookup('someone'), 403, 'blocked')
  assert.equal((await state()).extras?.[ID], undefined)
  as(undefined)
  err(await lookup('someone'), 401, 'login_required')
  asMod()
  assert.deepEqual((await state()).extras?.[ID], {isMod: true})
  err(await lookup(''), 400, 'empty')
  err(await lookup('x'.repeat(41)), 400, 'too_long')
  err(await lookup('no spaces'), 400, 'empty')
  stub(reddit, 'getUserByUsername', async () => undefined)
  err(await lookup('ghost_user'), 404, 'not_found')
  for (let i = 0; i < 16; i++) await lookup('ghost_user')
  err(await lookup('ghost_user'), 429, 'rate_limited')
})

test('the record joins scores, streak, reports, flags and bans without answers', async () => {
  as('t2_alice')
  ok(await post(Endpoint.Answer, {answer: 'Secret answer text'}))
  await redis.set(K.currentDay, '5')
  for (const [d, s] of [
    [5, 420],
    [3, 610],
    [2, 90],
  ] as const)
    await redis.zAdd(K.leaderboard(d), {member: 't2_alice', score: s})
  await redis.hSet(K.streak('t2_alice'), {
    current: '1',
    best: '3',
    lastDay: '5',
  })
  await redis.hSet(reportsByKey(4), {'t2_alice|#': '2', 't2_alice|abc': '{}'})
  await redis.hSet(reportsByKey(1), {'t2_alice|#': '1'})
  await redis.hSet(ACK.flag(3, 't2_alice'), {
    status: 'pending',
    username: 'name_t2_alice',
    flaggedAt: '1',
    'r:fast_finish': JSON.stringify({
      code: 'fast_finish',
      detail: 'Perfect board in 3.2s',
      at: 1,
    }),
  })
  const until = Date.now() + 86_400_000
  await redis.set(
    ACK.ban('t2_alice'),
    JSON.stringify({
      userId: 't2_alice',
      username: 'x',
      by: 'mod2',
      at: 1,
      until,
      reason: 'Too fast',
      postDay: 3,
    }),
  )

  asMod()
  stub(reddit, 'getUserByUsername', async (n: string) => ({
    id: n === 'name_t2_alice' ? 't2_alice' : 't2_other',
    username: n,
  }))
  ok(
    await post(ModDashboardEndpoint.Ban, {
      username: 'name_t2_alice',
      days: 3,
      reason: 'Spam answers',
    }),
  )
  const r = ok<PlayerLookupRsp>(await lookup('u/name_t2_alice'))
  assert.equal(r.username, 'name_t2_alice')
  assert.equal(r.daysPlayed, 3)
  assert.deepEqual(r.recent, [
    {postDay: 5, score: 420},
    {postDay: 3, score: 610},
    {postDay: 2, score: 90},
  ])
  assert.equal(r.bestScore, 610)
  assert.deepEqual(r.streak, {current: 1, best: 3})
  assert.deepEqual(r.reports, {tiles: 3, boards: 2})
  assert.deepEqual(r.flags, [
    {postDay: 3, status: 'pending', reasons: ['Perfect board in 3.2s']},
  ])
  assert.equal(r.answerBan?.reason, 'Spam answers')
  assert.equal(r.answerBan?.by, 'name_t2_mod')
  assert.ok((r.answerBan?.until ?? 0) > Date.now())
  assert.deepEqual(r.leaderboardBan, {until, reason: 'Too fast', by: 'mod2'})
  assert.ok(!JSON.stringify(r).includes('Secret'), 'answers never leak')
})

test('a banned name with no games still has a record', async () => {
  const rec = await buildRecord('quiet_one', null, 3, Date.now())
  assert.equal(rec.daysPlayed, 0)
  assert.equal(rec.answerBan, null)
  asMod()
  stub(reddit, 'getUserByUsername', async (n: string) => ({
    id: 't2_quiet',
    username: n,
  }))
  ok(await post(ModDashboardEndpoint.Ban, {username: 'quiet_one', days: 1}))
  const r = ok<PlayerLookupRsp>(await lookup('quiet_one'))
  assert.equal(r.daysPlayed, 0)
  assert.ok(r.answerBan)
})

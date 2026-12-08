// Feature test: combo. Pure run/label/profile maths, then the guess/finish/state hooks and the
// profile route end to end through the real router with the in-memory Redis/Reddit mocks.
// Reddit/realtime/settings/scheduler calls other features might make are stubbed locally.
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
import '../src/server/features/combo.ts'
import {
  addGame,
  CK,
  emptyProfile,
  parseGame,
  parseProfile,
  recordFinish,
  recordGameBest,
  toExtras,
  toProfile,
} from '../src/server/features/combo.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  COMBO_RECENT_MAX,
  ComboEndpoint,
  type ComboExtras,
  type ComboMeRsp,
  comboLabel,
  currentRun,
  longestRun,
} from '../src/shared/features/combo.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'combo'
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
const comboOf = (x: {extras?: {[k: string]: unknown}}) =>
  x.extras?.[ID] as ComboExtras | undefined

const HITS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

// ================================================================== pure helpers

test('currentRun / longestRun / comboLabel', () => {
  assert.equal(currentRun([]), 0)
  assert.equal(currentRun(['hit', 'hit', 'miss']), 0)
  assert.equal(currentRun(['miss', 'hit', 'hit', 'hit']), 3)
  assert.equal(longestRun([]), 0)
  assert.equal(longestRun(['hit', 'hit', 'hit', 'miss', 'hit']), 3)
  assert.equal(longestRun(['miss', 'hit', 'miss', 'hit', 'hit']), 2)
  assert.equal(comboLabel(0), '')
  assert.equal(comboLabel(1), '')
  assert.equal(comboLabel(2), 'x2')
  assert.equal(comboLabel(7.9), 'x7')
  assert.equal(comboLabel(Number.NaN), '')
})

test('toExtras: live combo only while playing', () => {
  assert.deepEqual(toExtras(['hit', 'hit'], true, 4), {
    current: 2,
    gameBest: 2,
    personalBest: 4,
    playing: true,
  })
  const over = toExtras(['hit', 'hit', 'hit', 'miss'], false, 0)
  assert.equal(over.current, 0)
  assert.equal(over.gameBest, 3)
  assert.equal(over.playing, false)
})

test('parseProfile / parseGame tolerate bad stored data', () => {
  assert.deepEqual(parseProfile(undefined), emptyProfile())
  assert.deepEqual(parseProfile('not json'), emptyProfile())
  assert.deepEqual(parseProfile('null'), emptyProfile())
  const p = parseProfile(
    JSON.stringify({
      best: 9999,
      bestDay: -2,
      games: 'x',
      comboGames: 5,
      sum: -4,
      recent: [{day: 3, best: 2}, {day: 'x'}, null, {day: 1.5, best: 1}],
      counted: [3, 'a', -1, 2],
    }),
  )
  assert.equal(p.best, 100, 'capped')
  assert.equal(p.bestDay, null)
  assert.equal(p.games, 0)
  assert.equal(p.comboGames, 0, 'never above games')
  assert.equal(p.sum, 0)
  assert.deepEqual(p.recent, [{day: 3, best: 2}])
  assert.deepEqual(p.counted, [3, 2])

  assert.equal(parseGame(undefined), null)
  assert.equal(parseGame('{'), null)
  assert.deepEqual(parseGame('{"best":3.7,"at":5}'), {best: 3, at: 5})
  assert.deepEqual(parseGame('{"best":"x"}'), {best: 0, at: 0})
})

test('addGame: personal best, recent list, idempotent per post', () => {
  let p = emptyProfile()
  const g1 = addGame(p, 1, 3)
  assert.ok(g1)
  assert.equal(g1.best, 3)
  assert.equal(g1.bestDay, 1)
  assert.equal(g1.games, 1)
  assert.equal(g1.comboGames, 1)
  assert.equal(addGame(g1, 1, 8), null, 'same post counted once')
  // A single hit is not a combo: never a personal best.
  const g2 = addGame(g1, 2, 1)
  assert.ok(g2)
  assert.equal(g2.best, 3)
  assert.equal(g2.comboGames, 1)
  const g3 = addGame(g2, 3, 5)
  assert.ok(g3)
  assert.equal(g3.best, 5)
  assert.equal(g3.bestDay, 3)
  assert.deepEqual(
    g3.recent.map(r => r.day),
    [3, 2, 1],
  )
  const view = toProfile(g3)
  assert.equal(view.average, 3)
  assert.equal(view.games, 3)
  assert.equal(view.comboGames, 2)

  // An old post finished late sorts by day; the list is capped.
  p = g3
  for (let d = 10; d < 10 + COMBO_RECENT_MAX + 5; d++) {
    p = addGame(p, d, 2) ?? p
  }
  assert.equal(p.recent.length, COMBO_RECENT_MAX)
  assert.equal(p.recent[0]?.day, 10 + COMBO_RECENT_MAX + 4)
  const late = addGame(p, 5, 2)
  assert.ok(late)
  assert.ok(!late.recent.some(r => r.day === 5), 'older than the window')
  assert.equal(toProfile(emptyProfile()).average, 0)
  assert.equal(toProfile(emptyProfile()).bestDay, null)
})

// ================================================================== redis helpers

test('recordGameBest only raises, sets a TTL and survives concurrency', async () => {
  const now = Date.now()
  await recordGameBest(4, 't2_bob', 0, now)
  assert.equal(mem.get(CK.game(4, 't2_bob')), undefined, 'nothing to record')
  await recordGameBest(4, 't2_bob', 3, now)
  await recordGameBest(4, 't2_bob', 2, now)
  assert.equal(parseGame(mem.get(CK.game(4, 't2_bob')))?.best, 3)
  const exp = mem.expiresAt.get(CK.game(4, 't2_bob'))
  assert.ok(exp && exp > now + (userDataTtlSeconds - 60) * 1000)
  await Promise.all(
    [4, 6, 5, 2].map(n =>
      recordGameBest(4, 't2_bob', n, now).catch(() => undefined),
    ),
  )
  const best = parseGame(mem.get(CK.game(4, 't2_bob')))?.best ?? 0
  assert.ok(best >= 4 && best <= 6, `raised: ${best}`)
  await recordGameBest(4, 't2_bob', 6, now)
  assert.equal(parseGame(mem.get(CK.game(4, 't2_bob')))?.best, 6)
})

test('recordFinish counts once and reports a new best', async () => {
  const now = Date.now()
  const a = await recordFinish(1, 't2_bob', 4, now)
  assert.deepEqual(a, {
    gameBest: 4,
    previousBest: 0,
    personalBest: 4,
    newBest: true,
  })
  const again = await recordFinish(1, 't2_bob', 4, now)
  assert.equal(again.newBest, false)
  assert.equal(again.personalBest, 4)
  const b = await recordFinish(2, 't2_bob', 2, now)
  assert.deepEqual(b, {
    gameBest: 2,
    previousBest: 4,
    personalBest: 4,
    newBest: false,
  })
  const prof = parseProfile(mem.get(CK.profile('t2_bob')))
  assert.equal(prof.games, 2)
  assert.equal(prof.sum, 6)
  const exp = mem.expiresAt.get(CK.profile('t2_bob'))
  assert.ok(exp && exp > now + (userDataTtlSeconds - 60) * 1000)

  // Concurrent finishes of the same post count once.
  await Promise.all(
    Array.from({length: 5}, () =>
      recordFinish(3, 't2_carol', 3, now).catch(() => null),
    ),
  )
  assert.equal(parseProfile(mem.get(CK.profile('t2_carol'))).games, 1)
})

// ================================================================== end to end

test('state extras: zero combo before the first guess, none when logged out with no board view', async () => {
  const s = await state()
  const x = comboOf(s)
  assert.ok(x, 'combo extras present')
  assert.deepEqual(x, {
    current: 0,
    gameBest: 0,
    personalBest: 0,
    playing: true,
  })
  as(undefined)
  const anon = await state()
  const ax = comboOf(anon)
  if (ax) assert.equal(ax.personalBest, 0)
})

test('hits build a live combo, a miss resets it, the game best is stored', async () => {
  const r1 = await guess(HITS[0] ?? '')
  assert.equal(r1.result, 'hit')
  assert.equal(comboOf(r1)?.current, 1)
  const r2 = await guess(HITS[1] ?? '')
  assert.equal(comboOf(r2)?.current, 2)
  assert.equal(comboOf(r2)?.gameBest, 2)
  const r3 = await guess(HITS[2] ?? '')
  assert.equal(comboOf(r3)?.current, 3)
  assert.equal(parseGame(mem.get(CK.game(1, 't2_alice')))?.best, 3)
  assert.equal(
    mem.ttls.get(CK.game(1, 't2_alice')),
    undefined,
    'TTL via set expiration',
  )
  assert.ok(mem.expiresAt.get(CK.game(1, 't2_alice')))

  const miss = await guess(JUNK[0] ?? '')
  assert.equal(miss.result, 'miss')
  assert.equal(comboOf(miss)?.current, 0)
  assert.equal(comboOf(miss)?.gameBest, 3)

  // A repeat is not a counted guess: the combo is unchanged.
  const hit = await guess(HITS[3] ?? '')
  assert.equal(comboOf(hit)?.current, 1)
  const rep = await guess(HITS[3] ?? '')
  assert.equal(rep.result, 'repeat')
  assert.equal(comboOf(rep)?.current, 1)

  const s = await state()
  assert.equal(comboOf(s)?.current, 1)
  assert.equal(comboOf(s)?.gameBest, 3)
})

test('finishing records the personal best without changing the score', async () => {
  let last: GuessRsp | undefined
  for (const h of HITS.slice(0, 4)) last = await guess(h)
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = await guess(j)
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  const x = comboOf(last)
  assert.ok(x?.final, 'final record on the finishing guess')
  assert.deepEqual(x.final, {
    gameBest: 4,
    previousBest: 0,
    personalBest: 4,
    newBest: true,
  })
  assert.equal(x.playing, false)
  assert.equal(x.current, 0)
  assert.equal(x.personalBest, 4)
  // Display-only: the final score is the board score (no combo bonus).
  assert.equal(last.finalScore, last.state.score)

  const s = await state()
  assert.equal(comboOf(s)?.personalBest, 4)
  assert.equal(comboOf(s)?.gameBest, 4)

  const me = ok(await get<ComboMeRsp>(ComboEndpoint.Me))
  assert.equal(me.profile.best, 4)
  assert.equal(me.profile.bestDay, 1)
  assert.equal(me.profile.games, 1)
  assert.equal(me.profile.comboGames, 1)
  assert.deepEqual(me.profile.recent, [{day: 1, best: 4}])
})

test('profile route: login required, empty profile, rate limited', async () => {
  as(undefined)
  err(await get(ComboEndpoint.Me), 401, 'login_required')
  as('t2_dave')
  const empty = ok(await get<ComboMeRsp>(ComboEndpoint.Me))
  assert.equal(empty.profile.best, 0)
  assert.equal(empty.profile.games, 0)
  assert.deepEqual(empty.profile.recent, [])
  let limited = false
  for (let i = 0; i < 40 && !limited; i++) {
    const r = await get<ComboMeRsp | ErrorRsp>(ComboEndpoint.Me)
    if (r.status === 429) {
      err(r, 429, 'rate_limited')
      limited = true
    }
  }
  assert.ok(limited)
})

test('a broken profile in redis never breaks the game', async () => {
  mem.set(CK.profile('t2_alice'), '{oops')
  mem.set(CK.game(1, 't2_alice'), 'nope')
  const r = await guess(HITS[0] ?? '')
  assert.equal(r.result, 'hit')
  assert.equal(comboOf(r)?.personalBest, 0)
  const r2 = await guess(HITS[1] ?? '')
  assert.equal(comboOf(r2)?.current, 2)
  assert.equal(parseGame(mem.get(CK.game(1, 't2_alice')))?.best, 2)
  const s = await state()
  assert.equal(comboOf(s)?.current, 2)
})

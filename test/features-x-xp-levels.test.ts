// Feature test: xp-levels. Pure ladder/XP maths, then the finish hook, state extras and the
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
import '../src/server/features/xp-levels.ts'
import {
  grantXp,
  isPerfect,
  parseAward,
  toProfile,
  XK,
} from '../src/server/features/xp-levels.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  LEVELS,
  levelFor,
  XP_PERFECT_BONUS,
  type XpFinishExtras,
  XpLevelsEndpoint,
  type XpProfileRsp,
  type XpStateExtras,
  xpForGame,
} from '../src/shared/features/xp-levels.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'xp-levels'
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

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

/** Plays `hits` then misses until the game ends; returns the finishing response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
    if (last.state.status !== 'playing') return last
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

function view(over: Partial<GuessView>): GuessView {
  return {
    boardDay: 0,
    prompt: 'p',
    seeded: true,
    totalAnswers: 10,
    strikesMax: 3,
    strikes: 0,
    status: 'won',
    score: 100,
    tiles: [
      {rank: 1, label: 'a', share: 60, found: true},
      {rank: 2, label: 'b', share: 40, found: true},
    ],
    misses: [],
    history: ['hit', 'hit'],
    ...over,
  }
}

// ================================================================== pure helpers

test('levelFor: thresholds, progress and the top rank', () => {
  assert.deepEqual(
    LEVELS.map(l => l.name),
    ['Citizen', 'Orator', 'Magistrate', 'Philosopher', 'Strategos', 'Archon'],
  )
  for (let i = 1; i < LEVELS.length; i++) {
    assert.ok((LEVELS[i]?.min ?? 0) > (LEVELS[i - 1]?.min ?? 0))
  }
  const zero = levelFor(0)
  assert.equal(zero.level, 1)
  assert.equal(zero.name, 'Citizen')
  assert.equal(zero.nextName, 'Orator')
  assert.equal(zero.toNext, 150)
  assert.equal(zero.pct, 0)

  assert.equal(levelFor(149).level, 1)
  assert.equal(levelFor(149).pct, 99)
  assert.equal(levelFor(150).level, 2)
  assert.equal(levelFor(150).pct, 0)
  assert.equal(levelFor(275).pct, 50)
  assert.equal(levelFor(400).name, 'Magistrate')
  assert.equal(levelFor(900).name, 'Philosopher')
  assert.equal(levelFor(1800).name, 'Strategos')

  const top = levelFor(10_000)
  assert.equal(top.name, 'Archon')
  assert.equal(top.nextMin, null)
  assert.equal(top.nextName, null)
  assert.equal(top.toNext, 0)
  assert.equal(top.pct, 100)

  // Garbage counts as zero.
  assert.equal(levelFor(-50).xp, 0)
  assert.equal(levelFor(Number.NaN).xp, 0)
  assert.equal(levelFor(Number.POSITIVE_INFINITY).level, 1)
  assert.equal(levelFor(12.9).xp, 12)
})

test('xpForGame: base + half score + capped streak + perfect bonus', () => {
  assert.deepEqual(xpForGame({score: 0, streak: 0, perfect: false}), {
    total: 10,
    parts: {base: 10, score: 0, streak: 0, perfect: 0},
  })
  assert.deepEqual(xpForGame({score: 57, streak: 3, perfect: false}), {
    total: 10 + 28 + 15,
    parts: {base: 10, score: 28, streak: 15, perfect: 0},
  })
  const perfect = xpForGame({score: 100, streak: 40, perfect: true})
  assert.equal(perfect.parts.streak, 50, 'streak capped at 10 days')
  assert.equal(perfect.parts.perfect, XP_PERFECT_BONUS)
  assert.equal(perfect.total, 10 + 50 + 50 + 20)
  // Defensive clamps.
  assert.equal(
    xpForGame({score: 1e9, streak: 0, perfect: false}).parts.score,
    100,
  )
  assert.equal(xpForGame({score: -5, streak: -2, perfect: false}).total, 10)
  assert.equal(
    xpForGame({score: Number.NaN, streak: Number.NaN, perfect: false}).total,
    10,
  )
})

test('isPerfect needs a win with every tile found', () => {
  assert.equal(isPerfect(view({})), true)
  assert.equal(isPerfect(view({status: 'lost'})), false)
  assert.equal(
    isPerfect(
      view({
        tiles: [
          {rank: 1, label: 'a', share: 60, found: true},
          {rank: 2, label: 'b', share: 40, found: false},
        ],
      }),
    ),
    false,
  )
  assert.equal(isPerfect(view({tiles: []})), false)
})

test('toProfile and parseAward tolerate bad stored data', () => {
  const p = toProfile({xp: 'abc', games: '-3', perfect: '2', best: '40'})
  assert.equal(p.progress.xp, 0)
  assert.equal(p.games, 0)
  assert.equal(p.perfect, 2)
  assert.equal(p.best, 40)
  assert.equal(toProfile(undefined).progress.level, 1)

  assert.equal(parseAward(undefined), null)
  assert.equal(parseAward('not json'), null)
  assert.equal(parseAward('{"pending":true,"postDay":1,"at":1}'), null)
  assert.equal(parseAward('{"postDay":1}'), null)
  const good = parseAward(
    JSON.stringify({
      postDay: 2,
      gained: 30,
      parts: {base: 10, score: 20, streak: 0, perfect: 0},
      before: 140,
      after: 170,
      levelBefore: 1,
      levelAfter: 2,
      leveledUp: false,
      at: 5,
    }),
  )
  assert.ok(good)
  assert.equal(good.leveledUp, true, 'recomputed from the levels')
})

// ================================================================== grantXp

test('grantXp pays once per post, refreshes TTLs and tracks counters', async () => {
  const now = Date.now()
  const first = await grantXp({
    postDay: 5,
    userId: 't2_bob',
    score: 60,
    streak: 2,
    perfect: true,
    now,
  })
  assert.equal(first.fresh, true)
  assert.equal(first.award.gained, 10 + 30 + 10 + 20)
  assert.equal(first.award.before, 0)
  assert.equal(first.award.after, 70)

  const again = await grantXp({
    postDay: 5,
    userId: 't2_bob',
    score: 100,
    streak: 9,
    perfect: true,
    now,
  })
  assert.equal(again.fresh, false)
  assert.deepEqual(again.award, first.award)

  const prof = toProfile(mem.hGetAll(XK.profile('t2_bob')))
  assert.equal(prof.progress.xp, 70)
  assert.equal(prof.games, 1)
  assert.equal(prof.perfect, 1)
  assert.equal(prof.best, 70)
  assert.equal(mem.ttls.get(XK.profile('t2_bob')), userDataTtlSeconds)
  const exp = mem.expiresAt.get(XK.award(5, 't2_bob'))
  assert.ok(exp && exp > now + (userDataTtlSeconds - 60) * 1000)

  // Another post adds up and keeps the best single game.
  const second = await grantXp({
    postDay: 6,
    userId: 't2_bob',
    score: 10,
    streak: 3,
    perfect: false,
    now,
  })
  assert.equal(second.award.before, 70)
  assert.equal(second.award.after, 70 + 10 + 5 + 15)
  const prof2 = toProfile(mem.hGetAll(XK.profile('t2_bob')))
  assert.equal(prof2.games, 2)
  assert.equal(prof2.perfect, 1)
  assert.equal(prof2.best, 70)
})

test('grantXp detects a level up and concurrent grants pay once', async () => {
  mem.hSet(XK.profile('t2_carol'), {xp: '140'})
  const results = await Promise.all(
    Array.from({length: 5}, () =>
      grantXp({
        postDay: 3,
        userId: 't2_carol',
        score: 20,
        streak: 0,
        perfect: false,
        now: Date.now(),
      }).catch(() => null),
    ),
  )
  const fresh = results.filter(r => r?.fresh)
  assert.equal(fresh.length, 1)
  const award = fresh[0]?.award
  assert.ok(award)
  assert.equal(award.before, 140)
  assert.equal(award.after, 160)
  assert.equal(award.levelBefore, 1)
  assert.equal(award.levelAfter, 2)
  assert.equal(award.leveledUp, true)
  assert.equal(mem.hGet(XK.profile('t2_carol'), 'xp'), '160')
})

test('grantXp releases its claim when the XP write fails', async () => {
  const realIncr = redis.hIncrBy
  stub(redis, 'hIncrBy', async () => {
    throw Error('redis down')
  })
  try {
    await assert.rejects(
      grantXp({
        postDay: 4,
        userId: 't2_dan',
        score: 10,
        streak: 0,
        perfect: false,
        now: Date.now(),
      }),
    )
  } finally {
    Object.defineProperty(redis, 'hIncrBy', {
      value: realIncr,
      configurable: true,
      writable: true,
    })
  }
  assert.equal(mem.get(XK.award(4, 't2_dan')), undefined)
  const retry = await grantXp({
    postDay: 4,
    userId: 't2_dan',
    score: 10,
    streak: 0,
    perfect: false,
    now: Date.now(),
  })
  assert.equal(retry.fresh, true)
  assert.equal(retry.award.after, 15)
})

// ================================================================== end to end

test('logged-out players get no extras and the profile route needs login', async () => {
  as(undefined)
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
  err(await get(XpLevelsEndpoint.Profile), 401, 'login_required')
})

test('a perfect board earns base + score + streak + perfect XP', async () => {
  const before = await state()
  const st = before.extras?.[ID] as XpStateExtras | undefined
  assert.ok(st)
  assert.equal(st.profile.progress.xp, 0)
  assert.equal(st.profile.progress.name, 'Citizen')
  assert.equal(st.today, null)

  const end = await play(prologueLabels)
  assert.equal(end.state.status, 'won')
  assert.ok(end.state.tiles.every(t => t.found))
  const fin = end.extras?.[ID] as XpFinishExtras | undefined
  assert.ok(fin, 'finish extras expected')
  const score = end.finalScore ?? end.state.score
  const want = 10 + Math.floor(Math.min(200, score) / 2) + 5 + 20
  assert.equal(fin.award.gained, want)
  assert.deepEqual(fin.award.parts, {
    base: 10,
    score: Math.floor(Math.min(200, score) / 2),
    streak: 5,
    perfect: 20,
  })
  assert.equal(fin.award.postDay, 1)
  assert.equal(fin.profile.progress.xp, want)
  assert.equal(fin.profile.games, 1)
  assert.equal(fin.profile.perfect, 1)

  // State now reports the award for this post.
  const s = await state()
  const st2 = s.extras?.[ID] as XpStateExtras | undefined
  assert.ok(st2)
  assert.equal(st2.profile.progress.xp, want)
  assert.deepEqual(st2.today, fin.award)

  const prof = ok(await get<XpProfileRsp>(XpLevelsEndpoint.Profile))
  assert.equal(prof.profile.progress.xp, want)
  assert.deepEqual(prof.today, fin.award)

  // Another player is untouched.
  as('t2_zed')
  const other = ok(await get<XpProfileRsp>(XpLevelsEndpoint.Profile))
  assert.equal(other.profile.progress.xp, 0)
  assert.equal(other.today, null)
})

test('a lost board earns no perfect bonus; a level up is reported', async () => {
  mem.hSet(XK.profile('t2_alice'), {xp: '395', games: '12'})
  const end = await play(prologueLabels.slice(0, 2))
  assert.equal(end.state.status, 'lost')
  const fin = end.extras?.[ID] as XpFinishExtras | undefined
  assert.ok(fin)
  assert.equal(fin.award.parts.perfect, 0)
  assert.equal(fin.award.before, 395)
  assert.equal(fin.award.levelBefore, 2)
  assert.equal(fin.award.levelAfter, 3)
  assert.equal(fin.award.leveledUp, true)
  assert.equal(fin.profile.progress.name, 'Magistrate')
  assert.equal(fin.profile.games, 13)

  // Guesses after the end change nothing.
  const late = await guess(prologueLabels[3] ?? 'x')
  assert.notEqual(late.status, 200)
  const prof = ok(await get<XpProfileRsp>(XpLevelsEndpoint.Profile))
  assert.equal(prof.profile.progress.xp, fin.award.after)
})

test('a broken XP write never breaks the finish', async () => {
  // A stale pending claim (e.g. an interrupted request) blocks the award but not the game.
  mem.set(XK.award(1, 't2_alice'), JSON.stringify({pending: true}))
  const end = await play(prologueLabels.slice(0, 1))
  assert.notEqual(end.state.status, 'playing')
  assert.equal(end.extras?.[ID], undefined)
  const s = await state()
  const st = s.extras?.[ID] as XpStateExtras | undefined
  assert.ok(st)
  assert.equal(st.today, null)
  assert.equal(st.profile.progress.xp, 0)
})

test('the profile route is rate limited', async () => {
  for (let i = 0; i < 30; i++) {
    ok(await get<XpProfileRsp>(XpLevelsEndpoint.Profile))
  }
  err(await get(XpLevelsEndpoint.Profile), 429, 'rate_limited')
  as('t2_other')
  ok(await get<XpProfileRsp>(XpLevelsEndpoint.Profile))
})

test('client posts cannot grant XP', async () => {
  const r = await post(XpLevelsEndpoint.Profile, {xp: 99999})
  assert.notEqual(r.status, 200)
  assert.equal(mem.hGet(XK.profile('t2_alice'), 'xp'), undefined)
})

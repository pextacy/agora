// Player-facing feature modules (stats, achievements, streak-freeze, hints, hard-mode) exercised
// through the real HTTP router and hook pipeline, backed by the in-memory Redis mock.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, afterEach, before, beforeEach, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  settings,
} from '@devvit/web/server'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {finishBadges} from '../src/server/features/achievements.ts'
import {recordGame} from '../src/server/features/stats.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type LeaderboardRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import type {
  AchievementsExtras,
  CabinetRsp,
  SeenRsp,
} from '../src/shared/features/achievements.ts'
import type {
  HardModeExtras,
  HardModeToggleRsp,
} from '../src/shared/features/hard-mode.ts'
import type {
  GiveUpRsp,
  HintsExtras,
  HintUseRsp,
} from '../src/shared/features/hints.ts'
import type {
  StatsFinishExtras,
  StatsMeRsp,
} from '../src/shared/features/stats.ts'
import type {
  StreakCalendarRsp,
  StreakFreezeFinish,
  StreakFreezeState,
} from '../src/shared/features/streak-freeze.ts'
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

// ------------------------------------------------------------------ local patches

/** Defines `impl` on `target`, returning a restore function (same idea as the mock's patch). */
function patchObj<T extends object>(
  target: T,
  impl: {[K in keyof T]?: unknown},
): () => void {
  const saved = new Map<PropertyKey, PropertyDescriptor | undefined>()
  for (const name of Object.keys(impl)) {
    saved.set(name, Object.getOwnPropertyDescriptor(target, name))
    Object.defineProperty(target, name, {
      value: impl[name as keyof T],
      configurable: true,
      writable: true,
    })
  }
  return () => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(target, name, desc)
      else delete (target as Record<PropertyKey, unknown>)[name]
    }
  }
}

/**
 * Redis methods the shared mock lacks (used by the features under test), plus a WATCH/MULTI
 * transaction that also queues hSet / hDel / del (hard-mode's toggle uses tx.hSet).
 */
function patchRedisExtras(m: MemoryRedis): () => void {
  const allZ = (key: string) => m.zRange(key, 0, -1)
  return patchObj(redis, {
    zRemRangeByRank: async (key: string, start: number, stop: number) => {
      const drop = m.zRange(key, start, stop).map(x => x.member)
      return m.zRem(key, drop)
    },
    zRemRangeByScore: async (key: string, min: number, max: number) => {
      const drop = allZ(key)
        .filter(x => x.score >= min && x.score <= max)
        .map(x => x.member)
      return m.zRem(key, drop)
    },
    zIncrBy: async (key: string, member: string, value: number) => {
      const next = (m.zScore(key, member) ?? 0) + value
      m.zAdd(key, {member, score: next})
      return next
    },
    hKeys: async (key: string) => Object.keys(m.hGetAll(key)),
    hMGet: async (key: string, fields: string[]) =>
      fields.map(f => m.hGet(key, f) ?? null),
    watch: async (...keys: string[]) => {
      const seen = new Map(keys.map(k => [k, m.version(k)]))
      const queue: (() => unknown)[] = []
      let multi = false
      const q = (name: string, fn: () => unknown) => {
        if (!multi) throw Error(`test mock: ${name} outside MULTI`)
        queue.push(fn)
        return tx
      }
      const tx = {
        multi: async () => {
          multi = true
        },
        set: async (
          key: string,
          value: string,
          opts?: Parameters<MemoryRedis['set']>[2],
        ) => q('set', () => m.set(key, value, opts)),
        hSet: async (key: string, fields: Record<string, string>) =>
          q('hSet', () => m.hSet(key, fields)),
        hSetNX: async (key: string, field: string, value: string) =>
          q('hSetNX', () => m.hSetNX(key, field, value)),
        hDel: async (key: string, fields: string[]) =>
          q('hDel', () => m.hDel(key, fields)),
        del: async (...ks: string[]) => q('del', () => m.del(...ks)),
        exec: async () => {
          for (const [k, v] of seen) if (m.version(k) !== v) return null
          return queue.map(fn => fn())
        },
        discard: async () => {
          queue.length = 0
        },
        unwatch: async () => {
          seen.clear()
          return tx
        },
      }
      return tx
    },
  })
}

/** Platform calls made by other features during the same requests: harmless stubs. */
function patchPlatform(): () => void {
  const undo = [
    patchObj(settings, {
      get: async () => undefined,
      getAll: async () => ({}),
    }),
    patchObj(realtime, {send: async () => {}}),
    patchObj(reddit, {
      getModerators: () => ({all: async () => []}),
      submitComment: async () => {
        throw Error('test: comments disabled')
      },
    }),
  ]
  return () => {
    for (const u of undo.reverse()) u()
  }
}

/** Errors logged by the features under test (other features' noise is ignored). */
const OURS = /^(stats|achievements|hints|hard-mode|streak-freeze)$/
let featureErrors: string[] = []

function captureConsole(): () => void {
  const saved = {error: console.error, log: console.log, warn: console.warn}
  const record = (...args: unknown[]) => {
    const text = args
      .map(a => (a instanceof Error ? (a.stack ?? a.message) : String(a)))
      .join(' ')
    const head = text.split('\n')[0] ?? ''
    if (
      /^feature [a-z-]+ .*failed/.test(head)
        ? OURS.test(head.split(' ')[1] ?? '')
        : OURS.test(head.split(':')[0] ?? '')
    ) {
      featureErrors.push(text)
    }
  }
  console.error = record
  console.warn = record
  console.log = () => {}
  return () => {
    console.error = saved.error
    console.log = saved.log
    console.warn = saved.warn
  }
}

// ------------------------------------------------------------------ harness

before(async () => {
  restore.push(
    patchRedis(mem),
    patchReddit(fake),
    patchRedisExtras(mem),
    patchPlatform(),
    captureConsole(),
  )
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
  const info = server.address() as AddressInfo
  serverURL = `http://127.0.0.1:${info.port}`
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
  featureErrors = []
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

afterEach(() => {
  assert.deepEqual(featureErrors, [], 'features under test logged failures')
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
  const body = r.body as ErrorRsp
  assert.equal(body.code, code)
  assert.equal(typeof body.error, 'string')
}

const guess = async (g: string) =>
  ok(await post<GuessRsp>(Endpoint.Guess, {guess: g}))
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const statsMe = async () => ok(await get<StatsMeRsp>('api/f/stats/me'))
const cabinet = async () => ok(await get<CabinetRsp>('api/f/achievements/me'))
const useHint = () => post<HintUseRsp | ErrorRsp>('api/f/hints/use', {})
const giveUp = (confirm: unknown = true) =>
  post<GiveUpRsp | ErrorRsp>('api/f/hints/give-up', {confirm})
const toggleHard = (on: unknown) =>
  post<HardModeToggleRsp | ErrorRsp>('api/f/hard-mode/toggle', {on})
const calendar = () =>
  get<StreakCalendarRsp | ErrorRsp>('api/f/streak-freeze/calendar')

function extra<T>(r: {extras?: Record<string, unknown>}, id: string): T {
  const v = r.extras?.[id]
  assert.ok(v !== undefined, `extras.${id} present`)
  return v as T
}

/** Visible labels of the board played on `postDay`, rank order. */
async function labelsOf(postDay: number): Promise<string[]> {
  const board = await getBoard(postDay - 1)
  assert.ok(board, `board for post day ${postDay}`)
  const removed = new Set(board.removed)
  return board.tiles.filter(t => !removed.has(t.key)).map(t => t.label)
}

const MISSES = ['Spaceship', 'Volcano', 'Dinosaur', 'Submarine']

/** Hits every tile of the post's board; returns the last (finishing) response. */
async function winAll(postDay = 1): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const l of await labelsOf(postDay)) last = await guess(l)
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  return last
}

/** Hits the first `hits` tiles, then misses until the game is lost. */
async function lose(hits: number, postDay = 1): Promise<GuessRsp> {
  const labels = await labelsOf(postDay)
  for (const l of labels.slice(0, hits)) {
    assert.equal((await guess(l)).result, 'hit')
  }
  let last: GuessRsp | undefined
  for (const m of MISSES) {
    last = await guess(m)
    assert.equal(last.result, 'miss')
    if (last.state.status !== 'playing') break
  }
  assert.ok(last)
  assert.equal(last.state.status, 'lost')
  return last
}

const shareSum = (v: GuessView, onlyFound = true) =>
  v.tiles
    .filter(t => !onlyFound || t.found)
    .reduce((a, t) => a + (t.share ?? 0), 0)

/** Advances the live day by `n` (no answers: seeded boards). */
async function advance(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const out = await rollover(Date.now(), {force: true})
    assert.equal(out.rolled, true)
  }
}

const postOf = (day: number) => `t3_post${day}`

// ================================================================== stats

test('stats: logged out and brand-new players', async () => {
  as(undefined)
  assert.deepEqual(await statsMe(), {signedIn: false})
  as('t2_alice')
  const s = await statsMe()
  assert.ok(s.signedIn)
  assert.equal(s.played, 0)
  assert.equal(s.won, 0)
  assert.equal(s.winPct, null)
  assert.equal(s.avgScore, null)
  assert.equal(s.bestScore, null)
  assert.equal(s.accuracy, null)
  assert.equal(s.since, null)
  assert.deepEqual(s.distribution, Array(10).fill(0))
  assert.deepEqual(s.recent, [])
  assert.equal(s.currentDay, 1)
})

test('stats: a flawless win is recorded once with every counter', async () => {
  const last = await winAll()
  const score = last.state.score
  assert.equal(last.finalScore, score)
  const fin = extra<StatsFinishExtras>(last, 'stats')
  assert.deepEqual(fin, {newBest: false, played: 1, score})

  const s = await statsMe()
  assert.ok(s.signedIn)
  assert.equal(s.played, 1)
  assert.equal(s.won, 1)
  assert.equal(s.winPct, 100)
  assert.equal(s.perfect, 1)
  assert.equal(s.tilesFound, 8)
  assert.equal(s.tilesTotal, 8)
  assert.equal(s.hits, 8)
  assert.equal(s.misses, 0)
  assert.equal(s.accuracy, 100)
  assert.equal(s.seededPlayed, 1)
  assert.equal(s.avgScore, score)
  assert.equal(s.bestScore, score)
  assert.equal(s.bestScoreDay, 1)
  assert.equal(s.since, 1)
  assert.equal(s.currentStreak, 1)
  assert.equal(s.bestStreak, 1)
  const bucket = Math.min(9, Math.floor(score / 10))
  assert.equal(s.distribution[bucket], 1)
  assert.equal(
    s.distribution.reduce((a, b) => a + b, 0),
    1,
  )
  assert.equal(s.recent.length, 1)
  assert.equal(s.recent[0]?.day, 1)
  assert.equal(s.recent[0]?.score, score)
  assert.equal(s.recent[0]?.perfect, true)

  // User data is on the retention TTL.
  for (const k of [
    'agora:f:stats:u:t2_alice',
    'agora:f:stats:games:t2_alice',
    'agora:f:stats:recent:t2_alice',
  ]) {
    assert.equal(mem.ttls.get(k), userDataTtlSeconds, k)
  }

  // Another player's stats are separate.
  as('t2_bob')
  const b = await statsMe()
  assert.ok(b.signedIn)
  assert.equal(b.played, 0)
})

test('stats: recordGame is idempotent per post', async () => {
  const last = await winAll()
  const board = await getBoard(0)
  assert.ok(board)
  const again = await recordGame({
    postDay: 1,
    currentDay: 1,
    userId: 't2_alice',
    username: 'name_t2_alice',
    board,
    view: last.state,
    score: last.state.score,
    streak: last.streak,
  })
  assert.equal(again, null)
  const s = await statsMe()
  assert.ok(s.signedIn)
  assert.equal(s.played, 1)
})

test('stats: loss then win across days; averages, accuracy, newBest, order', async () => {
  const lost = await lose(1)
  const lostScore = lost.state.score
  assert.equal(extra<StatsFinishExtras>(lost, 'stats').newBest, false)

  await advance(1)
  as('t2_alice', postOf(2))
  const won = await winAll(2)
  const fin = extra<StatsFinishExtras>(won, 'stats')
  assert.equal(fin.played, 2)
  assert.equal(fin.newBest, won.state.score > lostScore)

  const s = await statsMe()
  assert.ok(s.signedIn)
  assert.equal(s.played, 2)
  assert.equal(s.won, 1)
  assert.equal(s.winPct, 50)
  assert.equal(s.perfect, 1)
  assert.equal(s.hits, 9)
  assert.equal(s.misses, 3)
  assert.equal(s.accuracy, Math.round((9 / 12) * 100))
  assert.equal(
    s.avgScore,
    Math.round(((lostScore + won.state.score) / 2) * 10) / 10,
  )
  assert.equal(s.bestScore, Math.max(lostScore, won.state.score))
  assert.deepEqual(
    s.recent.map(g => g.day),
    [1, 2],
  )
  assert.equal(s.recent[0]?.won, false)
  assert.equal(s.recent[1]?.won, true)
  assert.equal(s.currentStreak, 2)
})

// ================================================================== achievements

test('achievements: flawless win unlocks badges; seen clears the celebration queue', async () => {
  const st = await state()
  const before = extra<AchievementsExtras>(st, 'achievements')
  assert.equal(before.loggedIn, true)
  assert.equal(before.earned, 0)
  assert.ok(before.total >= 14)

  const last = await winAll()
  const fin = extra<AchievementsExtras>(last, 'achievements')
  const ids = fin.newly.map(b => b.id)
  for (const id of ['first-steps', 'oracle', 'flawless']) {
    assert.ok(ids.includes(id as never), `${id} unlocked`)
  }
  assert.ok(!ids.includes('clutch'))
  assert.ok(!ids.includes('historian'))
  assert.ok(fin.newly.every(b => b.day === 1 && b.at > 0))
  assert.equal(fin.earned, fin.newly.length)

  const cab = await cabinet()
  assert.equal(cab.loggedIn, true)
  assert.equal(cab.counts.games, 1)
  assert.equal(cab.citizens, 1)
  const fs = cab.badges.find(b => b.id === 'first-steps')
  assert.equal(fs?.earned?.day, 1)
  assert.equal(fs?.holders, 1)
  assert.equal(cab.badges.find(b => b.id === 'centurion')?.earned, null)
  assert.equal(cab.badges.find(b => b.id === 'regular')?.progress, 1)

  const seen = ok(await post<SeenRsp>('api/f/achievements/seen', {ids}))
  assert.equal(seen.ok, true)
  assert.equal(seen.cleared, ids.length)
  const after = extra<AchievementsExtras>(await state(), 'achievements')
  assert.deepEqual(after.newly, [])
  assert.equal(after.earned, ids.length)
})

test('achievements: seen validates input and login', async () => {
  as(undefined)
  err(
    await post('api/f/achievements/seen', {ids: ['oracle']}),
    401,
    'login_required',
  )
  const out = extra<AchievementsExtras>(await state(), 'achievements')
  assert.deepEqual(out, {
    loggedIn: false,
    earned: 0,
    total: out.total,
    newly: [],
  })
  as('t2_alice')
  err(await post('api/f/achievements/seen', {ids: []}), 400, 'empty')
  err(await post('api/f/achievements/seen', {ids: 'oracle'}), 400, 'empty')
  err(await post('api/f/achievements/seen', {ids: ['nope']}), 400, 'empty')
  err(await post('api/f/achievements/seen', {ids: [42]}), 400, 'empty')
})

test('achievements: bullseye on a first-guess #1 hit only', async () => {
  const [first, second] = await labelsOf(1)
  assert.ok(first && second)
  const g1 = await guess(first)
  assert.equal(g1.tileIndex, 0)
  const ex = extra<AchievementsExtras>(g1, 'achievements')
  assert.deepEqual(
    ex.newly.map(b => b.id),
    ['bullseye'],
  )
  const g2 = await guess(second)
  assert.equal(g2.extras?.achievements, undefined)

  // Bob's first guess hits #2: no bullseye.
  as('t2_bob')
  const b1 = await guess(second)
  assert.equal(b1.result, 'hit')
  assert.equal(b1.extras?.achievements, undefined)
})

test('achievements: clutch win with one strike left; a loss earns only first steps', async () => {
  const labels = await labelsOf(1)
  await guess(MISSES[0] ?? '')
  await guess(MISSES[1] ?? '')
  let last: GuessRsp | undefined
  for (const l of labels) last = await guess(l)
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  assert.equal(last.state.strikes, 2)
  const ids = extra<AchievementsExtras>(last, 'achievements').newly.map(
    b => b.id,
  )
  assert.ok(ids.includes('clutch'))
  assert.ok(ids.includes('oracle'))
  assert.ok(!ids.includes('flawless'))

  as('t2_bob')
  const lost = await lose(0)
  const bIds = extra<AchievementsExtras>(lost, 'achievements').newly.map(
    b => b.id,
  )
  assert.ok(bIds.includes('first-steps'))
  for (const id of ['oracle', 'flawless', 'clutch', 'bullseye']) {
    assert.ok(!bIds.includes(id as never), id)
  }
})

test('achievements: early bird on answering, streak badge on state load', async () => {
  ok(await post(Endpoint.Answer, {answer: 'Phone'}))
  const cab = await cabinet()
  assert.equal(cab.counts.answers, 1)
  assert.ok(cab.badges.find(b => b.id === 'early-bird')?.earned)
  assert.equal(cab.badges.find(b => b.id === 'voice')?.earned, null)

  // A 3-day streak (yesterday) is recognised on the next state load.
  mem.hSet(K.streak('t2_alice'), {current: '3', best: '3', lastDay: '0'})
  const ex = extra<AchievementsExtras>(await state(), 'achievements')
  const ids = ex.newly.map(b => b.id)
  assert.ok(ids.includes('streak-3'))
  assert.ok(!ids.includes('streak-7'))
})

test('achievements: historian on an old post; podium at rollover', async () => {
  // Five players finish day 1 with distinct scores (more hits = more points).
  for (let i = 0; i < 5; i++) {
    as(`t2_p${i}`)
    await lose(i + 1)
  }
  await advance(1)
  for (let i = 0; i < 5; i++) {
    as(`t2_p${i}`, postOf(2))
    const podium = (await cabinet()).badges.find(b => b.id === 'podium')
    assert.equal(Boolean(podium?.earned), i >= 2, `p${i} podium`)
  }
  // Rolling over again does not double-award (claim key) and day 2 has no players.
  as('t2_late', postOf(1))
  const last = await winAll(1)
  const ids = extra<AchievementsExtras>(last, 'achievements').newly.map(
    b => b.id,
  )
  assert.ok(ids.includes('historian'))
})

test('achievements: finishBadges pure rules', () => {
  const view = (o: Partial<GuessView>): GuessView => ({
    boardDay: 0,
    prompt: 'p',
    seeded: true,
    totalAnswers: 0,
    strikesMax: 3,
    strikes: 0,
    status: 'won',
    score: 80,
    tiles: [],
    misses: [],
    history: [],
    ...o,
  })
  const streak = {current: 30, best: 30, playedToday: true}
  const now = 1_000_000
  const ids = finishBadges({
    c: {view: view({}), score: 80, streak, postDay: 5, currentDay: 5},
    games: 100,
    closesAt: now + 30 * 60_000,
    now,
  })
  for (const id of [
    'first-steps',
    'oracle',
    'flawless',
    'mind-reader',
    'regular',
    'centurion',
    'night-owl',
    'streak-3',
    'streak-7',
    'streak-30',
  ]) {
    assert.ok(ids.includes(id as never), id)
  }
  assert.ok(!ids.includes('historian'))
  assert.ok(!ids.includes('clutch'))

  const lossIds = finishBadges({
    c: {
      view: view({status: 'lost', strikes: 3}),
      score: 10,
      streak: {current: 0, best: 0, playedToday: false},
      postDay: 4,
      currentDay: 5,
    },
    games: 9,
    closesAt: now + 2 * 60 * 60_000,
    now,
  })
  assert.deepEqual(lossIds, ['first-steps', 'historian'])
  // Hard mode clutch: 2 strikes max, 1 used.
  const hard = finishBadges({
    c: {
      view: view({strikesMax: 2, strikes: 1}),
      score: 20,
      streak: {current: 1, best: 1, playedToday: true},
      postDay: 5,
      currentDay: 5,
    },
    games: 1,
    closesAt: null,
    now,
  })
  assert.ok(hard.includes('clutch'))
  assert.ok(!hard.includes('night-owl'))
})

// ================================================================== streak freeze

test('streak-freeze: state extras logged out / new player', async () => {
  as(undefined)
  const lo = extra<StreakFreezeState>(await state(), 'streak-freeze')
  assert.equal(lo.loggedIn, false)
  assert.equal(lo.freezes, 0)
  as('t2_alice')
  const s = extra<StreakFreezeState>(await state(), 'streak-freeze')
  assert.equal(s.loggedIn, true)
  assert.equal(s.freezes, 0)
  assert.equal(s.max, 2)
  assert.equal(s.every, 7)
  assert.equal(s.nextEarnIn, 7)
  assert.equal(s.pendingBridge, false)
})

test('streak-freeze: reaching a 7-day streak earns one; capped at 2', async () => {
  mem.hSet(K.streak('t2_alice'), {current: '6', best: '6', lastDay: '0'})
  const last = await winAll()
  assert.equal(last.streak.current, 7)
  const fin = extra<StreakFreezeFinish>(last, 'streak-freeze')
  assert.equal(fin.earned, true)
  assert.equal(fin.capped, false)
  assert.equal(fin.freezes, 1)
  assert.equal(fin.streak, 7)
  const s = extra<StreakFreezeState>(await state(), 'streak-freeze')
  assert.equal(s.freezes, 1)
  assert.equal(s.lastEarnedDay, 1)
  assert.equal(s.nextEarnIn, 7)

  const cal = ok(await calendar()) as StreakCalendarRsp
  assert.equal(cal.currentDay, 1)
  assert.equal(cal.days.length, 1)
  assert.deepEqual(cal.days[0], {
    day: 1,
    score: last.state.score,
    late: false,
    frozen: false,
  })
  assert.equal(cal.current, 7)
  assert.equal(cal.totalEarned, 1)
  assert.equal(cal.totalUsed, 0)

  // Bob already banks the maximum.
  as('t2_bob')
  mem.hSet('agora:f:streak-freeze:u:t2_bob', {freezes: '2'})
  mem.hSet(K.streak('t2_bob'), {current: '13', best: '13', lastDay: '0'})
  const b = extra<StreakFreezeFinish>(await winAll(), 'streak-freeze')
  assert.equal(b.earned, false)
  assert.equal(b.capped, true)
  assert.equal(b.freezes, 2)
  // Non-multiples of 7 earn nothing.
  as('t2_carol')
  mem.hSet(K.streak('t2_carol'), {current: '4', best: '4', lastDay: '0'})
  const c = extra<StreakFreezeFinish>(await winAll(), 'streak-freeze')
  assert.equal(c.earned, false)
  assert.equal(c.capped, false)
  assert.equal(c.freezes, 0)
})

test('streak-freeze: bridges exactly one missed day; preview never consumes', async () => {
  await advance(2) // live day 3; alice last played day 1
  mem.hSet(K.streak('t2_alice'), {current: '5', best: '5', lastDay: '1'})
  mem.hSet('agora:f:streak-freeze:u:t2_alice', {freezes: '1'})

  as('t2_alice', postOf(3))
  const st = await state()
  assert.equal(st.streak.current, 5)
  const sx = extra<StreakFreezeState>(st, 'streak-freeze')
  assert.equal(sx.pendingBridge, true)
  assert.equal(sx.freezes, 1)
  // Reading state twice still does not consume.
  await state()
  assert.equal(mem.hGet('agora:f:streak-freeze:u:t2_alice', 'freezes'), '1')

  const last = await winAll(3)
  assert.equal(last.streak.current, 6)
  const fin = extra<StreakFreezeFinish>(last, 'streak-freeze')
  assert.equal(fin.bridgedDay, 2)
  assert.equal(fin.freezes, 0)

  const cal = ok(await calendar()) as StreakCalendarRsp
  assert.equal(cal.days.length, 3)
  assert.equal(cal.days[1]?.day, 2)
  assert.equal(cal.days[1]?.frozen, true)
  assert.equal(cal.days[1]?.score, null)
  assert.equal(cal.days[2]?.score, last.state.score)
  assert.equal(cal.freezes, 0)
  assert.equal(cal.totalUsed, 1)
  assert.equal(cal.pendingBridge, false)
})

test('streak-freeze: no freeze or a two-day gap resets the streak', async () => {
  await advance(3) // live day 4
  // Bob: one missed day but no freeze.
  mem.hSet(K.streak('t2_bob'), {current: '5', best: '5', lastDay: '2'})
  as('t2_bob', postOf(4))
  assert.equal((await state()).streak.current, 0)
  assert.equal((await winAll(4)).streak.current, 1)

  // Alice: has a freeze but missed two days.
  mem.hSet(K.streak('t2_alice'), {current: '5', best: '5', lastDay: '1'})
  mem.hSet('agora:f:streak-freeze:u:t2_alice', {freezes: '1'})
  as('t2_alice', postOf(4))
  const sx = extra<StreakFreezeState>(await state(), 'streak-freeze')
  assert.equal(sx.pendingBridge, false)
  const last = await winAll(4)
  assert.equal(last.streak.current, 1)
  assert.equal(last.streak.best, 5)
  assert.equal(mem.hGet('agora:f:streak-freeze:u:t2_alice', 'freezes'), '1')
})

test('streak-freeze: late finishes do not earn; calendar marks them late', async () => {
  await advance(1)
  mem.hSet(K.streak('t2_alice'), {current: '6', best: '6', lastDay: '1'})
  as('t2_alice', postOf(1))
  const last = await winAll(1)
  const fin = extra<StreakFreezeFinish>(last, 'streak-freeze')
  assert.equal(fin.earned, false)
  const cal = ok(await calendar()) as StreakCalendarRsp
  assert.equal(cal.days[0]?.day, 1)
  assert.equal(cal.days[0]?.late, true)
  assert.equal(cal.days[1]?.score, null)
})

test('streak-freeze: calendar requires login and is rate limited', async () => {
  as(undefined)
  err(await calendar(), 401, 'login_required')
  as('t2_alice')
  for (let i = 0; i < 20; i++) ok(await calendar())
  err(await calendar(), 429, 'rate_limited')
})

// ================================================================== hints

test('hints: reveal first letter and length of the top hidden tiles, max 2', async () => {
  as(undefined)
  err(await useHint(), 401, 'login_required')
  as('t2_alice')
  const labels = await labelsOf(1)
  // Find #1 first: hints go to #2 then #3.
  await guess(labels[0] ?? '')
  const h1 = ok(await useHint())
  assert.equal(h1.hint.rank, 2)
  assert.equal(h1.hint.first, (labels[1] ?? '')[0]?.toUpperCase())
  assert.equal(
    h1.hint.letters,
    (labels[1] ?? '').replace(/[^\p{L}\p{N}]/gu, '').length,
  )
  assert.equal(h1.hint.found, false)
  assert.equal(h1.extras.used, 1)
  assert.equal(h1.extras.penalty, 5)
  assert.equal(h1.extras.canHint, true)

  const h2 = ok(await useHint())
  assert.equal(h2.hint.rank, 3)
  assert.equal(h2.extras.used, 2)
  assert.equal(h2.extras.canHint, false)
  err(await useHint(), 409, 'game_over')

  // Multi-word labels report per-word counts.
  const multi = labels.findIndex(l => /\s/.test(l))
  if (multi > 2) {
    as('t2_bob')
    for (const l of labels.slice(0, multi)) await guess(l)
    const hm = ok(await useHint())
    assert.equal(hm.hint.rank, multi + 1)
    assert.ok(hm.hint.words.length >= 2)
    assert.equal(
      hm.hint.words.reduce((a, b) => a + b, 0),
      hm.hint.letters,
    )
    as('t2_alice')
  }

  const ex = extra<HintsExtras>(await state(), 'hints')
  assert.equal(ex.used, 2)
  assert.deepEqual(
    ex.hints.map(h => h.rank),
    [2, 3],
  )
  // Finding a hinted tile marks it found.
  const g = await guess(labels[1] ?? '')
  const gx = extra<HintsExtras>(g, 'hints')
  assert.equal(gx.hints[0]?.found, true)
  assert.equal(gx.hints[1]?.found, false)
})

test('hints: each hint costs 5 points on the final score (leaderboard + stats)', async () => {
  ok(await useHint())
  ok(await useHint())
  const last = await winAll()
  const raw = last.state.score
  assert.equal(last.finalScore, raw - 10)
  const lb = ok(await get<LeaderboardRsp>(Endpoint.Leaderboard))
  assert.equal(lb.me?.score, raw - 10)
  const s = await statsMe()
  assert.ok(s.signedIn)
  assert.equal(s.bestScore, raw - 10)
  const ex = extra<HintsExtras>(await state(), 'hints')
  assert.equal(ex.canHint, false)
  assert.ok(ex.hints.every(h => h.found))
  err(await useHint(), 409, 'game_over')
})

test('hints: give up requires confirmation and finishes through the finish path', async () => {
  const labels = await labelsOf(1)
  await guess(labels[0] ?? '')
  await guess(MISSES[0] ?? '')
  ok(await useHint())
  err(await giveUp(false), 400, 'empty')
  err(await giveUp('yes'), 400, 'empty')

  const g = ok(await giveUp())
  assert.equal(g.state.status, 'lost')
  assert.equal(g.state.strikes, g.state.strikesMax)
  assert.equal(g.state.strikesMax, 3)
  assert.deepEqual(g.state.misses, [MISSES[0], '—', '—'])
  assert.deepEqual(g.state.history, ['hit', 'miss'])
  assert.ok(g.state.tiles.every(t => t.label !== null))
  const raw = g.state.score
  assert.equal(raw, shareSum(g.state))
  assert.equal(g.finalScore, Math.max(0, raw - 5))
  assert.equal(g.streak.current, 1)
  assert.ok(g.extras.stats)
  assert.ok(g.extras.achievements)

  const st = await state()
  assert.equal(st.guess?.status, 'lost')
  assert.equal(extra<HintsExtras>(st, 'hints').gaveUp, true)
  const lb = ok(await get<LeaderboardRsp>(Endpoint.Leaderboard))
  assert.equal(lb.me?.score, g.finalScore)
  const s = await statsMe()
  assert.ok(s.signedIn)
  assert.equal(s.played, 1)
  assert.equal(s.won, 0)

  err(await giveUp(), 409, 'game_over')
  err(await post(Endpoint.Guess, {guess: labels[1]}), 409, 'game_over')
  err(await useHint(), 409, 'game_over')
})

test('hints: give up before any guess; logged out; rate limit', async () => {
  as(undefined)
  err(await giveUp(), 401, 'login_required')
  as('t2_alice')
  const g = ok(await giveUp())
  assert.equal(g.state.status, 'lost')
  assert.deepEqual(g.state.misses, ['—', '—', '—'])
  assert.equal(g.finalScore, 0)
  assert.equal(g.streak.current, 1)

  as('t2_bob')
  const minute = Math.floor(Date.now() / 60_000)
  mem.set(`agora:f:hints:rl:t2_bob:${minute}`, '12')
  mem.set(`agora:f:hints:rl:t2_bob:${minute + 1}`, '12')
  err(await useHint(), 429, 'rate_limited')
})

// ================================================================== hard mode

test('hard mode: toggle validation and state before the first guess', async () => {
  as(undefined)
  err(await toggleHard(true), 401, 'login_required')
  const lo = extra<HardModeExtras>(await state(), 'hard-mode')
  assert.equal(lo.signedIn, false)
  assert.equal(lo.hard, false)
  as('t2_alice')
  err(await toggleHard('yes'), 400, 'empty')

  const st = extra<HardModeExtras>(await state(), 'hard-mode')
  assert.equal(st.hard, false)
  assert.equal(st.canToggle, true)
  assert.equal(st.normalStrikes, 3)
  assert.equal(st.strikes, 2)

  const on = ok(await toggleHard(true))
  assert.equal(on.hard, true)
  assert.equal(on.locked, false)
  assert.equal(on.canToggle, true)
  assert.equal(on.bonusPct, 25)
  assert.equal(extra<HardModeExtras>(await state(), 'hard-mode').hard, true)
  const off = ok(await toggleHard(false))
  assert.equal(off.hard, false)

  // Normal game after toggling off: 3 strikes, no bonus.
  const last = await winAll()
  assert.equal(last.state.strikesMax, 3)
  assert.equal(last.finalScore, last.state.score)
  const hx = extra<HardModeExtras>(last, 'hard-mode')
  assert.equal(hx.hard, false)
  assert.equal(hx.bonus, null)
  assert.ok(hx.elapsedMs !== null && hx.elapsedMs >= 0)
})

test('hard mode: 2 strikes, locked after the first guess, loses on the second miss', async () => {
  ok(await toggleHard(true))
  const m1 = await guess(MISSES[0] ?? '')
  assert.equal(m1.state.strikesMax, 2)
  const hx = extra<HardModeExtras>(m1, 'hard-mode')
  assert.equal(hx.locked, true)
  assert.equal(hx.hard, true)
  assert.equal(hx.canToggle, false)
  assert.ok(hx.startedAt !== null)
  assert.equal(hx.endedAt, null)
  err(await toggleHard(false), 409, 'closed')

  const m2 = await guess(MISSES[1] ?? '')
  assert.equal(m2.state.status, 'lost')
  assert.equal(m2.state.strikes, 2)
  const fx = extra<HardModeExtras>(m2, 'hard-mode')
  assert.ok(fx.endedAt !== null)
  assert.ok(fx.elapsedMs !== null)
  assert.equal(fx.bonus, 0)
  assert.equal(m2.finalScore, 0)
})

test('hard mode: +25% bonus on a win, combined with hint penalties', async () => {
  ok(await toggleHard(true))
  const last = await winAll()
  const raw = last.state.score
  const bonus = Math.round((raw * 25) / 100)
  assert.equal(last.finalScore, raw + bonus)
  assert.equal(extra<HardModeExtras>(last, 'hard-mode').bonus, bonus)
  const lb = ok(await get<LeaderboardRsp>(Endpoint.Leaderboard))
  assert.equal(lb.me?.score, raw + bonus)
  const st = extra<HardModeExtras>(await state(), 'hard-mode')
  assert.equal(st.hard, true)
  assert.equal(st.locked, true)
  assert.equal(st.bonus, bonus)
  assert.ok(st.elapsedMs !== null)

  as('t2_bob')
  ok(await toggleHard(true))
  ok(await useHint())
  const b = await winAll()
  assert.equal(b.finalScore, b.state.score + bonus - 5)
})

test('hard mode: an invalid first guess does not lock the rules', async () => {
  ok(await toggleHard(true))
  const inv = await guess('   ')
  assert.equal(inv.result, 'invalid')
  const hx = extra<HardModeExtras>(inv, 'hard-mode')
  assert.equal(hx.locked, false)
  assert.equal(hx.startedAt, null)
  const off = ok(await toggleHard(false))
  assert.equal(off.hard, false)
  const m = await guess(MISSES[0] ?? '')
  assert.equal(m.state.strikesMax, 3)
})

test('hard mode: give up in hard mode burns the hard strike limit, no bonus', async () => {
  ok(await toggleHard(true))
  const g = ok(await giveUp())
  assert.equal(g.state.strikesMax, 2)
  assert.deepEqual(g.state.misses, ['—', '—'])
  assert.equal(g.finalScore, 0)
  const hx = g.extras['hard-mode'] as HardModeExtras | undefined
  assert.ok(hx)
  assert.equal(hx.bonus, null)
  assert.equal(hx.elapsedMs, null)
})

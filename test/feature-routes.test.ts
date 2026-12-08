// Integration tests for the feature framework as wired into the router (src/server/server.ts)
// and the single finish path (src/server/finish.ts). The real feature modules are loaded (via
// server.ts); this file registers its own 'zz-test' routes and hooks, each scoped to the test
// that registered it so it is inert elsewhere.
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
  settings,
} from '@devvit/web/server'
import {getBoard} from '../src/server/board.ts'
import {prompts} from '../src/server/config.ts'
import {finishGame} from '../src/server/finish.ts'
import {toGuessView} from '../src/server/guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onGuessConfig,
  onGuessExtras,
  onScoreAdjust,
  onStateExtras,
  onStreakBridge,
  registerRoute,
} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {getStreak, recordFinish} from '../src/server/scores.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type LeaderboardRsp,
  type StateRsp,
} from '../src/shared/api.ts'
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

const devvitCtx = () =>
  ({
    appName: 'agora',
    subredditName: 'testsub',
    subredditId: 't5_test',
    postId: ctx.postId,
    userId: ctx.userId,
    username: ctx.username,
  }) as unknown as Context

/** Replaces methods on a Devvit client singleton; returns a restore function. */
function stub<T extends object>(target: T, impl: Partial<T>): () => void {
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

/** Hooks registered by a test act only while that test's scope is current. */
let current: symbol | null = null
function scope(): () => boolean {
  const s = Symbol('test')
  current = s
  return () => current === s
}

/** Score bound: number, '-inf'/'+inf', or '(' exclusive prefix. */
function bound(v: number | string): {n: number; open: boolean} {
  if (typeof v === 'number') return {n: v, open: false}
  const open = v.startsWith('(')
  const t = open ? v.slice(1) : v
  const n =
    t === '-inf'
      ? -Infinity
      : t === '+inf' || t === 'inf'
        ? Infinity
        : Number(t)
  return {n, open}
}

/**
 * Redis methods the shared mock lacks but the real feature modules (run by the router) use, so
 * their hooks behave as in production instead of failing on every finish.
 */
function patchMissingRedis(): () => void {
  const all = (key: string) => mem.zRange(key, 0, -1)
  return stub(redis, {
    hKeys: async key => Object.keys(mem.hGetAll(key)),
    hMGet: async (key, fields) => fields.map(f => mem.hGet(key, f) ?? null),
    zIncrBy: async (key, member, value) => {
      const next = (mem.zScore(key, member) ?? 0) + value
      mem.zAdd(key, {member, score: next})
      return next
    },
    zRemRangeByScore: async (key, min, max) => {
      const gone = all(key).filter(m => m.score >= min && m.score <= max)
      return mem.zRem(
        key,
        gone.map(m => m.member),
      )
    },
    zRemRangeByRank: async (key, start, stop) =>
      mem.zRem(
        key,
        mem.zRange(key, start, stop).map(m => m.member),
      ),
    zRange: async (key, start, stop, opts) => {
      let out: {member: string; score: number}[]
      if (opts?.by === 'score') {
        const a = bound(start)
        const b = bound(stop)
        const [lo, hi] = a.n <= b.n ? [a, b] : [b, a]
        out = all(key).filter(
          m =>
            (lo.open ? m.score > lo.n : m.score >= lo.n) &&
            (hi.open ? m.score < hi.n : m.score <= hi.n),
        )
        if (opts.reverse) out.reverse()
      } else {
        out = mem.zRange(key, start, stop, opts)
      }
      if (opts?.limit) {
        out = out.slice(opts.limit.offset, opts.limit.offset + opts.limit.count)
      }
      return out
    },
  })
}

before(async () => {
  restore.push(
    patchRedis(mem),
    patchMissingRedis(),
    patchReddit(fake),
    stub(settings, {
      get: (async () => undefined) as typeof settings.get,
      getAll: (async () => ({})) as typeof settings.getAll,
    }),
    stub(realtime, {send: async () => {}}),
    stub(reddit, {
      getModerators: (() => ({
        all: async () => [],
      })) as unknown as typeof reddit.getModerators,
      submitComment: (async () => ({
        id: 't1_test',
        url: '',
        distinguish: async () => {},
      })) as unknown as typeof reddit.submitComment,
    }),
  )
  server = createServer(async (req, rsp) => {
    await runWithContext(devvitCtx(), () => onReq(req, rsp))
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
  current = null
  mem.reset()
  fake.reset()
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  assert.equal(fake.posts.length, 1)
  as('t2_alice')
})

async function get<T>(path: string): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`)
  assert.equal(rsp.headers.get('Content-Type'), 'application/json')
  return {status: rsp.status, body: (await rsp.json()) as T}
}

async function post<T>(
  path: string,
  body: unknown,
): Promise<{status: number; body: T}> {
  return postRaw<T>(path, JSON.stringify(body))
}

async function postRaw<T>(
  path: string,
  raw: string,
): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: raw,
  })
  assert.equal(rsp.headers.get('Content-Type'), 'application/json')
  return {status: rsp.status, body: (await rsp.json()) as T}
}

function ok<T extends object>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.ok(!('code' in r.body && 'status' in r.body), JSON.stringify(r.body))
  return r.body as T
}

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Plays the day-1 prologue board to a win; returns the final GuessRsp. */
async function winGame(): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const label of prologueLabels) last = ok(await guess(label))
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  return last
}

// ------------------------------------------------------------------ test routes

const seenReqs: FeatureReq[] = []
registerRoute('api/f/zz-test/echo', 'GET', async req => {
  seenReqs.push(req)
  return {
    method: req.method,
    path: req.path,
    q: req.query.get('q'),
    userId: req.userId,
    username: req.username,
    postId: req.postId,
    subreddit: req.subreddit,
    postDay: req.postDay,
    currentDay: req.currentDay,
  }
})
registerRoute('api/f/zz-test/body', 'POST', async req => ({
  method: req.method,
  body: req.body as never,
}))
registerRoute('api/f/zz-test/nothing', 'GET', async () => undefined)
registerRoute('api/f/zz-test/forbidden', 'GET', async () => {
  throw new FeatureError(403, 'blocked', 'Moderators only.')
})
registerRoute('api/f/zz-test/limited', 'POST', async () => {
  throw new FeatureError(429, 'rate_limited', 'Slow down.')
})
registerRoute('api/f/zz-test/login', 'POST', async req => {
  if (!req.userId) throw new FeatureError(401, 'login_required', 'Log in.')
  return {ok: true}
})
registerRoute('api/f/zz-test/crash', 'GET', async () => {
  throw Error('unexpected bug')
})
registerRoute('internal/f/zz-test/menu', 'POST', async () => ({
  showToast: 'hello mod',
}))

// ------------------------------------------------------------------ dispatch

test('GET feature route receives the request context', async () => {
  seenReqs.length = 0
  const r = await get<Record<string, unknown>>(
    'api/f/zz-test/echo?q=hi%20there',
  )
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, {
    method: 'GET',
    path: 'api/f/zz-test/echo',
    q: 'hi there',
    userId: 't2_alice',
    username: 'name_t2_alice',
    postId: 't3_post1',
    subreddit: 'testsub',
    postDay: 1,
    currentDay: 1,
  })
  assert.deepEqual(seenReqs[0]?.body, {}, 'GET has an empty body')
})

test('logged-out and unknown-post requests: null user, current day', async () => {
  as(undefined, 't3_unknown')
  const r = await get<Record<string, unknown>>('api/f/zz-test/echo')
  assert.equal(r.status, 200)
  assert.equal(r.body.userId, null)
  assert.equal(r.body.username, null)
  assert.equal(r.body.postId, 't3_unknown')
  assert.equal(r.body.postDay, 1)
  assert.equal(r.body.q, null)
})

test('POST feature route: JSON object body; malformed/array/empty -> {}', async () => {
  const a = await post<{body: unknown}>('api/f/zz-test/body', {x: 1, s: 'a'})
  assert.equal(a.status, 200)
  assert.deepEqual(a.body, {method: 'POST', body: {x: 1, s: 'a'}})
  for (const raw of ['{not json', '[1,2]', '', '"str"', 'null', '42']) {
    const r = await postRaw<{body: unknown}>('api/f/zz-test/body', raw)
    assert.equal(r.status, 200, raw)
    assert.deepEqual(r.body, {method: 'POST', body: {}}, raw)
  }
})

test('POST feature route over the size limit -> 413', async () => {
  const r = await post<ErrorRsp>('api/f/zz-test/body', {
    big: 'x'.repeat(20 * 1024),
  })
  assert.equal(r.status, 413)
  assert.equal(r.body.code, 'too_long')
})

test('handler returning undefined answers 200 {}', async () => {
  const r = await get<unknown>('api/f/zz-test/nothing')
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, {})
})

test('unknown feature routes and wrong methods -> 404 not_found', async () => {
  const notFound = {error: 'not found', status: 404, code: 'not_found'}
  for (const path of [
    'api/f/zz-test/missing',
    'api/f/nope/x',
    'api/f/zz-test',
    'internal/f/zz-test/other',
  ]) {
    const g = await get<ErrorRsp>(path)
    assert.equal(g.status, 404, path)
    assert.deepEqual(g.body, notFound, path)
  }
  // Registered GET route called with POST, and vice versa.
  const p = await post<ErrorRsp>('api/f/zz-test/echo', {})
  assert.equal(p.status, 404)
  assert.deepEqual(p.body, notFound)
  const q = await get<ErrorRsp>('api/f/zz-test/body')
  assert.equal(q.status, 404)
  assert.deepEqual(q.body, notFound)
  // Query strings do not change route matching.
  const r = await get<ErrorRsp>('api/f/zz-test/missing?x=1')
  assert.equal(r.status, 404)
})

test('FeatureError maps to an ErrorRsp with its status and code', async () => {
  const a = await get<ErrorRsp>('api/f/zz-test/forbidden')
  assert.equal(a.status, 403)
  assert.deepEqual(a.body, {
    error: 'Moderators only.',
    status: 403,
    code: 'blocked',
  })
  const b = await post<ErrorRsp>('api/f/zz-test/limited', {})
  assert.equal(b.status, 429)
  assert.deepEqual(b.body, {
    error: 'Slow down.',
    status: 429,
    code: 'rate_limited',
  })
  as(undefined)
  const c = await post<ErrorRsp>('api/f/zz-test/login', {})
  assert.equal(c.status, 401)
  assert.equal(c.body.code, 'login_required')
  as('t2_alice')
  assert.deepEqual(ok(await post('api/f/zz-test/login', {})), {ok: true})
})

test('any other thrown error -> 500 server, without leaking the message', async () => {
  const realError = console.error
  const logged: string[] = []
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(' '))
  try {
    const r = await get<ErrorRsp>('api/f/zz-test/crash')
    assert.equal(r.status, 500)
    assert.equal(r.body.code, 'server')
    assert.equal(r.body.status, 500)
    assert.doesNotMatch(r.body.error, /unexpected bug/)
  } finally {
    console.error = realError
  }
  assert.ok(logged.some(l => l.includes('unexpected bug')))
})

test('internal feature routes return their UiResponse body', async () => {
  const r = await post<unknown>('internal/f/zz-test/menu', {targetId: 't3_x'})
  assert.equal(r.status, 200)
  assert.deepEqual(r.body, {showToast: 'hello mod'})
})

test('core endpoints still win over feature routes and keep working', async () => {
  const s = await get<StateRsp>(Endpoint.State)
  assert.equal(s.status, 200)
  assert.equal(s.body.day, 1)
})

// ------------------------------------------------------------------ extras

test('StateRsp.extras merges state hooks; failures and undefined are dropped', async () => {
  const on = scope()
  let calls = 0
  onStateExtras('zz-state', async c => {
    if (!on()) return undefined
    calls++
    return {
      postDay: c.postDay,
      userId: c.userId,
      hasBoard: c.board !== null,
      guessStatus: c.guess?.status ?? null,
      mod1: await c.isMod(),
      mod2: await c.isMod(),
      sameMeta: c.meta === c.currentMeta,
    }
  })
  onStateExtras('zz-state-throws', async () => {
    if (on()) throw Error('state hook bug')
    return undefined
  })
  onStateExtras('zz-state-undef', async () => undefined)
  // Cached moderator flag (perm.ts); getModerators is stubbed to return nobody.
  mem.set('agora:mod:name_t2_alice', '1')

  const realError = console.error
  console.error = () => {}
  let s: {status: number; body: StateRsp}
  try {
    s = await get<StateRsp>(Endpoint.State)
  } finally {
    console.error = realError
  }
  assert.equal(s.status, 200)
  assert.deepEqual(s.body.extras?.['zz-state'], {
    postDay: 1,
    userId: 't2_alice',
    hasBoard: true,
    guessStatus: 'playing',
    mod1: true,
    mod2: true,
    sameMeta: true,
  })
  assert.equal(calls, 1)
  assert.ok(!('zz-state-throws' in (s.body.extras ?? {})))
  assert.ok(!('zz-state-undef' in (s.body.extras ?? {})))
  // The core response is intact.
  assert.equal(s.body.day, 1)
  assert.equal(s.body.guess?.status, 'playing')
})

test('GuessRsp.extras merges guess and finish hooks; finalScore is the adjusted score', async () => {
  const on = scope()
  const guessCalls: {raw: string; finishedNow: boolean}[] = []
  let finishCalls = 0
  onGuessExtras('zz-guess', async c => {
    if (!on()) return undefined
    guessCalls.push({raw: c.raw, finishedNow: c.finishedNow})
    return {tileIndex: c.tileIndex}
  })
  onFinish('zz-finish', async c => {
    if (!on()) return undefined
    finishCalls++
    return {score: c.score, viewScore: c.view.score, streak: c.streak.current}
  })
  onScoreAdjust('zz-adjust', async () => (on() ? -7 : 0))

  const first = ok(await guess(prologueLabels[0] ?? ''))
  assert.deepEqual(first.extras?.['zz-guess'], {tileIndex: 0})
  assert.equal(first.extras?.['zz-finish'], undefined)
  assert.equal(first.finalScore, undefined, 'no finalScore before the end')

  let last = first
  for (const label of prologueLabels.slice(1)) last = ok(await guess(label))
  assert.equal(last.state.status, 'won')
  const raw = last.state.score
  assert.ok(raw > 7)
  assert.equal(last.finalScore, raw - 7)
  assert.deepEqual(last.extras?.['zz-finish'], {
    score: raw - 7,
    viewScore: raw,
    streak: 1,
  })
  assert.deepEqual(last.extras?.['zz-guess'], {tileIndex: 7})
  assert.equal(finishCalls, 1)
  assert.equal(guessCalls.length, 8)
  assert.deepEqual(
    guessCalls.map(c => c.finishedNow),
    [...Array<boolean>(7).fill(false), true],
  )

  // The leaderboard stores the adjusted score.
  const lb = await get<LeaderboardRsp>(Endpoint.Leaderboard)
  assert.deepEqual(lb.body.me, {rank: 1, score: raw - 7})

  // A guess after the game ended is rejected and runs no hooks.
  const again = await guess('anything')
  assert.equal(again.status, 409)
  assert.equal(finishCalls, 1)
  assert.equal(guessCalls.length, 8)
})

test('score adjustments clamp the final score at 0', async () => {
  const on = scope()
  onScoreAdjust('zz-adjust-huge', async () => (on() ? -100_000 : 0))
  const last = await winGame()
  assert.equal(last.finalScore, 0)
  assert.equal(mem.zScore(K.leaderboard(1), 't2_alice'), 0)
})

test('guess hooks that throw do not break the guess', async () => {
  const on = scope()
  onGuessExtras('zz-guess-throws', async () => {
    if (on()) throw Error('guess hook bug')
    return undefined
  })
  onFinish('zz-finish-throws', async () => {
    if (on()) throw Error('finish hook bug')
    return undefined
  })
  const realError = console.error
  console.error = () => {}
  let last: GuessRsp
  try {
    last = await winGame()
  } finally {
    console.error = realError
  }
  assert.ok(!('zz-guess-throws' in (last.extras ?? {})))
  assert.ok(!('zz-finish-throws' in (last.extras ?? {})))
  assert.ok(typeof last.finalScore === 'number')
  assert.equal(mem.zScore(K.leaderboard(1), 't2_alice'), last.finalScore)
})

// ------------------------------------------------------------------ configs

test('guessConfig: the limit is fixed at the first guess, clamped to 1..10', async () => {
  const on = scope()
  let strikes = 99
  onGuessConfig('zz-config', async () => (on() ? {strikesMax: strikes} : {}))
  const first = ok(await guess(prologueLabels[0] ?? ''))
  assert.equal(first.state.strikesMax, 10)
  // Changing the config mid-game does not change a started game.
  strikes = 1
  const second = ok(await guess(prologueLabels[1] ?? ''))
  assert.equal(second.state.strikesMax, 10)
  const s = await get<StateRsp>(Endpoint.State)
  assert.equal(s.body.guess?.strikesMax, 10)

  // Another player starting now gets the new (lowest legal) limit: one miss ends it.
  as('t2_bob')
  const miss = ok(await guess('definitely not on the board zzz'))
  assert.equal(miss.state.strikesMax, 1)
  assert.equal(miss.result, 'miss')
  assert.equal(miss.state.status, 'lost')
  assert.equal(typeof miss.finalScore, 'number')
})

// ------------------------------------------------------------------ streak bridge

test('streakBridge: preview (commit=false) keeps a one-day gap alive; finish commits', async () => {
  const on = scope()
  let bridge = true
  const calls: {day: number; commit: boolean; lastDay: number}[] = []
  onStreakBridge('zz-bridge', async c => {
    if (!on()) return false
    calls.push({day: c.day, commit: c.commit, lastDay: c.prev.lastDay})
    return bridge
  })
  const user = 't2_carol'
  mem.hSet(K.streak(user), {current: '4', best: '6', lastDay: '1'})

  await runWithContext(devvitCtx(), async () => {
    // Day 3, last played day 1: bridged preview.
    assert.deepEqual(await getStreak(user, 3), {
      current: 4,
      best: 6,
      playedToday: false,
    })
    // Day 4: a two-day gap is never offered to bridges.
    assert.deepEqual(await getStreak(user, 4), {
      current: 0,
      best: 6,
      playedToday: false,
    })
    assert.deepEqual(calls, [{day: 3, commit: false, lastDay: 1}])
    assert.equal(
      mem.hGet(K.streak(user), 'current'),
      '4',
      'preview writes nothing',
    )

    // Finishing day 3 commits the bridge and extends the streak.
    const rec = await recordFinish(3, user, 'carol', 50, 3)
    assert.equal(rec.fresh, true)
    assert.deepEqual(rec.streak, {current: 5, best: 6, playedToday: true})
    assert.deepEqual(calls.at(-1), {day: 3, commit: true, lastDay: 1})
    assert.equal(mem.hGet(K.streak(user), 'lastDay'), '3')

    // Without a bridge the gap resets the streak.
    bridge = false
    const dave = 't2_dave'
    mem.hSet(K.streak(dave), {current: '4', best: '4', lastDay: '1'})
    assert.equal((await getStreak(dave, 3)).current, 0)
    const rec2 = await recordFinish(3, dave, 'dave', 50, 3)
    assert.deepEqual(rec2.streak, {current: 1, best: 4, playedToday: true})
  })
})

// ------------------------------------------------------------------ finishGame

test('finishGame records once: duplicates return the stored result and skip finish hooks', async () => {
  const on = scope()
  let finishCalls = 0
  let adjustCalls = 0
  onScoreAdjust('zz-once-adjust', async () => {
    if (!on()) return 0
    adjustCalls++
    return adjustCalls === 1 ? -3 : -50
  })
  onFinish('zz-once', async c => {
    if (!on()) return undefined
    finishCalls++
    return {score: c.score}
  })

  const won = await winGame()
  const stored = won.finalScore
  assert.equal(typeof stored, 'number')
  assert.equal(stored, won.state.score - 3)
  assert.equal(finishCalls, 1)

  const board = await getBoard(0)
  assert.ok(board)
  await runWithContext(devvitCtx(), async () => {
    const again = await finishGame(board, won.state, 1, 't2_alice', 1)
    assert.deepEqual(again.extras, {})
    assert.equal(again.score, stored, 'reports the first stored score')
    assert.equal(again.streak.current, 1)
  })
  assert.equal(finishCalls, 1)
  assert.equal(mem.zScore(K.leaderboard(1), 't2_alice'), stored)
  const streak = mem.hGetAll(K.streak('t2_alice'))
  assert.equal(streak.current, '1')
})

test('finishGame: concurrent finishes for one player run finish hooks once', async () => {
  const on = scope()
  let finishCalls = 0
  onFinish('zz-race', async () => {
    if (!on()) return undefined
    finishCalls++
    return 'ran'
  })
  const board = await getBoard(0)
  assert.ok(board)
  const view = {...toGuessView(board, null), status: 'won' as const, score: 42}
  as('t2_erin')
  const results = await runWithContext(devvitCtx(), () =>
    Promise.all([
      finishGame(board, view, 1, 't2_erin', 1),
      finishGame(board, view, 1, 't2_erin', 1),
      finishGame(board, view, 1, 't2_erin', 1),
    ]),
  )
  assert.equal(finishCalls, 1)
  const fresh = results.filter(r => r.extras['zz-race'] === 'ran')
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0]?.streak.current, 1)
  for (const r of results) {
    assert.equal(r.score, 42)
    if (r !== fresh[0]) assert.deepEqual(r.extras, {})
  }
  assert.equal(mem.zScore(K.leaderboard(1), 't2_erin'), 42)
  assert.equal(mem.hGet(K.lbNames(1), 't2_erin'), 'name_t2_erin')
})

test('finishGame: a racing duplicate reports the stored streak', async () => {
  const board = await getBoard(0)
  assert.ok(board)
  const view = {...toGuessView(board, null), status: 'won' as const, score: 9}
  as('t2_frank')
  const results = await runWithContext(devvitCtx(), () =>
    Promise.all([
      finishGame(board, view, 1, 't2_frank', 1),
      finishGame(board, view, 1, 't2_frank', 1),
    ]),
  )
  for (const r of results) assert.equal(r.streak.current, 1)
})

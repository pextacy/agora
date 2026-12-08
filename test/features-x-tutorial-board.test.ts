// Feature tests: tutorial-board. The practice-board engine (shared, pure) is unit-tested with the
// real matcher from src/cluster, as the client uses it; the server routes and the state-extras
// hook are exercised end to end through the real router (src/server/server.ts) with the in-memory
// Redis/Reddit mocks. The feature module is imported for its side-effect registration (the
// registry index does not list it yet). Calls the shared mock lacks are patched locally.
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
import '../src/server/features/tutorial-board.ts'
import {answerKey} from '../src/cluster/cluster.ts'
import {isRepeatMiss, matchGuess} from '../src/cluster/match.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  clampFound,
  parseChoice,
  readChoice,
  shouldRecord,
  TBK,
  TUTORIAL_WRITES_PER_MINUTE,
} from '../src/server/features/tutorial-board.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  applyTutorialGuess,
  hasGuessed,
  isFirstTimer,
  isTutorialExtras,
  newTutorialGame,
  parseTutorialLocal,
  shouldOfferTutorial,
  TUTORIAL_GUESS_MAX,
  TUTORIAL_STRIKES,
  TUTORIAL_TILES,
  TutorialBoardEndpoint,
  type TutorialBoardExtras,
  type TutorialChoiceRsp,
  type TutorialGame,
  type TutorialJudge,
  type TutorialStatsRsp,
  tutorialCallout,
} from '../src/shared/features/tutorial-board.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'tutorial-board'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
let mods: string[] = []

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
  stub(reddit, 'getModerators', (opts: {username?: string}) => ({
    all: async () =>
      mods
        .filter(m => !opts.username || m === opts.username)
        .map(username => ({username})),
  }))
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
  mods = []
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
const complete = (body: unknown = {}) =>
  post<TutorialChoiceRsp | ErrorRsp>(TutorialBoardEndpoint.Complete, body)
const dismiss = (body: unknown = {}) =>
  post<TutorialChoiceRsp | ErrorRsp>(TutorialBoardEndpoint.Dismiss, body)
const stats = () =>
  get<TutorialStatsRsp | ErrorRsp>(TutorialBoardEndpoint.Stats)
const xOf = (s: StateRsp) => s.extras?.[ID] as TutorialBoardExtras | undefined

// ------------------------------------------------------------------ engine (pure)

/** The client's judge: the real game's matcher over the practice tiles. */
const tiles = TUTORIAL_TILES.map(t => ({
  key: answerKey(t.label),
  aliases: t.aliases.map(a => answerKey(a)).filter(Boolean),
}))
const judge: TutorialJudge = {
  key: raw => answerKey(raw),
  match: raw => matchGuess(raw, tiles),
  repeatMiss: (raw, missKeys) => isRepeatMiss(raw, missKeys),
}

function play(...guesses: unknown[]): TutorialGame {
  let g = newTutorialGame()
  for (const x of guesses) g = applyTutorialGuess(g, x, judge).game
  return g
}

test('practice board: 4 ranked tiles with distinct keys and descending shares', () => {
  assert.equal(TUTORIAL_TILES.length, 4)
  TUTORIAL_TILES.forEach((t, i) => {
    assert.equal(t.rank, i + 1)
    if (i > 0) assert.ok(t.share < (TUTORIAL_TILES[i - 1]?.share ?? 0))
  })
  const keys = tiles.map(t => t.key)
  assert.equal(new Set(keys).size, keys.length)
  assert.ok(keys.every(k => k.length > 0))
  assert.ok(TUTORIAL_TILES.reduce((a, t) => a + t.share, 0) < 100)
})

test('every label, plural, alias and small typo hits its own tile', () => {
  const cases: [string, number][] = [
    ['Apple', 0],
    ['apples', 0],
    ['  APPLE ', 0],
    ['red apple', 0],
    ['banana', 1],
    ['Bananas', 1],
    ['bananna', 1],
    ['orange', 2],
    ['oranges', 2],
    ['tangerine', 2],
    ['strawberry', 3],
    ['Strawberries', 3],
    ['strawbery', 3],
  ]
  for (const [g, i] of cases) assert.equal(judge.match(g), i, g)
  for (const g of ['kiwi', 'durian', 'car', 'xylophone']) {
    assert.equal(judge.match(g), -1, g)
  }
})

test('hits flip tiles and add shares; winning clears the board', () => {
  let g = newTutorialGame()
  const r1 = applyTutorialGuess(g, 'apples', judge)
  assert.deepEqual(r1.event, {kind: 'hit', index: 0})
  assert.equal(r1.game.score, 38)
  assert.equal(r1.game.hits, 1)
  assert.deepEqual(g.found, [false, false, false, false], 'input not mutated')
  g = r1.game
  for (const x of ['banana', 'orange', 'strawberry']) {
    g = applyTutorialGuess(g, x, judge).game
  }
  assert.equal(g.status, 'won')
  assert.equal(g.score, 38 + 27 + 18 + 9)
  assert.equal(g.strikes, 0)
  const after = applyTutorialGuess(g, 'kiwi', judge)
  assert.equal(after.event, null, 'no guesses after the end')
  assert.equal(after.game, g)
})

test('misses cost strikes, repeats are free, three strikes lose', () => {
  let r = applyTutorialGuess(newTutorialGame(), 'kiwi', judge)
  assert.deepEqual(r.event, {kind: 'miss', text: 'kiwi'})
  assert.equal(r.game.strikes, 1)
  r = applyTutorialGuess(r.game, ' KIWI! ', judge)
  assert.equal(r.event?.kind, 'repeat', 'same key as a miss is a repeat')
  assert.equal(r.game.strikes, 1)
  r = applyTutorialGuess(r.game, 'pineapples', judge)
  r = applyTutorialGuess(r.game, 'pinapples', judge)
  assert.equal(r.event?.kind, 'repeat', 'a typo of an earlier miss is a repeat')
  assert.equal(r.game.strikes, 2)
  r = applyTutorialGuess(newTutorialGame(), 'kiwi', judge)
  assert.equal(r.game.strikes, 1)
  r = applyTutorialGuess(r.game, 'apple', judge)
  r = applyTutorialGuess(r.game, 'Apple!', judge)
  assert.deepEqual(r.event, {kind: 'repeat', index: 0})
  assert.equal(r.game.score, 38, 'repeat hit scores nothing')
  const g = play('kiwi', 'mango', 'durian')
  assert.equal(g.status, 'lost')
  assert.equal(g.strikes, TUTORIAL_STRIKES)
  assert.deepEqual(g.misses, ['kiwi', 'mango', 'durian'])
})

test('invalid guesses change nothing', () => {
  const g0 = newTutorialGame()
  for (const x of ['', '   ', null, 42, {guess: 'apple'}, '!!!']) {
    const r = applyTutorialGuess(g0, x, judge)
    assert.deepEqual(r.event, {kind: 'invalid', reason: 'empty'}, String(x))
    assert.equal(r.game, g0)
  }
  const long = applyTutorialGuess(g0, 'a'.repeat(TUTORIAL_GUESS_MAX + 1), judge)
  assert.deepEqual(long.event, {kind: 'invalid', reason: 'too_long'})
  assert.equal(long.game, g0)
})

test('a throwing judge counts as a miss instead of crashing', () => {
  const bad: TutorialJudge = {
    key: () => {
      throw Error('boom')
    },
    match: () => 0,
  }
  const orig = console.error
  console.error = () => {}
  try {
    const r = applyTutorialGuess(newTutorialGame(), 'apple', bad)
    assert.equal(r.event?.kind, 'miss')
  } finally {
    console.error = orig
  }
})

test('callouts guide the player step by step', () => {
  const g0 = newTutorialGame()
  const intro = tutorialCallout(g0, null, 0)
  assert.equal(intro.target, 'board')
  assert.equal(intro.next, true)
  assert.match(intro.body, /Name a fruit/)
  assert.equal(tutorialCallout(g0, null, 1).target, 'input')

  const hit = applyTutorialGuess(g0, 'apple', judge)
  const c1 = tutorialCallout(hit.game, hit.event, 2, g0.seen)
  assert.equal(c1.target, 'board')
  assert.match(c1.body, /38%/)
  const hit2 = applyTutorialGuess(hit.game, 'banana', judge)
  const c2 = tutorialCallout(hit2.game, hit2.event, 3, hit.game.seen)
  assert.equal(c2.title, '+27 points')
  assert.match(c2.body, /2 answers left/)

  const miss = applyTutorialGuess(g0, 'kiwi', judge)
  const m1 = tutorialCallout(miss.game, miss.event, 2, g0.seen)
  assert.equal(m1.target, 'strikes')
  assert.match(m1.body, /2 left/)
  const miss2 = applyTutorialGuess(miss.game, 'mango', judge)
  const m2 = tutorialCallout(miss2.game, miss2.event, 3, miss.game.seen)
  assert.equal(m2.title, '1 strike left')
  assert.match(m2.body, /Hint/, 'nudge when nothing found yet')

  const rep = applyTutorialGuess(miss.game, 'kiwi', judge)
  assert.equal(
    tutorialCallout(rep.game, rep.event, 3, miss.game.seen).target,
    'input',
  )
  const inv = tutorialCallout(g0, {kind: 'invalid', reason: 'too_long'}, 2)
  assert.match(inv.body, /30 characters/)

  const won = play('apple', 'banana', 'orange', 'strawberry')
  const w = tutorialCallout(won, {kind: 'hit', index: 3}, 5, won.seen)
  assert.equal(w.target, 'score')
  assert.match(w.body, /92 points/)
  const lost = play('apple', 'kiwi', 'mango', 'durian')
  const l = tutorialCallout(lost, {kind: 'miss', text: 'durian'}, 5, lost.seen)
  assert.equal(l.target, 'score')
  assert.match(l.body, /1 of 4/)
})

// ------------------------------------------------------------------ offer logic (pure)

function view(partial: Partial<GuessView> = {}): GuessView {
  return {
    boardDay: 0,
    prompt: 'Q',
    seeded: true,
    totalAnswers: 0,
    strikesMax: 3,
    strikes: 0,
    status: 'playing',
    score: 0,
    tiles: [{rank: 1, label: null, share: null, found: false}],
    misses: [],
    history: [],
    ...partial,
  }
}

test('hasGuessed / isFirstTimer', () => {
  assert.equal(hasGuessed(null), false)
  assert.equal(hasGuessed(undefined), false)
  assert.equal(hasGuessed(view()), false)
  assert.equal(hasGuessed(view({history: ['miss']})), true)
  assert.equal(hasGuessed(view({misses: ['x']})), true)
  assert.equal(hasGuessed(view({status: 'lost'})), true)
  assert.equal(
    hasGuessed(view({tiles: [{rank: 1, label: 'A', share: 5, found: true}]})),
    true,
  )
  assert.equal(isFirstTimer({best: 0}, view()), true)
  assert.equal(isFirstTimer({best: 0}, null), true)
  assert.equal(isFirstTimer(null, null), true)
  assert.equal(isFirstTimer({best: 1}, null), false)
  assert.equal(isFirstTimer({best: 0}, view({history: ['hit']})), false)
})

test('parseTutorialLocal / isTutorialExtras reject garbage', () => {
  for (const v of [null, undefined, 1, 'done', {}, {how: 'maybe'}, []]) {
    assert.equal(parseTutorialLocal(v), null, JSON.stringify(v))
  }
  assert.deepEqual(parseTutorialLocal({how: 'done', at: 5}), {
    v: 1,
    how: 'done',
    at: 5,
  })
  assert.deepEqual(parseTutorialLocal({how: 'dismissed', at: -3}), {
    v: 1,
    how: 'dismissed',
    at: 0,
  })
  assert.equal(isTutorialExtras({firstTime: true, choice: null}), true)
  assert.equal(isTutorialExtras({firstTime: false, choice: 'done'}), true)
  assert.equal(isTutorialExtras({firstTime: 'yes', choice: null}), false)
  assert.equal(isTutorialExtras({firstTime: true, choice: 'x'}), false)
  assert.equal(isTutorialExtras(null), false)
})

test('shouldOfferTutorial honours local flag, server choice and first-timer state', () => {
  const base = {streak: {best: 0}, guess: view(), local: null, extras: null}
  assert.equal(shouldOfferTutorial(base), true)
  assert.equal(
    shouldOfferTutorial({...base, local: {v: 1, how: 'dismissed', at: 1}}),
    false,
  )
  assert.equal(shouldOfferTutorial({...base, streak: {best: 2}}), false)
  assert.equal(
    shouldOfferTutorial({...base, guess: view({history: ['miss']})}),
    false,
  )
  assert.equal(
    shouldOfferTutorial({...base, extras: {firstTime: true, choice: 'done'}}),
    false,
  )
  assert.equal(
    shouldOfferTutorial({...base, extras: {firstTime: false, choice: null}}),
    false,
  )
  assert.equal(
    shouldOfferTutorial({...base, extras: {firstTime: true, choice: null}}),
    true,
  )
})

// ------------------------------------------------------------------ server helpers (pure)

test('clampFound / parseChoice / shouldRecord', () => {
  assert.equal(clampFound(3), 3)
  assert.equal(clampFound(2.9), 2)
  assert.equal(clampFound(99), TUTORIAL_TILES.length)
  assert.equal(clampFound(-5), 0)
  for (const v of ['3', null, undefined, Number.NaN, Infinity, {}]) {
    assert.equal(clampFound(v), 0, String(v))
  }
  const orig = console.error
  console.error = () => {}
  try {
    assert.equal(parseChoice(null), null)
    assert.equal(parseChoice(''), null)
    assert.equal(parseChoice('{oops'), null)
    assert.equal(parseChoice('null'), null)
    assert.equal(parseChoice('{"how":"meh"}'), null)
  } finally {
    console.error = orig
  }
  assert.deepEqual(parseChoice('{"how":"done","at":7,"found":40}'), {
    how: 'done',
    at: 7,
    found: 4,
  })
  assert.deepEqual(parseChoice('{"how":"dismissed","at":"x"}'), {
    how: 'dismissed',
    at: 0,
    found: 0,
  })
  const done = {how: 'done' as const, at: 1, found: 4}
  const dis = {how: 'dismissed' as const, at: 1, found: 0}
  assert.equal(shouldRecord(null, 'done'), true)
  assert.equal(shouldRecord(null, 'dismissed'), true)
  assert.equal(shouldRecord(dis, 'done'), true)
  assert.equal(shouldRecord(dis, 'dismissed'), false)
  assert.equal(shouldRecord(done, 'dismissed'), false)
  assert.equal(shouldRecord(done, 'done'), false)
})

// ------------------------------------------------------------------ routes + hooks (e2e)

test('state extras: first-timer with no choice, then reflects the stored choice', async () => {
  let x = xOf(await state())
  assert.deepEqual(x, {firstTime: true, choice: null})
  ok(await complete({found: 3}))
  x = xOf(await state())
  assert.deepEqual(x, {firstTime: true, choice: 'done'})
})

test('state extras: logged-out players are first-timers with no stored choice', async () => {
  as(undefined)
  const s = await state()
  assert.deepEqual(xOf(s), {firstTime: true, choice: null})
})

test('state extras: a real guess makes the player no longer a first-timer', async () => {
  const s0 = await state()
  assert.ok(s0.guess, 'install seeds a board')
  const label = prompts.prologue.seed[0]?.[0]
  assert.ok(label)
  ok(await guess(label))
  const x = xOf(await state())
  assert.deepEqual(x, {firstTime: false, choice: null})
})

test('state extras: players with a best streak are not first-timers', async () => {
  await redis.hSet(K.streak('t2_alice'), {
    current: '0',
    best: '3',
    lastDay: '0',
  })
  const s = await state()
  assert.equal(s.streak.best, 3)
  assert.equal(xOf(s)?.firstTime, false)
  assert.equal(xOf(s)?.choice, null, 'veterans skip the lookup')
})

test('complete: records once with TTL, clamps found, counts once', async () => {
  const r = ok(await complete({found: 99}))
  assert.deepEqual(r, {choice: 'done', changed: true})
  const raw = mem.get(TBK.user('t2_alice'))
  assert.ok(raw)
  const stored = parseChoice(raw)
  assert.equal(stored?.how, 'done')
  assert.equal(stored?.found, TUTORIAL_TILES.length)
  const exp = mem.expiresAt.get(TBK.user('t2_alice'))
  assert.ok(exp !== undefined)
  const ttl = (exp - Date.now()) / 1000
  assert.ok(
    ttl > userDataTtlSeconds - 60 && ttl <= userDataTtlSeconds,
    `${ttl}`,
  )

  const again = ok(await complete({found: 1}))
  assert.deepEqual(again, {choice: 'done', changed: false})
  assert.equal(parseChoice(mem.get(TBK.user('t2_alice')))?.found, 4)
  assert.equal(mem.hGet(TBK.stats(), 'completed'), '1')
})

test('complete: ignores bogus bodies', async () => {
  for (const body of [{found: 'all'}, {found: -3}, [], 'x', null]) {
    mem.reset()
    const r = ok(await complete(body))
    assert.equal(r.changed, true)
    assert.equal(parseChoice(mem.get(TBK.user('t2_alice')))?.found, 0)
  }
})

test('dismiss: recorded once; a later completion upgrades it; done is final', async () => {
  assert.deepEqual(ok(await dismiss()), {choice: 'dismissed', changed: true})
  assert.deepEqual(ok(await dismiss()), {choice: 'dismissed', changed: false})
  assert.equal((await readChoice('t2_alice'))?.how, 'dismissed')
  assert.deepEqual(xOf(await state())?.choice, 'dismissed')
  assert.deepEqual(ok(await complete({found: 2})), {
    choice: 'done',
    changed: true,
  })
  assert.deepEqual(ok(await dismiss()), {choice: 'done', changed: false})
  assert.equal((await readChoice('t2_alice'))?.how, 'done')
  assert.equal(mem.hGet(TBK.stats(), 'dismissed'), '1')
  assert.equal(mem.hGet(TBK.stats(), 'completed'), '1')
})

test('choices are per user', async () => {
  ok(await complete({found: 4}))
  as('t2_bob')
  assert.deepEqual(xOf(await state()), {firstTime: true, choice: null})
  ok(await dismiss())
  assert.equal((await readChoice('t2_bob'))?.how, 'dismissed')
  assert.equal((await readChoice('t2_alice'))?.how, 'done')
})

test('logged-out writes are rejected with login_required', async () => {
  as(undefined)
  err(await complete({found: 4}), 401, 'login_required')
  err(await dismiss(), 401, 'login_required')
  assert.equal(mem.hGetAll(TBK.stats()).completed, undefined)
})

test('writes are rate limited per user', async () => {
  for (let i = 0; i < TUTORIAL_WRITES_PER_MINUTE; i++) ok(await dismiss())
  err(await dismiss(), 429, 'rate_limited')
  err(await complete(), 429, 'rate_limited')
  as('t2_bob')
  ok(await complete())
})

test('wrong methods and unknown sub-paths are not served', async () => {
  const g = await get<ErrorRsp>(TutorialBoardEndpoint.Complete)
  assert.notEqual(g.status, 200)
  const p = await post<ErrorRsp>(TutorialBoardEndpoint.Stats, {})
  assert.notEqual(p.status, 200)
  const u = await get<ErrorRsp>('api/f/tutorial-board/nope')
  assert.equal(u.status, 404)
})

test('stats: moderators only', async () => {
  ok(await complete())
  as('t2_bob')
  ok(await dismiss())
  as(undefined)
  err(await stats(), 401, 'login_required')
  as('t2_carol')
  err(await stats(), 403, 'blocked')
  mods = ['name_t2_mod']
  as('t2_mod')
  assert.deepEqual(ok(await stats()), {completed: 1, dismissed: 1})
})

test('a redis read failure in the state hook never breaks /api/state', async () => {
  const realGet = redis.get.bind(redis)
  stub(redis, 'get', async (key: string) => {
    if (key.startsWith('agora:f:tutorial-board:')) throw Error('redis down')
    return realGet(key)
  })
  const orig = console.error
  console.error = () => {}
  try {
    const s = await state()
    assert.deepEqual(xOf(s), {firstTime: true, choice: null})
  } finally {
    console.error = orig
    restore.pop()?.()
  }
})

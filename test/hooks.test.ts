// Unit tests for the feature hook registry and runners (src/server/hooks.ts). Only this file's
// hooks are registered (no feature modules are imported). Registrations are global and
// append-only, so every hook is scoped to the test that registered it via `scope()`.
import assert from 'node:assert/strict'
import {after, before, beforeEach, test} from 'node:test'
import type {StoredBoard} from '../src/server/board.ts'
import {
  type AnswerGateCtx,
  type BoardConfig,
  FeatureError,
  type FinishCtx,
  findRoute,
  type GuessCtx,
  hookTimeoutMs,
  onAnswerAccepted,
  onAnswerGate,
  onBoardBuilt,
  onBoardConfig,
  onDailyPost,
  onFinish,
  onGuessConfig,
  onGuessExtras,
  onRollover,
  onScoreAdjust,
  onStateExtras,
  onStreakBridge,
  type RolloverCtx,
  registerRoute,
  rolloverHookIds,
  runAnswerAccepted,
  runAnswerGate,
  runBoardBuilt,
  runBoardConfig,
  runDailyPost,
  runFinish,
  runGuessConfig,
  runGuessExtras,
  runRollover,
  runScoreAdjust,
  runStateExtras,
  runStreakBridge,
  type StateCtx,
} from '../src/server/hooks.ts'
import type {StoredStreak} from '../src/server/scores.ts'
import type {GuessView} from '../src/shared/api.ts'

// ------------------------------------------------------------------ fixtures

const board: StoredBoard = {
  day: 1,
  prompt: 'Something in your pocket',
  seeded: true,
  total: 10,
  tiles: [
    {key: 'phone', label: 'Phone', count: 6, share: 60, aliases: ['phone']},
    {key: 'keys', label: 'Keys', count: 4, share: 40, aliases: ['keys']},
  ],
  removed: [],
}

function view(score: number): GuessView {
  return {
    boardDay: 1,
    prompt: board.prompt,
    seeded: true,
    totalAnswers: 10,
    strikesMax: 3,
    strikes: 0,
    status: 'won',
    score,
    tiles: [],
    misses: [],
    history: ['hit', 'hit'],
  }
}

const streak = {current: 1, best: 1, playedToday: true}

const stateCtx: StateCtx = {
  postDay: 2,
  currentDay: 2,
  userId: 't2_u',
  username: 'u',
  subreddit: 'testsub',
  board,
  guess: view(0),
  streak,
  meta: null,
  currentMeta: null,
  isMod: async () => false,
}

const guessCtx: GuessCtx = {
  postDay: 2,
  currentDay: 2,
  userId: 't2_u',
  username: 'u',
  raw: 'phone',
  result: 'hit',
  tileIndex: 0,
  board,
  view: view(60),
  finishedNow: false,
}

function finishBase(score: number): Omit<FinishCtx, 'score' | 'streak'> {
  return {
    postDay: 2,
    currentDay: 2,
    userId: 't2_u',
    username: 'u',
    board,
    view: view(score),
  }
}

const gateCtx: AnswerGateCtx = {
  postDay: 2,
  userId: 't2_u',
  username: 'u',
  clean: 'phone',
}

const rolloverCtx: RolloverCtx = {
  fromDay: 1,
  toDay: 2,
  board,
  ranked: [],
  answers: {},
  newPostId: null,
  now: 0,
}

const baseBoardConfig: BoardConfig = {
  boardSize: 8,
  minAnswersForRealBoard: 25,
  minClusterCount: 2,
}

const prevStreak: StoredStreak = {current: 3, best: 5, lastDay: 1}

// ------------------------------------------------------------------ scoping

/** Hooks registered by a test act only while that test's scope is current. */
let current: symbol | null = null
function scope(): () => boolean {
  const s = Symbol('test')
  current = s
  return () => current === s
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Silences (and captures) console.error from the expected hook failures. */
let errors: string[] = []
const realError = console.error
before(() => {
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '))
  }
})
after(() => {
  console.error = realError
})
beforeEach(() => {
  errors = []
  current = null
})

type Timeouts = {-readonly [K in keyof typeof hookTimeoutMs]: number}
const timeouts = hookTimeoutMs as Timeouts
/** Shrinks hook deadlines for one test. */
async function withShortTimeouts(fn: () => Promise<void>): Promise<void> {
  const saved = {...timeouts}
  for (const k of Object.keys(timeouts) as (keyof Timeouts)[]) timeouts[k] = 40
  try {
    await fn()
  } finally {
    Object.assign(timeouts, saved)
  }
}

// ------------------------------------------------------------------ routes

test('registerRoute accepts api/f/<id>/ and internal/f/<id>/ paths', () => {
  const h = async () => ({ok: true})
  registerRoute('api/f/hooks-test/a', 'GET', h)
  registerRoute('internal/f/hooks-test/menu', 'POST', h)
  registerRoute('api/f/hooks-test-2/deep/path', 'POST', h)
  assert.deepEqual(findRoute('api/f/hooks-test/a'), {method: 'GET', handler: h})
  assert.equal(findRoute('internal/f/hooks-test/menu')?.method, 'POST')
  assert.equal(findRoute('api/f/hooks-test-2/deep/path')?.method, 'POST')
  assert.equal(findRoute('api/f/hooks-test/missing'), undefined)
  assert.equal(findRoute('/api/f/hooks-test/a'), undefined)
})

test('registerRoute rejects malformed paths', () => {
  const h = async () => ({})
  for (const bad of [
    '/api/f/x/y', // leading slash
    'api/f/x', // no trailing segment separator
    'api/f//y', // empty feature id
    'api/f/X/y', // upper case id
    'api/f/x_y/z', // underscore in id
    'api/x/y', // missing f/
    'apix/f/x/y',
    'public/f/x/y',
    'api/state',
    '',
  ]) {
    assert.throws(
      () => registerRoute(bad, 'GET', h),
      /feature route must start with/,
      bad,
    )
    assert.equal(findRoute(bad), undefined, bad)
  }
})

test('registerRoute rejects duplicates, keeping the first handler', () => {
  const first = async () => 1
  registerRoute('api/f/hooks-test/dup', 'GET', first)
  assert.throws(
    () => registerRoute('api/f/hooks-test/dup', 'POST', async () => 2),
    /duplicate feature route api\/f\/hooks-test\/dup/,
  )
  assert.deepEqual(findRoute('api/f/hooks-test/dup'), {
    method: 'GET',
    handler: first,
  })
})

test('FeatureError carries status and code', () => {
  const e = new FeatureError(429, 'rate_limited', 'Slow down.')
  assert.ok(e instanceof Error)
  assert.ok(e instanceof FeatureError)
  assert.equal(e.status, 429)
  assert.equal(e.code, 'rate_limited')
  assert.equal(e.message, 'Slow down.')
})

// ------------------------------------------------------------------ extras

test('runStateExtras: values keyed by id; undefined omitted; null/false kept', async () => {
  const on = scope()
  const seen: StateCtx[] = []
  onStateExtras('st-value', async c => {
    if (!on()) return undefined
    seen.push(c)
    return {n: 1, list: ['a']}
  })
  onStateExtras('st-undef', async () => undefined)
  onStateExtras('st-null', async () => (on() ? null : undefined))
  onStateExtras('st-false', async () => (on() ? false : undefined))
  onStateExtras('st-zero', async () => (on() ? 0 : undefined))
  const out = await runStateExtras(stateCtx)
  assert.deepEqual(out, {
    'st-value': {n: 1, list: ['a']},
    'st-null': null,
    'st-false': false,
    'st-zero': 0,
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0], stateCtx)
  assert.equal(errors.length, 0)
})

test('runStateExtras isolates throwing, rejecting and non-Error failures', async () => {
  const on = scope()
  onStateExtras('st-throws', async () => {
    if (on()) throw Error('boom')
    return undefined
  })
  onStateExtras('st-rejects', () =>
    on() ? Promise.reject('plain string') : Promise.resolve(undefined),
  )
  onStateExtras('st-ok', async () => (on() ? 'fine' : undefined))
  const out = await runStateExtras(stateCtx)
  assert.deepEqual(out, {'st-ok': 'fine'})
  assert.equal(errors.length, 2)
  assert.ok(
    errors.some(e => e.includes('feature st-throws stateExtras failed')),
  )
  assert.ok(errors.some(e => e.includes('boom')))
  assert.ok(
    errors.some(
      e => e.includes('feature st-rejects stateExtras') && e.includes('plain'),
    ),
  )
})

test('runStateExtras: hooks run concurrently and a slow one is cut off', async () => {
  await withShortTimeouts(async () => {
    const on = scope()
    const events: string[] = []
    onStateExtras('st-par-a', async () => {
      if (!on()) return undefined
      events.push('a:start')
      await sleep(10)
      events.push('a:end')
      return 'a'
    })
    onStateExtras('st-par-b', async () => {
      if (!on()) return undefined
      events.push('b:start')
      await sleep(10)
      events.push('b:end')
      return 'b'
    })
    let slowFinished = false
    onStateExtras('st-slow', async () => {
      if (!on()) return undefined
      await sleep(200)
      slowFinished = true
      return 'late'
    })
    const t0 = Date.now()
    const out = await runStateExtras(stateCtx)
    const took = Date.now() - t0
    assert.deepEqual(out, {'st-par-a': 'a', 'st-par-b': 'b'})
    assert.deepEqual(events.slice(0, 2).sort(), ['a:start', 'b:start'])
    assert.ok(took < 180, `took ${took}ms`)
    assert.equal(slowFinished, false)
    assert.ok(
      errors.some(e => e.includes('st-slow') && e.includes('timed out')),
    )
  })
})

test('runGuessExtras and runFinish collect per-id results the same way', async () => {
  const on = scope()
  onGuessExtras('g-ok', async c => (on() ? {raw: c.raw} : undefined))
  onGuessExtras('g-bad', async () => {
    if (on()) throw Error('nope')
    return undefined
  })
  assert.deepEqual(await runGuessExtras(guessCtx), {'g-ok': {raw: 'phone'}})

  const finishCtx: FinishCtx = {...finishBase(60), score: 55, streak}
  onFinish('f-ok', async c => (on() ? {score: c.score} : undefined))
  onFinish('f-bad', async () => {
    if (on()) throw Error('nope')
    return undefined
  })
  assert.deepEqual(await runFinish(finishCtx), {'f-ok': {score: 55}})
  assert.ok(errors.some(e => e.includes('feature g-bad guessExtras failed')))
  assert.ok(errors.some(e => e.includes('feature f-bad finish failed')))
})

// ------------------------------------------------------------------ answers

test('runAnswerGate: null when every gate passes', async () => {
  const on = scope()
  let calls = 0
  onAnswerGate('gate-pass', async c => {
    if (on()) {
      calls++
      assert.equal(c, gateCtx)
    }
    return null
  })
  assert.equal(await runAnswerGate(gateCtx), null)
  assert.equal(calls, 1)
})

test('runAnswerGate: first veto wins and later gates are skipped', async () => {
  const on = scope()
  let laterCalls = 0
  onAnswerGate('gate-veto', async () =>
    on() ? {code: 'blocked', message: 'banned'} : null,
  )
  onAnswerGate('gate-later', async () => {
    if (on()) laterCalls++
    return null
  })
  assert.deepEqual(await runAnswerGate(gateCtx), {
    code: 'blocked',
    message: 'banned',
  })
  assert.equal(laterCalls, 0)
})

test('runAnswerGate fails closed on a throwing gate (fresh object each time)', async () => {
  const on = scope()
  let laterCalls = 0
  onAnswerGate('gate-throws', async () => {
    if (on()) throw Error('redis down')
    return null
  })
  onAnswerGate('gate-after-throw', async () => {
    if (on()) laterCalls++
    return null
  })
  const a = await runAnswerGate(gateCtx)
  assert.equal(a?.code, 'server')
  assert.match(a?.message ?? '', /try again/)
  assert.equal(laterCalls, 0)
  // Mutating one result must not leak into the next.
  if (a) a.message = 'mutated'
  const b = await runAnswerGate(gateCtx)
  assert.notEqual(b?.message, 'mutated')
  assert.ok(errors.some(e => e.includes('feature gate-throws answerGate')))
})

test('runAnswerGate fails closed on a slow gate', async () => {
  await withShortTimeouts(async () => {
    const on = scope()
    onAnswerGate('gate-slow', async () => {
      if (on()) await sleep(200)
      return null
    })
    const out = await runAnswerGate(gateCtx)
    assert.equal(out?.code, 'server')
    assert.ok(
      errors.some(e => e.includes('gate-slow') && e.includes('timed out')),
    )
  })
})

test('runAnswerAccepted runs every hook in order despite failures', async () => {
  const on = scope()
  const log: string[] = []
  onAnswerAccepted('acc-1', async c => {
    if (!on()) return
    log.push(`1:${c.answerCount}`)
    throw Error('acc-1 failed')
  })
  onAnswerAccepted('acc-2', async c => {
    if (on()) log.push(`2:${c.answerCount}`)
  })
  await runAnswerAccepted({...gateCtx, answerCount: 7})
  assert.deepEqual(log, ['1:7', '2:7'])
  assert.ok(errors.some(e => e.includes('feature acc-1 answerAccepted failed')))
})

// ------------------------------------------------------------------ rollover

test('runRollover: registration order, progress callbacks, failures isolated', async () => {
  const on = scope()
  const log: string[] = []
  onRollover('ro-a', async () => {
    if (on()) log.push('run:ro-a')
  })
  onRollover('ro-b', async () => {
    if (!on()) return
    log.push('run:ro-b')
    throw Error('ro-b failed')
  })
  onRollover('ro-c', async c => {
    if (on()) log.push(`run:ro-c:${c.toDay}`)
  })
  const ids = rolloverHookIds()
  assert.deepEqual(
    ids.filter(id => id.startsWith('ro-')),
    ['ro-a', 'ro-b', 'ro-c'],
  )
  const only = new Set(['ro-a', 'ro-b', 'ro-c'])
  await runRollover(rolloverCtx, {
    only,
    onStart: async id => void log.push(`start:${id}`),
    onDone: async id => void log.push(`done:${id}`),
  })
  assert.deepEqual(log, [
    'start:ro-a',
    'run:ro-a',
    'done:ro-a',
    'start:ro-b',
    'run:ro-b',
    // no done:ro-b: it failed, so a later tick retries it
    'start:ro-c',
    'run:ro-c:2',
    'done:ro-c',
  ])
  assert.ok(errors.some(e => e.includes('feature ro-b rollover failed')))
})

test('runRollover: `only` limits the run; no opts runs everything', async () => {
  const on = scope()
  const log: string[] = []
  onRollover('ro-x', async () => {
    if (on()) log.push('ro-x')
  })
  onRollover('ro-y', async () => {
    if (on()) log.push('ro-y')
  })
  const started: string[] = []
  await runRollover(rolloverCtx, {
    only: new Set(['ro-y']),
    onStart: async id => void started.push(id),
  })
  assert.deepEqual(log, ['ro-y'])
  assert.deepEqual(started, ['ro-y'])
  log.length = 0
  await runRollover(rolloverCtx)
  assert.deepEqual(log, ['ro-x', 'ro-y'])
})

test('runRollover: no hook starts once the start budget has passed', async () => {
  const on = scope()
  const log: string[] = []
  onRollover('rb-x', async () => {
    if (on()) log.push('rb-x')
  })
  const started: string[] = []
  await runRollover(rolloverCtx, {
    only: new Set(['rb-x']),
    startBefore: Date.now() - 1,
    onStart: async id => void started.push(id),
  })
  assert.deepEqual(log, [])
  assert.deepEqual(started, [])
  await runRollover(rolloverCtx, {
    only: new Set(['rb-x']),
    startBefore: Date.now() + 60_000,
  })
  assert.deepEqual(log, ['rb-x'])
})

test('runRollover: a slow hook times out and the next one still runs', async () => {
  await withShortTimeouts(async () => {
    const on = scope()
    const done: string[] = []
    onRollover('ro-slow', async () => {
      if (on()) await sleep(200)
    })
    onRollover('ro-fast', async () => {
      if (on()) done.push('ro-fast')
    })
    const finished: string[] = []
    await runRollover(rolloverCtx, {
      only: new Set(['ro-slow', 'ro-fast']),
      onDone: async id => void finished.push(id),
    })
    assert.deepEqual(done, ['ro-fast'])
    assert.deepEqual(finished, ['ro-fast'])
    assert.ok(
      errors.some(e => e.includes('ro-slow') && e.includes('timed out')),
    )
  })
})

test('runRollover: a failing onStart skips that hook but not the rest', async () => {
  const on = scope()
  const log: string[] = []
  onRollover('ro-s1', async () => {
    if (on()) log.push('ro-s1')
  })
  onRollover('ro-s2', async () => {
    if (on()) log.push('ro-s2')
  })
  await runRollover(rolloverCtx, {
    only: new Set(['ro-s1', 'ro-s2']),
    onStart: async id => {
      if (id === 'ro-s1') throw Error('progress write failed')
    },
  })
  assert.deepEqual(log, ['ro-s2'])
})

test('runBoardBuilt: union of keys, deduped; non-strings and failures ignored', async () => {
  const on = scope()
  onBoardBuilt('bb-1', async c =>
    on() ? ['phone', 'keys', `day${c.day}`] : undefined,
  )
  onBoardBuilt('bb-2', async () =>
    on() ? (['keys', 42, null, 'wallet'] as unknown as string[]) : undefined,
  )
  onBoardBuilt('bb-3', async () => {
    if (on()) throw Error('bb-3 failed')
    return undefined
  })
  onBoardBuilt('bb-4', async () => undefined)
  const keys = await runBoardBuilt({day: 3, board, ranked: [], now: 0})
  assert.deepEqual(keys.sort(), ['day3', 'keys', 'phone', 'wallet'])
  assert.ok(errors.some(e => e.includes('feature bb-3 boardBuilt failed')))
})

test('runDailyPost: titles chain, are trimmed; blank, non-string and failures ignored', async () => {
  const on = scope()
  const seen: string[] = []
  onDailyPost('dp-1', async c => {
    if (!on()) return undefined
    seen.push(c.title)
    return {title: `  ${c.title} (community)  `}
  })
  onDailyPost('dp-2', async c => {
    if (!on()) return undefined
    seen.push(c.title)
    return {title: '   '}
  })
  onDailyPost('dp-3', async () => {
    if (on()) throw Error('dp-3 failed')
    return undefined
  })
  onDailyPost('dp-4', async c => {
    if (!on()) return undefined
    seen.push(c.title)
    return {title: 5 as unknown as string}
  })
  const out = await runDailyPost({
    day: 4,
    prompt: 'p',
    promptId: '',
    title: 'Day 4',
  })
  assert.deepEqual(out, {title: 'Day 4 (community)'})
  assert.deepEqual(seen, ['Day 4', 'Day 4 (community)', 'Day 4 (community)'])
  assert.ok(errors.some(e => e.includes('feature dp-3 dailyPost failed')))
})

test('runDailyPost: no change keeps the original title', async () => {
  scope()
  assert.deepEqual(
    await runDailyPost({day: 1, prompt: 'p', promptId: 'x', title: 'T'}),
    {title: 'T'},
  )
})

// ------------------------------------------------------------------ score

test('runScoreAdjust: no adjusters -> the view score', async () => {
  scope()
  assert.equal(await runScoreAdjust(finishBase(73)), 73)
})

test('runScoreAdjust: deltas sum; non-finite ignored; result rounded', async () => {
  const on = scope()
  onScoreAdjust('sa-minus', async () => (on() ? -10 : 0))
  onScoreAdjust('sa-plus', async () => (on() ? 2.4 : 0))
  onScoreAdjust('sa-nan', async () => (on() ? Number.NaN : 0))
  onScoreAdjust('sa-inf', async () => (on() ? Number.POSITIVE_INFINITY : 0))
  onScoreAdjust('sa-str', async () => (on() ? ('5' as unknown as number) : 0))
  assert.equal(await runScoreAdjust(finishBase(60)), 52)
})

test('runScoreAdjust clamps at 0', async () => {
  const on = scope()
  onScoreAdjust('sa-huge', async () => (on() ? -500 : 0))
  assert.equal(await runScoreAdjust(finishBase(60)), 0)
})

test('runScoreAdjust retries a failing adjuster once', async () => {
  const on = scope()
  let calls = 0
  onScoreAdjust('sa-flaky', async () => {
    if (!on()) return 0
    calls++
    if (calls === 1) throw Error('transient')
    return -5
  })
  assert.equal(await runScoreAdjust(finishBase(40)), 35)
  assert.equal(calls, 2)
  assert.ok(errors.some(e => e.includes('sa-flaky scoreAdjust (attempt 1)')))
})

test('runScoreAdjust skips an adjuster that fails twice; others still apply', async () => {
  const on = scope()
  let calls = 0
  onScoreAdjust('sa-broken', async () => {
    if (!on()) return 0
    calls++
    throw Error('permanent')
  })
  onScoreAdjust('sa-after-broken', async () => (on() ? 3 : 0))
  assert.equal(await runScoreAdjust(finishBase(40)), 43)
  assert.equal(calls, 2)
  assert.ok(errors.some(e => e.includes('sa-broken scoreAdjust (attempt 2)')))
})

test('runScoreAdjust: a slow adjuster times out (twice) and is skipped', async () => {
  await withShortTimeouts(async () => {
    const on = scope()
    let calls = 0
    onScoreAdjust('sa-slow', async () => {
      if (!on()) return 0
      calls++
      await sleep(200)
      return -50
    })
    assert.equal(await runScoreAdjust(finishBase(40)), 40)
    assert.equal(calls, 2)
  })
})

// ------------------------------------------------------------------ configs

test('runGuessConfig: later registrations win and see earlier changes', async () => {
  const on = scope()
  const bases: number[] = []
  onGuessConfig('gc-house', async (_c, base) => {
    if (!on()) return {}
    bases.push(base.strikesMax)
    return {strikesMax: 5}
  })
  onGuessConfig('gc-hard', async (c, base) => {
    if (!on()) return {}
    assert.deepEqual(c, {postDay: 2, userId: 't2_u'})
    bases.push(base.strikesMax)
    return {strikesMax: base.strikesMax - 3}
  })
  const base = {strikesMax: 3}
  assert.deepEqual(await runGuessConfig({postDay: 2, userId: 't2_u'}, base), {
    strikesMax: 2,
  })
  assert.deepEqual(bases, [3, 5])
  assert.deepEqual(base, {strikesMax: 3}, 'base is not mutated')
})

test('runGuessConfig clamps strikes to 1..10 and rounds', async () => {
  const on = scope()
  let next = 0
  onGuessConfig('gc-clamp', async () => (on() ? {strikesMax: next} : {}))
  const run = () =>
    runGuessConfig({postDay: 1, userId: 't2_u'}, {strikesMax: 3})
  next = 0
  assert.equal((await run()).strikesMax, 1)
  next = -4
  assert.equal((await run()).strikesMax, 1)
  next = 99
  assert.equal((await run()).strikesMax, 10)
  next = 4.6
  assert.equal((await run()).strikesMax, 5)
  next = 10
  assert.equal((await run()).strikesMax, 10)
})

test('runGuessConfig: a throwing hook is skipped; base survives', async () => {
  const on = scope()
  onGuessConfig('gc-throws', async () => {
    if (on()) throw Error('settings down')
    return {}
  })
  assert.deepEqual(
    await runGuessConfig({postDay: 1, userId: 't2_u'}, {strikesMax: 4}),
    {strikesMax: 4},
  )
  assert.ok(
    errors.some(e => e.includes('feature gc-throws guessConfig failed')),
  )
})

test('runBoardConfig merges partial overrides in order; failures skipped', async () => {
  const on = scope()
  onBoardConfig('bc-1', async base =>
    on() ? {boardSize: base.boardSize + 2, minClusterCount: 3} : {},
  )
  onBoardConfig('bc-2', async () => {
    if (on()) throw Error('bc-2 failed')
    return {}
  })
  onBoardConfig('bc-3', async base =>
    on() ? {boardSize: base.boardSize * 10} : {},
  )
  const base = {...baseBoardConfig}
  assert.deepEqual(await runBoardConfig(base), {
    boardSize: 100,
    minAnswersForRealBoard: 25,
    minClusterCount: 3,
  })
  assert.deepEqual(base, baseBoardConfig, 'base is not mutated')
  assert.ok(errors.some(e => e.includes('feature bc-2 boardConfig failed')))
})

test('runStreakBridge: false unless a bridge says true; short-circuits', async () => {
  const on = scope()
  let answer = false
  let laterCalls = 0
  const seen: {commit: boolean; day: number}[] = []
  onStreakBridge('sb-throws', async () => {
    if (on()) throw Error('sb failed')
    return false
  })
  onStreakBridge('sb-freeze', async c => {
    if (!on()) return false
    assert.equal(c.prev, prevStreak)
    seen.push({commit: c.commit, day: c.day})
    return answer
  })
  onStreakBridge('sb-later', async () => {
    if (on()) laterCalls++
    return false
  })
  const c = {userId: 't2_u', prev: prevStreak, day: 3, commit: false}
  assert.equal(await runStreakBridge(c), false)
  assert.equal(laterCalls, 1)
  answer = true
  assert.equal(await runStreakBridge({...c, commit: true}), true)
  assert.equal(laterCalls, 1, 'no hook runs after a bridge returned true')
  assert.deepEqual(seen, [
    {commit: false, day: 3},
    {commit: true, day: 3},
  ])
  assert.ok(
    errors.some(e => e.includes('feature sb-throws streakBridge failed')),
  )
})

test('runStreakBridge with no active bridge is false', async () => {
  scope()
  assert.equal(
    await runStreakBridge({
      userId: 't2_u',
      prev: prevStreak,
      day: 3,
      commit: true,
    }),
    false,
  )
})

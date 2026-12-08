// Feature test: category-mastery. Pure helpers (themes from config, record parsing, folding a game,
// strongest/weakest), then the finish hook, state extras and the summary / reset routes end to end
// through the real router with the in-memory Redis/Reddit mocks. Calls other features may make
// (Reddit mods, realtime, settings, scheduler) are stubbed locally.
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
import '../src/server/features/category-mastery.ts'
import {
  applyGame,
  buildSummary,
  CMK,
  CONFIG_CATEGORIES,
  categoryForBoard,
  categoryForPrompt,
  clampScore,
  emptyRecord,
  parseRecord,
  READS_PER_MINUTE,
  RECENT_DAYS_MAX,
  RESETS_PER_MINUTE,
  recordGame,
  type StoredMastery,
  toStat,
} from '../src/server/features/category-mastery.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  CategoryMasteryEndpoint,
  isMasteryCategoryId,
  MASTERY_MIN_GAMES,
  MASTERY_SCORE_CAP,
  type MasteryCategoryStat,
  type MasteryFinishExtras,
  type MasteryResetRsp,
  type MasteryStateExtras,
  type MasterySummaryRsp,
  masteryCategoryRef,
  masteryTier,
  masteryTierLabel,
  pickExtremes,
} from '../src/shared/features/category-mastery.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'category-mastery'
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

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const summary = async () =>
  ok(await get<MasterySummaryRsp>(CategoryMasteryEndpoint.Summary))

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const g of hits) {
    last = ok(await guess(g))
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

/** Rewrites the prompt text of the prologue board (day 0) that post day 1 plays. */
function setBoardPrompt(prompt: string): void {
  const raw = mem.get(K.board(0))
  assert.ok(raw)
  const b = JSON.parse(raw) as {prompt: string}
  b.prompt = prompt
  mem.set(K.board(0), JSON.stringify(b))
}

const foodPrompt = prompts.prompts.find(p => p.category === 'food')
assert.ok(foodPrompt)

// ================================================================== shared helpers

test('theme ids, refs, tiers and labels', () => {
  assert.equal(isMasteryCategoryId('food'), true)
  assert.equal(isMasteryCategoryId('true-crime'), true)
  assert.equal(isMasteryCategoryId('Food'), false)
  assert.equal(isMasteryCategoryId(''), false)
  assert.equal(isMasteryCategoryId('__proto__'), false)
  assert.equal(isMasteryCategoryId(7), false)
  assert.equal(isMasteryCategoryId('a'.repeat(30)), false)
  assert.deepEqual(masteryCategoryRef('food'), {
    id: 'food',
    label: 'Food',
    emoji: '🍕',
  })
  assert.deepEqual(masteryCategoryRef('true-crime'), {
    id: 'true-crime',
    label: 'True Crime',
    emoji: '✦',
  })
  assert.equal(masteryTier(0, 0), 'unplayed')
  assert.equal(masteryTier(1, 10), 'novice')
  assert.equal(masteryTier(1, 30), 'adept')
  assert.equal(masteryTier(2, 90), 'adept')
  assert.equal(masteryTier(3, 50), 'expert')
  assert.equal(masteryTier(5, 70), 'master')
  assert.equal(masteryTierLabel('master'), 'Master')
  assert.equal(masteryTierLabel('unplayed'), 'Not played')
})

function stat(id: string, games: number, average: number): MasteryCategoryStat {
  return {
    ...masteryCategoryRef(id),
    games,
    average,
    best: 0,
    wins: 0,
    tier: masteryTier(games, average),
  }
}

test('pickExtremes: min games, distinct picks, ties', () => {
  assert.deepEqual(pickExtremes([]), {strongest: null, weakest: null})
  // Under the minimum: not ranked.
  assert.deepEqual(pickExtremes([stat('food', 1, 90)]), {
    strongest: null,
    weakest: null,
  })
  const one = pickExtremes([stat('food', 2, 90), stat('home', 1, 10)])
  assert.equal(one.strongest?.id, 'food')
  assert.equal(one.weakest, null, 'one ranked theme has no weakest')
  const two = pickExtremes([
    stat('food', 2, 90),
    stat('home', 3, 20),
    stat('work', 4, 20),
    stat('travel', 2, 50),
  ])
  assert.equal(two.strongest?.id, 'food')
  assert.equal(two.weakest?.id, 'work', 'tie: more games wins weakest')
  const flat = pickExtremes([stat('food', 2, 40), stat('home', 2, 40)])
  assert.ok(flat.strongest)
  assert.equal(flat.weakest, null, 'all equal: no weakest')
})

// ================================================================== server pure helpers

test('themes come from config/prompts.json', () => {
  const used = new Set(
    [prompts.prologue, ...prompts.prompts].map(
      p => (p as {category?: string}).category,
    ),
  )
  assert.deepEqual(new Set(CONFIG_CATEGORIES), used)
  assert.equal(CONFIG_CATEGORIES[0], 'home')
  assert.equal(categoryForPrompt(prompts.prologue.id, null), 'home')
  assert.equal(categoryForPrompt(null, foodPrompt.prompt), 'food')
  assert.equal(
    categoryForPrompt(null, `  ${foodPrompt.prompt.toUpperCase()}  `),
    'food',
  )
  assert.equal(categoryForPrompt('nope', 'Some mod question'), null)
  assert.equal(categoryForPrompt('', ''), null)
  assert.equal(categoryForPrompt(undefined, undefined), null)
})

test('categoryForBoard falls back to the day meta seed id', async () => {
  assert.equal(
    await categoryForBoard({day: 0, prompt: prompts.prologue.prompt}),
    'home',
  )
  // Day 1 meta exists after install with a seed prompt id.
  const meta = mem.hGetAll(K.dayMeta(1))
  const seed = prompts.prompts.find(p => p.id === meta.promptId)
  assert.ok(seed)
  assert.equal(
    await categoryForBoard({day: 1, prompt: 'edited text'}),
    seed.category,
  )
  assert.equal(await categoryForBoard({day: 0, prompt: 'Custom'}), null)
  assert.equal(await categoryForBoard({day: 99, prompt: 'Custom'}), null)
  assert.equal(await categoryForBoard({day: -1, prompt: 'Custom'}), null)
})

test('clampScore', () => {
  assert.equal(clampScore(42.6), 43)
  assert.equal(clampScore(-5), 0)
  assert.equal(clampScore(1e9), MASTERY_SCORE_CAP)
  assert.equal(clampScore(Number.NaN), 0)
  assert.equal(clampScore('50'), 0)
})

test('parseRecord tolerates junk', () => {
  assert.deepEqual(parseRecord(null), emptyRecord())
  assert.deepEqual(parseRecord('not json'), emptyRecord())
  assert.deepEqual(parseRecord('[1,2]').c, {})
  assert.deepEqual(parseRecord('"x"'), emptyRecord())
  const r = parseRecord(
    JSON.stringify({
      c: {
        food: {n: 2, s: 99999, b: 9999, w: 5},
        home: {n: 0, s: 10},
        BAD: {n: 1, s: 1},
        work: 'x',
        travel: {n: 1.7, s: -3, b: 'x', w: 0},
      },
      d: [1, 'x', -2, 3.5, 4],
    }),
  )
  assert.deepEqual(r.c.food, {n: 2, s: 2 * MASTERY_SCORE_CAP, b: 300, w: 2})
  assert.equal(r.c.home, undefined)
  assert.equal(r.c.BAD, undefined)
  assert.equal(r.c.work, undefined)
  assert.deepEqual(r.c.travel, {n: 1, s: 0, b: 0, w: 0})
  assert.deepEqual(r.d, [1, 4])
  const many = parseRecord(
    JSON.stringify({c: {}, d: Array.from({length: 100}, (_, i) => i + 1)}),
  )
  assert.equal(many.d.length, RECENT_DAYS_MAX)
  assert.equal(many.d.at(-1), 100)
})

test('applyGame folds scores, dedupes post days', () => {
  const a = applyGame(emptyRecord(), {
    category: 'food',
    score: 60,
    won: true,
    postDay: 3,
  })
  assert.ok(a)
  assert.deepEqual(a.next.c.food, {n: 1, s: 60, b: 60, w: 1})
  assert.equal(a.previousAverage, null)
  assert.equal(a.newBest, false, 'first game is not a "new best"')
  const b = applyGame(a.next, {
    category: 'food',
    score: 81,
    won: false,
    postDay: 4,
  })
  assert.ok(b)
  assert.deepEqual(b.next.c.food, {n: 2, s: 141, b: 81, w: 1})
  assert.equal(b.previousAverage, 60)
  assert.equal(b.newBest, true)
  assert.equal(
    applyGame(b.next, {category: 'home', score: 1, won: false, postDay: 4}),
    null,
  )
  // Input record is not mutated.
  assert.deepEqual(a.next.d, [3])
  const s = toStat('food', b.next.c.food)
  assert.equal(s.average, 70.5)
  assert.equal(s.games, 2)
  assert.equal(s.best, 81)
  assert.equal(s.tier, 'adept')
  assert.deepEqual(toStat('home', undefined), {
    ...masteryCategoryRef('home'),
    games: 0,
    average: 0,
    best: 0,
    wins: 0,
    tier: 'unplayed',
  })
})

test('buildSummary covers config themes and stray recorded ones', () => {
  const rec: StoredMastery = {
    c: {
      food: {n: 2, s: 160, b: 90, w: 1},
      home: {n: 3, s: 60, b: 30, w: 0},
      retired: {n: 1, s: 10, b: 10, w: 0},
    },
    d: [1, 2, 3],
  }
  const sum = buildSummary(rec, ['home', 'food', 'work'], null)
  assert.deepEqual(
    sum.categories.map(c => c.id),
    ['home', 'food', 'work', 'retired'],
  )
  assert.equal(sum.totalGames, 6)
  assert.equal(sum.strongest?.id, 'food')
  assert.equal(sum.weakest?.id, 'home')
  assert.equal(sum.minGames, MASTERY_MIN_GAMES)
  assert.equal(sum.current, null)
})

// ================================================================== storage

test('recordGame is idempotent per post day under concurrency, with TTL', async () => {
  const outs = await Promise.all(
    Array.from({length: 5}, () =>
      recordGame({
        userId: 't2_bob',
        postDay: 7,
        category: 'food',
        score: 50,
        won: true,
      }),
    ),
  )
  assert.equal(outs.filter(Boolean).length, 1)
  const rec = parseRecord(mem.get(CMK.record('t2_bob')))
  assert.deepEqual(rec.c.food, {n: 1, s: 50, b: 50, w: 1})
  const exp = mem.expiresAt.get(CMK.record('t2_bob'))
  assert.ok(exp && exp > Date.now() + (userDataTtlSeconds - 60) * 1000)

  // Different days racing: all of them land.
  await Promise.all(
    [8, 9, 10].map(d =>
      recordGame({
        userId: 't2_bob',
        postDay: d,
        category: 'home',
        score: d,
        won: false,
      }),
    ),
  )
  const after = parseRecord(mem.get(CMK.record('t2_bob')))
  assert.equal(after.c.home?.n, 3)
  assert.equal(after.c.home?.s, 27)
})

// ================================================================== end to end

test('logged out: summary and reset need login; state still names the theme', async () => {
  as(undefined)
  err(await get(CategoryMasteryEndpoint.Summary), 401, 'login_required')
  err(
    await post(CategoryMasteryEndpoint.Reset, {confirm: true}),
    401,
    'login_required',
  )
  const s = await state()
  const x = s.extras?.[ID] as MasteryStateExtras | undefined
  assert.ok(x)
  assert.equal(x.category?.id, 'home')
  assert.equal(x.stat, null)
})

test('empty summary lists every config theme unplayed', async () => {
  const sum = await summary()
  assert.deepEqual(
    sum.categories.map(c => c.id),
    [...CONFIG_CATEGORIES],
  )
  assert.ok(sum.categories.every(c => c.games === 0 && c.tier === 'unplayed'))
  assert.equal(sum.totalGames, 0)
  assert.equal(sum.strongest, null)
  assert.equal(sum.weakest, null)
  assert.equal(sum.current?.id, 'home')
})

test('finishing a themed board records the server score once', async () => {
  const s0 = await state()
  const x0 = s0.extras?.[ID] as MasteryStateExtras | undefined
  assert.equal(x0?.stat, null, 'no stat while playing')

  const end = await play(prologueLabels)
  assert.equal(end.state.status, 'won')
  const fin = end.extras?.[ID] as MasteryFinishExtras | undefined
  assert.ok(fin, 'finish extras expected')
  assert.equal(fin.category.id, 'home')
  assert.equal(fin.score, clampScore(end.state.score))
  assert.equal(fin.stat.games, 1)
  assert.equal(fin.stat.wins, 1)
  assert.equal(fin.previousAverage, null)

  const rec = parseRecord(mem.get(CMK.record('t2_alice')))
  assert.equal(rec.c.home?.n, 1)
  assert.deepEqual(rec.d, [1])

  // State after the game carries your record in the theme.
  const s1 = await state()
  const x1 = s1.extras?.[ID] as MasteryStateExtras | undefined
  assert.equal(x1?.stat?.games, 1)

  // A late extra guess after the game cannot re-count.
  await guess('Volcano')
  await state()
  assert.equal(parseRecord(mem.get(CMK.record('t2_alice'))).c.home?.n, 1)

  const sum = await summary()
  const home = sum.categories.find(c => c.id === 'home')
  assert.equal(home?.games, 1)
  assert.equal(sum.totalGames, 1)
  assert.equal(sum.strongest, null, 'one game is below the ranking minimum')
})

test('a lost board counts as a game without a win, and averages update', async () => {
  mem.set(
    CMK.record('t2_alice'),
    JSON.stringify({c: {home: {n: 1, s: 90, b: 90, w: 1}}, d: [99]}),
  )
  const end = await play(prologueLabels.slice(0, 1))
  assert.equal(end.state.status, 'lost')
  const fin = end.extras?.[ID] as MasteryFinishExtras | undefined
  assert.ok(fin)
  assert.equal(fin.stat.games, 2)
  assert.equal(fin.stat.wins, 1)
  assert.equal(fin.previousAverage, 90)
  assert.equal(fin.newBest, false)
  assert.ok(fin.stat.average < 90)
})

test('the theme is read from the prompt text, other themes rank', async () => {
  setBoardPrompt(foodPrompt.prompt)
  mem.set(
    CMK.record('t2_alice'),
    JSON.stringify({c: {home: {n: 2, s: 10, b: 8, w: 0}}, d: []}),
  )
  const end = await play(prologueLabels)
  const fin = end.extras?.[ID] as MasteryFinishExtras | undefined
  assert.equal(fin?.category.id, 'food')
  mem.set(
    CMK.record('t2_alice'),
    JSON.stringify({
      ...JSON.parse(mem.get(CMK.record('t2_alice')) ?? '{}'),
      c: {
        home: {n: 2, s: 10, b: 8, w: 0},
        food: {n: 2, s: 180, b: 100, w: 2},
      },
    }),
  )
  const sum = await summary()
  assert.equal(sum.current?.id, 'food')
  assert.equal(sum.strongest?.id, 'food')
  assert.equal(sum.weakest?.id, 'home')
})

test('unthemed (mod-written) boards are not recorded', async () => {
  setBoardPrompt('Name a mod-written question nobody seeded')
  const s = await state()
  const x = s.extras?.[ID] as MasteryStateExtras | undefined
  assert.deepEqual(x, {category: null, stat: null})
  const end = await play(prologueLabels)
  assert.equal(end.extras?.[ID], undefined)
  assert.equal(mem.get(CMK.record('t2_alice')), undefined)
  const sum = await summary()
  assert.equal(sum.current, null)
})

test('reset: confirm required, clears themes, keeps recorded days', async () => {
  err(await post(CategoryMasteryEndpoint.Reset, {}), 400, 'empty')
  err(await post(CategoryMasteryEndpoint.Reset, {confirm: 'yes'}), 400, 'empty')
  const none = ok(
    await post<MasteryResetRsp>(CategoryMasteryEndpoint.Reset, {
      confirm: true,
    }),
  )
  assert.equal(none.cleared, false)

  await play(prologueLabels)
  const done = ok(
    await post<MasteryResetRsp>(CategoryMasteryEndpoint.Reset, {
      confirm: true,
    }),
  )
  assert.equal(done.cleared, true)
  const rec = parseRecord(mem.get(CMK.record('t2_alice')))
  assert.deepEqual(rec.c, {})
  assert.deepEqual(rec.d, [1])
  assert.equal((await summary()).totalGames, 0)
  // Re-recording the same post day after a reset is refused.
  const again = await recordGame({
    userId: 't2_alice',
    postDay: 1,
    category: 'home',
    score: 100,
    won: true,
  })
  assert.equal(again, null)
})

test('users are isolated', async () => {
  await play(prologueLabels)
  as('t2_bob')
  const sum = await summary()
  assert.equal(sum.totalGames, 0)
})

test('rate limits on summary reads and resets', async () => {
  for (let i = 0; i < READS_PER_MINUTE; i++) {
    assert.equal((await get(CategoryMasteryEndpoint.Summary)).status, 200)
  }
  err(await get(CategoryMasteryEndpoint.Summary), 429, 'rate_limited')
  for (let i = 0; i < RESETS_PER_MINUTE; i++) {
    assert.equal(
      (await post(CategoryMasteryEndpoint.Reset, {confirm: true})).status,
      200,
    )
  }
  err(
    await post(CategoryMasteryEndpoint.Reset, {confirm: true}),
    429,
    'rate_limited',
  )
})

test('a broken stored record never breaks the game', async () => {
  mem.set(CMK.record('t2_alice'), '{not json')
  const end = await play(prologueLabels)
  assert.equal(end.state.status, 'won')
  const fin = end.extras?.[ID] as MasteryFinishExtras | undefined
  assert.equal(fin?.stat.games, 1)
  assert.equal((await summary()).totalGames, 1)
})

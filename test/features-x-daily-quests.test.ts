// Feature tests for "daily-quests": pure helpers (daily pick, quest evaluation, perfect runs)
// and the routes + hooks end to end through the real router with the in-memory Redis/Reddit
// mocks. The feature module is imported for its side-effect registration because the feature
// index does not list it yet.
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
import {rollover} from '../src/schedule/rollover.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  bottomFrom,
  buildExtras,
  evaluateQuest,
  hadClutchHit,
  longestHitRun,
  newlyCompleted,
  perfectRunOf,
  QK,
  questTitle,
} from '../src/server/features/daily-quests.ts'
import {runAnswerAccepted} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
  type TileView,
} from '../src/shared/api.ts'
import {
  DailyQuestsEndpoint,
  type DailyQuestsExtras,
  type DailyQuestsHistoryRsp,
  type DailyQuestsTodayRsp,
  fnv1a,
  isDailyQuestsExtras,
  isQuestId,
  pickQuests,
  QUEST_HISTORY_DAYS,
  QUEST_POOL,
  QUEST_TIERS,
  type QuestId,
} from '../src/shared/features/daily-quests.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'daily-quests'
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
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(reddit, 'submitComment', async () => {
    throw Error('comments are not under test')
  })
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => ({}))
  stub(settings, 'get', async () => undefined)
  stub(scheduler, 'runJob', async () => 'job1')
  // Commands other features' hooks call that the shared mock lacks: simple local versions.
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
const questsOf = (r: {extras?: {[id: string]: unknown}}) => {
  const x = r.extras?.[ID]
  return isDailyQuestsExtras(x) ? x : undefined
}
const doneIds = (x: DailyQuestsExtras | undefined) =>
  (x?.quests ?? []).filter(q => q.done).map(q => q.id)

/** Top 8 labels of the prologue seed (the board played on post 1). */
const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const label = (rank: number) => prologueLabels[rank - 1] ?? ''

// ------------------------------------------------------------------ view fixtures

function view(over: Partial<GuessView> & {found?: number[]} = {}): GuessView {
  const n = over.tiles?.length ?? 8
  const found = new Set(over.found ?? [])
  const tiles: TileView[] =
    over.tiles ??
    Array.from({length: n}, (_, i) => ({
      rank: i + 1,
      label: found.has(i + 1) ? `T${i + 1}` : null,
      share: found.has(i + 1) ? 5 : null,
      found: found.has(i + 1),
    }))
  return {
    boardDay: 1,
    prompt: 'p',
    seeded: false,
    totalAnswers: 30,
    strikesMax: 3,
    strikes: 0,
    status: 'playing',
    score: 0,
    misses: [],
    history: [],
    ...over,
    tiles,
  }
}

// ================================================================== pure helpers

test('pickQuests: three quests, one per tier, deterministic, no tier repeats day to day', () => {
  assert.equal(QUEST_POOL.length, 12)
  for (const tier of QUEST_TIERS) {
    assert.equal(QUEST_POOL.filter(q => q.tier === tier).length, 4)
  }
  const seen = new Set<QuestId>()
  let prev: QuestId[] | null = null
  for (let d = 1; d <= 400; d++) {
    const qs = pickQuests(d)
    assert.equal(qs.length, 3)
    assert.deepEqual(
      qs.map(q => q.tier),
      ['easy', 'medium', 'hard'],
    )
    assert.deepEqual(pickQuests(d), qs, 'stable')
    const ids = qs.map(q => q.id)
    if (prev) {
      for (let i = 0; i < 3; i++) assert.notEqual(ids[i], prev[i], `day ${d}`)
    }
    prev = ids
    for (const id of ids) seen.add(id)
  }
  assert.equal(seen.size, 12, 'every quest shows up eventually')
  // Garbage days are clamped, never throw.
  assert.deepEqual(pickQuests(Number.NaN), pickQuests(1))
  assert.deepEqual(pickQuests(-5), pickQuests(1))
  assert.deepEqual(pickQuests(3.7), pickQuests(3))
})

test('fnv1a / isQuestId / isDailyQuestsExtras', () => {
  assert.equal(fnv1a('a'), fnv1a('a'))
  assert.notEqual(fnv1a('a:1'), fnv1a('a:2'))
  assert.ok(fnv1a('x') >= 0 && fnv1a('x') <= 0xffffffff)
  assert.ok(isQuestId('top1'))
  assert.ok(!isQuestId('nope'))
  assert.ok(!isQuestId(3))
  assert.ok(!isDailyQuestsExtras(null))
  assert.ok(!isDailyQuestsExtras({day: 1}))
  assert.ok(isDailyQuestsExtras(buildExtras(1, null, {})))
})

test('streak / clutch / bottom helpers', () => {
  assert.equal(longestHitRun([]), 0)
  assert.equal(longestHitRun(['hit', 'hit', 'miss', 'hit', 'hit', 'hit']), 3)
  assert.equal(hadClutchHit(['miss', 'miss', 'hit'], 3), true)
  assert.equal(hadClutchHit(['miss', 'hit', 'miss'], 3), false)
  assert.equal(hadClutchHit(['hit'], 1), true)
  assert.equal(bottomFrom(8), 5)
  assert.equal(bottomFrom(7), 4)
  assert.equal(bottomFrom(1), 1)
  assert.equal(bottomFrom(0), 1)
})

test('evaluateQuest covers every quest', () => {
  const fresh = view()
  for (const q of QUEST_POOL) {
    const p = evaluateQuest(q.id, fresh)
    assert.equal(p.have, 0, q.id)
    assert.ok(p.need >= 1, q.id)
    assert.ok(questTitle(q.id, fresh).length > 0)
    // No view at all (logged out / no board): nothing done.
    assert.equal(evaluateQuest(q.id, null).have, 0)
  }
  assert.deepEqual(evaluateQuest('top1', view({found: [1]})), {
    have: 1,
    need: 1,
  })
  assert.deepEqual(evaluateQuest('last', view({found: [8]})), {
    have: 1,
    need: 1,
  })
  assert.equal(questTitle('last', view()), 'Find the #8 answer')
  // A board trimmed to 6 tiles (mod removal / settings) moves the "last" goal.
  const six = view({
    tiles: Array.from({length: 6}, (_, i) => ({
      rank: i + 1,
      label: null,
      share: null,
      found: i === 5,
    })),
  })
  assert.equal(questTitle('last', six), 'Find the #6 answer')
  assert.equal(evaluateQuest('last', six).have, 1)
  assert.deepEqual(evaluateQuest('find5', view({found: [1, 2, 3]})), {
    have: 3,
    need: 5,
  })
  assert.deepEqual(evaluateQuest('find5', view({found: [1, 2, 3, 4, 5, 6]})), {
    have: 5,
    need: 5,
  })
  assert.deepEqual(evaluateQuest('bottom-pair', view({found: [1, 4, 5]})), {
    have: 1,
    need: 2,
  })
  assert.deepEqual(evaluateQuest('bottom-pair', view({found: [5, 8]})), {
    have: 2,
    need: 2,
  })
  assert.equal(questTitle('bottom-pair', view()), 'Find 2 answers ranked #5–#8')
  assert.deepEqual(evaluateQuest('top3', view({found: [1, 3]})), {
    have: 2,
    need: 3,
  })
  assert.equal(
    evaluateQuest('first-hit', view({history: ['hit', 'miss']})).have,
    1,
  )
  assert.equal(
    evaluateQuest('first-hit', view({history: ['miss', 'hit']})).have,
    0,
  )
  assert.equal(
    evaluateQuest('streak3', view({history: ['hit', 'hit', 'hit']})).have,
    3,
  )
  assert.equal(
    evaluateQuest('clutch', view({history: ['miss', 'miss', 'hit']})).have,
    1,
  )
  // finish / clear / flawless.
  const won = view({status: 'won', history: ['hit'], strikes: 0})
  assert.equal(evaluateQuest('finish', won).have, 1)
  assert.equal(evaluateQuest('clear', won).have, 1)
  assert.equal(evaluateQuest('flawless', won).have, 1)
  const lost = view({
    status: 'lost',
    history: ['miss', 'miss', 'miss'],
    strikes: 3,
  })
  assert.equal(evaluateQuest('finish', lost).have, 1)
  assert.equal(evaluateQuest('clear', lost).have, 0)
  assert.equal(evaluateQuest('flawless', lost).have, 0)
  // Giving up adds strikes without history: never flawless.
  const gaveUp = view({status: 'lost', history: [], strikes: 3})
  assert.equal(evaluateQuest('flawless', gaveUp).have, 0)
  // The answer quest is event-based.
  assert.equal(evaluateQuest('answer', won).have, 0)
})

test('newlyCompleted skips stored quests; answer only via the flag', () => {
  const defs = QUEST_POOL.filter(q =>
    ['top1', 'answer', 'finish'].includes(q.id),
  )
  const v = view({found: [1]})
  assert.deepEqual(newlyCompleted(defs, v, {}), ['top1'])
  assert.deepEqual(newlyCompleted(defs, v, {top1: 5}), [])
  assert.deepEqual(newlyCompleted(defs, v, {top1: 5}, true), ['answer'])
})

test('buildExtras: stored completions win and report full progress', () => {
  const day = 1
  const ids = pickQuests(day).map(q => q.id)
  const first = ids[0] as QuestId
  const x = buildExtras(day, view(), {[first]: 123}, [first])
  assert.equal(x.day, 1)
  assert.equal(x.total, 3)
  assert.equal(x.completed, 1)
  assert.deepEqual(x.justCompleted, [first])
  const q = x.quests[0]
  assert.ok(q)
  assert.equal(q.done, true)
  assert.equal(q.doneAt, 123)
  assert.equal(q.have, q.need)
})

test('perfectRunOf counts back from today or yesterday', () => {
  const m = new Map([
    [3, 3],
    [4, 3],
    [5, 3],
    [6, 1],
  ])
  // Day 6 is not perfect (yet): the run ending yesterday counts.
  assert.equal(perfectRunOf(m, 6), 3)
  assert.equal(perfectRunOf(new Map([...m, [6, 3]]), 6), 4)
  assert.equal(perfectRunOf(m, 7), 0)
  assert.equal(perfectRunOf(new Map([[1, 3]]), 2), 1)
  assert.equal(perfectRunOf(new Map(), 1), 0)
})

// ================================================================== routes + hooks

// Day 1 (the post playing the prologue board) has these quests; the end-to-end tests below
// rely on them, so fail loudly if the pick ever changes.
test('day 1 quest pick is first-hit / bottom-pair / clear', () => {
  assert.deepEqual(
    pickQuests(1).map(q => q.id),
    ['first-hit', 'bottom-pair', 'clear'],
  )
  assert.deepEqual(
    pickQuests(2).map(q => q.id),
    ['finish', 'last', 'top3'],
  )
})

test('logged out: state shows quests with no progress; routes need login', async () => {
  as(undefined)
  const s = await state()
  const x = questsOf(s)
  assert.ok(x)
  assert.equal(x.day, 1)
  assert.equal(x.completed, 0)
  assert.equal(x.quests.length, 3)
  err(await get(DailyQuestsEndpoint.History), 401, 'login_required')
  err(await get(DailyQuestsEndpoint.Today), 401, 'login_required')
})

test('guess hooks complete quests server-side; finish carries the final ones', async () => {
  const s = await state()
  assert.deepEqual(doneIds(questsOf(s)), [])

  // First guess is a hit on a bottom-half tile: first-hit done.
  const g1 = ok(await guess(label(5)))
  assert.equal(g1.result, 'hit')
  const x1 = questsOf(g1)
  assert.ok(x1)
  assert.deepEqual(x1.justCompleted, ['first-hit'])
  assert.deepEqual(doneIds(x1), ['first-hit'])
  const bp = x1.quests.find(q => q.id === 'bottom-pair')
  assert.deepEqual(bp && [bp.have, bp.need], [1, 2])

  const g2 = ok(await guess(label(8)))
  assert.deepEqual(questsOf(g2)?.justCompleted, ['bottom-pair'])

  // Repeat / already done: nothing new.
  const g3 = ok(await guess(label(1)))
  assert.deepEqual(questsOf(g3)?.justCompleted, [])

  // Clear the board: the finishing guess reports 'clear'.
  let last: GuessRsp = g3
  for (const r of [2, 3, 4, 6, 7]) last = ok(await guess(label(r)))
  assert.equal(last.state.status, 'won')
  const xf = questsOf(last)
  assert.ok(xf)
  assert.deepEqual(xf.justCompleted, ['clear'])
  assert.equal(xf.completed, 3)

  // Stored + counted once.
  assert.equal(mem.hLen(QK.done(1, 't2_alice')), 3)
  const h = ok(await get<DailyQuestsHistoryRsp>(DailyQuestsEndpoint.History))
  assert.equal(h.totalCompleted, 3)
  assert.equal(h.perfectDays, 1)
  assert.equal(h.activeDays, 1)
  assert.equal(h.perfectRun, 1)
  assert.equal(h.today?.completed, 3)
  assert.deepEqual(h.recent, [{day: 1, completed: 3}])

  // Reloading state never re-counts.
  await state()
  await state()
  const h2 = ok(await get<DailyQuestsHistoryRsp>(DailyQuestsEndpoint.History))
  assert.equal(h2.totalCompleted, 3)
  assert.equal(h2.perfectDays, 1)
})

test('a miss first means first-hit can no longer complete; data has a TTL', async () => {
  const m = ok(await guess('Volcano'))
  assert.equal(m.result, 'miss')
  assert.deepEqual(questsOf(m)?.justCompleted, [])
  const h = ok(await guess(label(5)))
  assert.deepEqual(doneIds(questsOf(h)), [])
  ok(await guess(label(6)))
  const t = ok(await get<DailyQuestsTodayRsp>(DailyQuestsEndpoint.Today))
  assert.deepEqual(doneIds(t.today ?? undefined), ['bottom-pair'])
  assert.equal(mem.ttls.get(QK.done(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(mem.ttls.get(QK.stats('t2_alice')), userDataTtlSeconds)
})

test('forged client progress is impossible: quests only come from stored guesses', async () => {
  // Writing nothing but posting junk to the routes changes nothing (GET-only routes).
  const r = await post(DailyQuestsEndpoint.Today, {done: ['clear']})
  assert.notEqual(r.status, 200)
  const t = ok(await get<DailyQuestsTodayRsp>(DailyQuestsEndpoint.Today))
  assert.equal(t.today?.completed, 0)
})

test('racing completions are counted once (HSETNX claim)', async () => {
  ok(await guess(label(5)))
  // Wipe the done hash entry as if a concurrent request is mid-flight, then replay state twice
  // in parallel: only one of them may bump the counters.
  mem.del(QK.done(1, 't2_alice'))
  await Promise.all([state(), state(), state()])
  const h = ok(await get<DailyQuestsHistoryRsp>(DailyQuestsEndpoint.History))
  // 1 from the guess + 1 re-claim after the wipe; never 3 or 4.
  assert.equal(h.totalCompleted, 2)
  assert.equal(mem.hLen(QK.done(1, 't2_alice')), 1)
})

test('old posts show no quest card and their guesses do not count', async () => {
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  // Post 1 is now yesterday's post.
  const s = await state()
  assert.equal(s.isCurrentDay, false)
  assert.equal(questsOf(s), undefined)
  // On post 2 the day-2 quests apply.
  as('t2_alice', 't3_post2')
  const s2 = await state()
  const x = questsOf(s2)
  assert.ok(x)
  assert.equal(x.day, 2)
  assert.deepEqual(
    x.quests.map(q => q.id),
    ['finish', 'last', 'top3'],
  )
  // History lists both days, newest first.
  const h = ok(await get<DailyQuestsHistoryRsp>(DailyQuestsEndpoint.History))
  assert.deepEqual(
    h.recent.map(r => r.day),
    [2, 1],
  )
  assert.ok(h.recent.length <= QUEST_HISTORY_DAYS)
})

test('answer quest completes from the answer hook only on the live day', async () => {
  // Day 11 has the answer quest; jump the live day there.
  const day = 11
  assert.ok(pickQuests(day).some(q => q.id === 'answer'))
  mem.set(K.currentDay, String(day))
  await runAnswerAccepted({
    postDay: day - 1,
    userId: 't2_alice',
    username: 'alice',
    clean: 'x',
    answerCount: 1,
  })
  assert.equal(mem.hLen(QK.done(day - 1, 't2_alice')), 0)
  await runAnswerAccepted({
    postDay: day,
    userId: 't2_alice',
    username: 'alice',
    clean: 'x',
    answerCount: 1,
  })
  assert.ok(mem.hGet(QK.done(day, 't2_alice'), 'answer'))
  // Idempotent.
  await runAnswerAccepted({
    postDay: day,
    userId: 't2_alice',
    username: 'alice',
    clean: 'x',
    answerCount: 1,
  })
  assert.equal(mem.hGet(QK.stats('t2_alice'), 'total'), '1')
  // Days without the answer quest ignore answers.
  mem.set(K.currentDay, '1')
  await runAnswerAccepted({
    postDay: 1,
    userId: 't2_alice',
    username: 'alice',
    clean: 'x',
    answerCount: 1,
  })
  assert.equal(mem.hLen(QK.done(1, 't2_alice')), 0)
})

test('state catches up an answer given before the quest was recorded', async () => {
  const day = 11
  mem.set(K.currentDay, String(day))
  mem.hSet(K.answers(day), {t2_alice: 'Keys'})
  mem.hSet(K.dayMeta(day), {prompt: 'p', promptId: '', postId: ''})
  as('t2_alice', 't3_unknown')
  const s = await state()
  const x = questsOf(s)
  assert.ok(x)
  assert.equal(x.day, day)
  assert.ok(doneIds(x).includes('answer'))
})

test('reads are rate limited', async () => {
  let last = 200
  for (let i = 0; i < 31; i++) {
    last = (await get(DailyQuestsEndpoint.Today)).status
  }
  assert.equal(last, 429)
})

test('stats hash prunes per-day counters older than 60 days', async () => {
  mem.hSet(QK.stats('t2_alice'), {'d:-100': '3', 'd:bad': '1', total: '9'})
  // A first completion of a day triggers the prune.
  ok(await guess(label(5)))
  const all = mem.hGetAll(QK.stats('t2_alice'))
  assert.equal(all['d:-100'], undefined)
  assert.equal(all['d:bad'], undefined)
  assert.equal(all.total, '10')
  assert.equal(all['d:1'], '1')
})

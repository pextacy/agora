// Feature test: titles. Pure rule helpers, then the finish / answer hooks, state extras and the
// me / equip / seen routes end to end through the real router with the in-memory Redis/Reddit
// mocks. Reddit/realtime/settings/scheduler calls other features might make are stubbed locally.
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
import '../src/server/features/titles.ts'
import {
  award,
  countsOf,
  earnedOf,
  equippedOf,
  extrasOf,
  isEarlyAnswer,
  isFlawless,
  isPerfect,
  nextTitle,
  qualifyingTitles,
  raiseMax,
  TK,
  unseenOf,
} from '../src/server/features/titles.ts'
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
  type EquipRsp,
  isTitleId,
  TITLE_RULES,
  TITLES,
  type TitleCounts,
  type TitleId,
  TitlesEndpoint,
  type TitlesExtras,
  type TitlesRsp,
  type TitlesSeenRsp,
  titleDef,
} from '../src/shared/features/titles.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'titles'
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
  // Commands the shared mock lacks that other features' hooks may call.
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
  // The shared mock transaction has no hSet (titles' raiseMax uses it): queue it locally and
  // apply it at EXEC, checking the watched keys' versions synchronously (WATCH semantics).
  const realWatch = redis.watch.bind(redis)
  stub(redis, 'watch', async (...keys: string[]) => {
    const seen = keys.map(k => [k, mem.version(k)] as const)
    const tx = await realWatch(...keys)
    const pending: (() => unknown)[] = []
    const exec = tx.exec.bind(tx)
    const discard = tx.discard.bind(tx)
    Object.assign(tx, {
      hSet: async (key: string, fields: Record<string, string>) => {
        pending.push(() => mem.hSet(key, fields))
        return tx
      },
      exec: () => {
        if (seen.some(([k, v]) => mem.version(k) !== v)) {
          return Promise.resolve(null)
        }
        const mine = pending.map(fn => fn())
        return exec().then(out => [...(out ?? []), ...mine])
      },
      discard: async () => {
        pending.length = 0
        return discard()
      },
    })
    return tx
  })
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
const me = async () => ok(await get<TitlesRsp>(TitlesEndpoint.Me))

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

/** Plays `hits` then misses until the game ends; returns the finishing response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const g of hits) {
    last = ok(await guess(g))
    assert.equal(last.result, 'hit', g)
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

function counts(over: Partial<TitleCounts> = {}): TitleCounts {
  return {
    games: 0,
    perfect: 0,
    flawless: 0,
    streak: 0,
    answers: 0,
    early: 0,
    bestScore: 0,
    ...over,
  }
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

// ================================================================== shared definitions

test('title definitions are unique, valid and cover the spec', () => {
  const ids = TITLES.map(t => t.id)
  assert.equal(new Set(ids).size, ids.length)
  for (const t of TITLES) {
    assert.ok(t.goal > 0, t.id)
    assert.ok(t.name && t.icon && t.description && t.hint, t.id)
    assert.ok(isTitleId(t.id))
    assert.equal(titleDef(t.id), t)
  }
  const goal = (id: TitleId) => titleDef(id)?.goal
  assert.equal(goal('philosopher'), 10)
  assert.equal(titleDef('philosopher')?.counter, 'games')
  assert.equal(goal('oracle'), 3)
  assert.equal(titleDef('oracle')?.counter, 'perfect')
  assert.equal(goal('marathoner'), 14)
  assert.equal(titleDef('marathoner')?.counter, 'streak')
  assert.equal(goal('early-bird'), 5)
  assert.equal(titleDef('early-bird')?.counter, 'early')
  assert.equal(goal('hoplite'), 50)
  assert.equal(isTitleId('nope'), false)
  assert.equal(isTitleId(42), false)
  assert.equal(isTitleId(null), false)
  assert.equal(titleDef('__proto__'), undefined)
})

// ================================================================== pure helpers

test('qualifyingTitles: thresholds and already-earned titles', () => {
  assert.deepEqual(qualifyingTitles(counts(), new Set()), [])
  assert.deepEqual(qualifyingTitles(counts({games: 1}), new Set()), [
    'initiate',
  ])
  assert.deepEqual(
    qualifyingTitles(counts({games: 10}), new Set<TitleId>(['initiate'])),
    ['philosopher'],
  )
  const all = qualifyingTitles(
    counts({
      games: 100,
      perfect: 10,
      flawless: 3,
      streak: 14,
      answers: 25,
      early: 5,
      bestScore: 90,
    }),
    new Set(),
  )
  assert.deepEqual([...all].sort(), TITLES.map(t => t.id).sort())
  assert.deepEqual(
    qualifyingTitles(counts({streak: 13, early: 4, bestScore: 89}), new Set()),
    ['pilgrim'],
  )
})

test('countsOf / earnedOf / unseenOf / equippedOf tolerate bad data', () => {
  const c = countsOf({games: 'abc', perfect: '-3', early: '2', streak: '4'}, 9)
  assert.equal(c.games, 0)
  assert.equal(c.perfect, 0)
  assert.equal(c.early, 2)
  assert.equal(c.streak, 9, 'raised to the live streak')
  assert.equal(countsOf({streak: '12'}, 3).streak, 12)
  assert.equal(countsOf(null, Number.NaN).streak, 0)

  const h = {
    't:oracle': '4|1000',
    't:initiate': '1|500',
    't:bogus': '1|1',
    'n:oracle': '1',
    'n:philosopher': '1', // unseen marker without an unlock is ignored
    eq: 'oracle',
  }
  const earned = earnedOf(h)
  assert.deepEqual([...earned.keys()].sort(), ['initiate', 'oracle'])
  assert.deepEqual(earned.get('oracle'), {id: 'oracle', day: 4, at: 1000})
  assert.deepEqual(unseenOf(h), [{id: 'oracle', day: 4, at: 1000}])
  assert.equal(equippedOf(h), 'oracle')
  assert.equal(equippedOf({...h, eq: 'hoplite'}), null, 'not earned')
  assert.equal(equippedOf({...h, eq: 'bogus'}), null)
  assert.equal(equippedOf(null), null)
  assert.deepEqual(earnedOf(null).size, 0)
  assert.deepEqual(unseenOf(null), [])
})

test('nextTitle picks the closest locked title', () => {
  const none = new Map<TitleId, unknown>()
  assert.deepEqual(nextTitle(counts({games: 0}), none), {
    id: 'initiate',
    progress: 0,
    goal: 1,
  })
  const earned = new Map<TitleId, unknown>([['initiate', 1]])
  assert.deepEqual(nextTitle(counts({games: 8, perfect: 1}), earned), {
    id: 'philosopher',
    progress: 8,
    goal: 10,
  })
  assert.deepEqual(nextTitle(counts({games: 3, perfect: 2}), earned), {
    id: 'oracle',
    progress: 2,
    goal: 3,
  })
  const all = new Map<TitleId, unknown>(TITLES.map(t => [t.id, 1]))
  assert.equal(nextTitle(counts(), all), null)
})

test('isPerfect / isFlawless / isEarlyAnswer', () => {
  assert.equal(isPerfect(view({})), true)
  assert.equal(isPerfect(view({status: 'lost'})), false)
  assert.equal(isPerfect(view({tiles: []})), false)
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
  assert.equal(isFlawless(view({})), true)
  assert.equal(isFlawless(view({strikes: 1})), false)

  const start = 1_000_000
  assert.equal(isEarlyAnswer(start, start), true)
  assert.equal(
    isEarlyAnswer(start, start + TITLE_RULES.earlyBirdWindowMs),
    true,
  )
  assert.equal(
    isEarlyAnswer(start, start + TITLE_RULES.earlyBirdWindowMs + 1),
    false,
  )
  assert.equal(isEarlyAnswer(start, start - 1), false)
  assert.equal(isEarlyAnswer(0, 5), false)
})

test('extrasOf: logged out and logged in', () => {
  const out = extrasOf(null)
  assert.equal(out.loggedIn, false)
  assert.equal(out.earned, 0)
  assert.equal(out.total, TITLES.length)
  assert.equal(out.next, null)
  const x = extrasOf({'t:initiate': '1|1', games: '4', streak: '9'}, 2)
  assert.equal(x.loggedIn, true)
  assert.equal(x.earned, 1)
  assert.equal(x.equipped, null)
  // Stored best streak 9 does not count toward next: the live streak (2) does.
  assert.deepEqual(x.next, {id: 'philosopher', progress: 4, goal: 10})
})

// ================================================================== storage helpers

test('award is idempotent under concurrency and marks unseen', async () => {
  const now = Date.now()
  const results = await Promise.all(
    Array.from({length: 5}, () =>
      award('t2_bob', ['oracle', 'oracle'], 3, now),
    ),
  )
  assert.equal(results.flat().length, 1)
  const h = mem.hGetAll(TK.user('t2_bob'))
  assert.equal(h['t:oracle'], `3|${now}`)
  assert.equal(h['n:oracle'], '1')
  assert.equal(mem.ttls.get(TK.user('t2_bob')), userDataTtlSeconds)
  assert.deepEqual(await award('t2_bob', [], 3, now), [])
})

test('raiseMax only ever raises', async () => {
  const key = TK.user('t2_bob')
  assert.equal(await raiseMax(key, 'bestScore', 40), 40)
  assert.equal(await raiseMax(key, 'bestScore', 20), 40)
  assert.equal(mem.hGet(key, 'bestScore'), '40')
  await Promise.all([30, 70, 55].map(v => raiseMax(key, 'bestScore', v)))
  assert.equal(mem.hGet(key, 'bestScore'), '70')
})

// ================================================================== end to end

test('logged out: locked list, extras without data, writes need login', async () => {
  as(undefined)
  const s = await state()
  const x = s.extras?.[ID] as TitlesExtras | undefined
  assert.ok(x)
  assert.equal(x.loggedIn, false)
  const list = await me()
  assert.equal(list.loggedIn, false)
  assert.equal(list.titles.length, TITLES.length)
  assert.ok(list.titles.every(t => t.earned === null && t.progress === 0))
  err(await post(TitlesEndpoint.Equip, {id: 'initiate'}), 401, 'login_required')
  err(
    await post(TitlesEndpoint.Seen, {ids: ['initiate']}),
    401,
    'login_required',
  )
})

test('finishing a perfect board unlocks Initiate and counts once per post', async () => {
  const before = await state()
  const x0 = before.extras?.[ID] as TitlesExtras | undefined
  assert.ok(x0?.loggedIn)
  assert.equal(x0.earned, 0)

  const end = await play(prologueLabels)
  assert.equal(end.state.status, 'won')
  const fin = end.extras?.[ID] as TitlesExtras | undefined
  assert.ok(fin, 'finish extras expected')
  assert.equal(fin.earned, 1)
  assert.deepEqual(
    fin.newly.map(u => u.id),
    ['initiate'],
  )
  const h = mem.hGetAll(TK.user('t2_alice'))
  assert.equal(h.games, '1')
  assert.equal(h.perfect, '1')
  assert.ok(Number(h.bestScore) > 0)
  assert.equal(mem.ttls.get(TK.user('t2_alice')), userDataTtlSeconds)
  const marker = mem.expiresAt.get(TK.finished(1, 't2_alice'))
  assert.ok(marker && marker > Date.now() + (userDataTtlSeconds - 60) * 1000)

  // The list reflects progress.
  const list = await me()
  const oracle = list.titles.find(t => t.id === 'oracle')
  assert.deepEqual(oracle && {p: oracle.progress, g: oracle.goal}, {p: 1, g: 3})
  const initiate = list.titles.find(t => t.id === 'initiate')
  assert.ok(initiate?.earned)
  assert.equal(list.counts.games, 1)
  assert.deepEqual(
    list.newly.map(u => u.id),
    ['initiate'],
  )

  // Further state loads keep the extras; nothing double counts.
  await state()
  assert.equal(mem.hGet(TK.user('t2_alice'), 'games'), '1')
})

test('Philosopher and Oracle unlock from accumulated counters on finish', async () => {
  mem.hSet(TK.user('t2_alice'), {
    games: '9',
    perfect: '2',
    't:initiate': '1|1',
  })
  const end = await play(prologueLabels)
  const fin = end.extras?.[ID] as TitlesExtras | undefined
  assert.ok(fin)
  assert.deepEqual(fin.newly.map(u => u.id).sort(), ['oracle', 'philosopher'])
  assert.equal(fin.earned, 3)
})

test('a lost board counts a game but not a perfect one', async () => {
  const end = await play(prologueLabels.slice(0, 2))
  assert.equal(end.state.status, 'lost')
  const h = mem.hGetAll(TK.user('t2_alice'))
  assert.equal(h.games, '1')
  assert.equal(h.perfect, undefined)
  assert.equal(h.flawless, undefined)
})

test('Marathoner unlocks from the core streak on state load', async () => {
  mem.hSet(K.streak('t2_alice'), {current: '14', best: '14', lastDay: '1'})
  const s = await state()
  const x = s.extras?.[ID] as TitlesExtras | undefined
  assert.ok(x)
  assert.deepEqual(x.newly.map(u => u.id).sort(), ['marathoner', 'pilgrim'])
  // Non-streak titles are not handed out on state load.
  assert.equal(mem.hGet(TK.user('t2_alice'), 't:initiate'), undefined)
})

test('answering early counts toward Early Bird; once per day', async () => {
  mem.hSet(TK.user('t2_alice'), {early: '4', answers: '4'})
  ok(await post(Endpoint.Answer, {answer: 'Phone'}))
  let h = mem.hGetAll(TK.user('t2_alice'))
  assert.equal(h.answers, '5')
  assert.equal(h.early, '5')
  assert.ok(h['t:early-bird'])
  assert.equal(h['n:early-bird'], '1')

  // Withdraw and re-answer the same day: not counted again.
  await post(Endpoint.AnswerWithdraw, {})
  await post(Endpoint.Answer, {answer: 'Keys'})
  h = mem.hGetAll(TK.user('t2_alice'))
  assert.equal(h.answers, '5')
  assert.equal(h.early, '5')
})

test('a late answer counts for Orator but not Early Bird', async () => {
  const metaKey = K.dayMeta(1)
  const startedAt = Date.now() - 2 * TITLE_RULES.earlyBirdWindowMs
  mem.hSet(metaKey, {startedAt: String(startedAt)})
  mem.hSet(TK.user('t2_alice'), {answers: '24'})
  ok(await post(Endpoint.Answer, {answer: 'Phone'}))
  const h = mem.hGetAll(TK.user('t2_alice'))
  assert.equal(h.answers, '25')
  assert.equal(h.early, undefined)
  assert.ok(h['t:orator'])
})

test('equip: validation, earned-only, unequip, and state reports it', async () => {
  err(await post(TitlesEndpoint.Equip, {}), 400, 'empty')
  err(await post(TitlesEndpoint.Equip, {id: 'emperor'}), 400, 'empty')
  err(await post(TitlesEndpoint.Equip, {id: 7}), 400, 'empty')
  err(await post(TitlesEndpoint.Equip, {id: 'oracle'}), 403, 'blocked')

  mem.hSet(TK.user('t2_alice'), {'t:oracle': '2|5'})
  const eq = ok(await post<EquipRsp>(TitlesEndpoint.Equip, {id: 'oracle'}))
  assert.equal(eq.equipped, 'oracle')
  assert.equal(mem.hGet(TK.user('t2_alice'), 'eq'), 'oracle')
  assert.equal(mem.ttls.get(TK.user('t2_alice')), userDataTtlSeconds)
  const x = (await state()).extras?.[ID] as TitlesExtras | undefined
  assert.equal(x?.equipped, 'oracle')
  assert.equal((await me()).equipped, 'oracle')

  // Another player cannot see or use alice's title.
  as('t2_bob')
  err(await post(TitlesEndpoint.Equip, {id: 'oracle'}), 403, 'blocked')
  assert.equal((await me()).equipped, null)

  as('t2_alice')
  const off = ok(await post<EquipRsp>(TitlesEndpoint.Equip, {id: null}))
  assert.equal(off.equipped, null)
  assert.equal(mem.hGet(TK.user('t2_alice'), 'eq'), undefined)
})

test('seen clears unlock markers and validates ids', async () => {
  mem.hSet(TK.user('t2_alice'), {
    't:initiate': '1|1',
    'n:initiate': '1',
    't:oracle': '1|2',
    'n:oracle': '1',
  })
  err(await post(TitlesEndpoint.Seen, {}), 400, 'empty')
  err(await post(TitlesEndpoint.Seen, {ids: []}), 400, 'empty')
  err(await post(TitlesEndpoint.Seen, {ids: ['nope']}), 400, 'empty')
  err(
    await post(TitlesEndpoint.Seen, {
      ids: Array(TITLES.length + 1).fill('oracle'),
    }),
    400,
    'empty',
  )
  const r = ok(
    await post<TitlesSeenRsp>(TitlesEndpoint.Seen, {
      ids: ['initiate', 'initiate'],
    }),
  )
  assert.equal(r.cleared, 1)
  const x = (await state()).extras?.[ID] as TitlesExtras | undefined
  assert.deepEqual(
    x?.newly.map(u => u.id),
    ['oracle'],
  )
})

test('writes are rate limited', async () => {
  mem.hSet(TK.user('t2_alice'), {'t:oracle': '1|1'})
  for (let i = 0; i < TITLE_RULES.writesPerMinute; i++) {
    ok(
      await post<EquipRsp>(TitlesEndpoint.Equip, {id: i % 2 ? null : 'oracle'}),
    )
  }
  err(await post(TitlesEndpoint.Equip, {id: 'oracle'}), 429, 'rate_limited')
})

test('a failing finish hook never breaks the core game', async () => {
  const real = redis.hGetAll
  stub(redis, 'hGetAll', async (key: string) => {
    if (key.startsWith('agora:f:titles:')) throw Error('redis down')
    return real.call(redis, key)
  })
  try {
    const end = await play(prologueLabels.slice(0, 1))
    assert.equal(end.state.status, 'lost')
    assert.equal(end.extras?.[ID], undefined)
  } finally {
    Object.defineProperty(redis, 'hGetAll', {
      value: real,
      configurable: true,
      writable: true,
    })
  }
})

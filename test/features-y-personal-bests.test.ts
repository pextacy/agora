// Feature tests: personal-bests. Pure helpers are unit-tested; the route and the finish hook run
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit
// mocks. The module is imported for its side-effect registration.
import '../src/server/features/personal-bests.ts'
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
  scheduler,
  settings,
} from '@devvit/web/server'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  applyGame,
  type GameFacts,
  PBK,
  parseRecord,
  parseRecords,
  recordGame,
} from '../src/server/features/personal-bests.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  beatenText,
  type PbRecords,
  PersonalBestsEndpoint,
  type PersonalBestsFinish,
  type PersonalBestsRsp,
  pbValueText,
} from '../src/shared/features/personal-bests.ts'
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
  stub(
    redis,
    'zRemRangeByRank',
    async (key: string, start: number, stop: number) => {
      const gone = mem.zRange(key, start, stop).map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(redis, 'hKeys', async (key: string) => Object.keys(mem.hGetAll(key)))
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
}

/** Errors logged by this feature (other features' noise is ignored). */
let ourErrors: string[] = []

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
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
  const saved = {error: console.error, log: console.log, warn: console.warn}
  console.error = (...args: unknown[]) => {
    const text = args
      .map(a => (a instanceof Error ? (a.stack ?? a.message) : String(a)))
      .join(' ')
    if (text.startsWith(`feature ${ID} `) || text.startsWith(`${ID}:`)) {
      ourErrors.push(text)
    }
  }
  console.log = () => {}
  console.warn = () => {}
  restore.push(() => Object.assign(console, saved))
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
  ourErrors = []
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

afterEach(() => {
  assert.deepEqual(ourErrors, [], 'no errors logged by the feature')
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
const postOf = (day: number) => `t3_post${day}`

/** Visible labels of the board played on `postDay`, rank order. */
async function labelsOf(postDay: number): Promise<string[]> {
  const board = await getBoard(postDay - 1)
  assert.ok(board, `board for post day ${postDay}`)
  const removed = new Set(board.removed)
  return board.tiles.filter(t => !removed.has(t.key)).map(t => t.label)
}

const MISSES = ['Spaceship', 'Volcano', 'Dinosaur', 'Submarine', 'Zeppelin']

/** Hits the first `hits` tiles then misses `misses` times, finishing the game either way. */
async function play(
  postDay: number,
  hits: number,
  misses = 0,
): Promise<GuessRsp> {
  const labels = await labelsOf(postDay)
  let last: GuessRsp | undefined
  for (const m of MISSES.slice(0, misses)) {
    last = ok(await guess(m))
    if (last.state.status !== 'playing') return last
  }
  for (const l of labels.slice(0, hits)) {
    last = ok(await guess(l))
    if (last.state.status !== 'playing') return last
  }
  for (const m of MISSES) {
    last = ok(await guess(m))
    if (last.state.status !== 'playing') return last
  }
  assert.ok(last && last.state.status !== 'playing', 'game finished')
  return last
}

/** Advances the live day by `n` (seeded boards). */
async function advance(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const out = await rollover(Date.now(), {force: true})
    assert.equal(out.rolled, true)
  }
}

const xOf = <T>(r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as T | undefined

// Keep helpers referenced even when a file does not use them all.
void [userDataTtlSeconds, K, postOf, advance, play, xOf, err, state]

const ID = 'personal-bests'
const me = async () => ok(await get<PersonalBestsRsp>(PersonalBestsEndpoint.Me))

const EMPTY: PbRecords = {
  score: null,
  found: null,
  fewestStrikes: null,
  streak: null,
  perfect: null,
}
const facts = (over: Partial<GameFacts> = {}): GameFacts => ({
  score: 50,
  found: 4,
  winStrikes: null,
  streak: 1,
  bestStreak: 1,
  perfect: false,
  ...over,
})

// ------------------------------------------------------------------ pure helpers

test('parseRecord keeps valid records only', () => {
  assert.equal(parseRecord(null), null)
  assert.equal(parseRecord(''), null)
  assert.equal(parseRecord('{bad'), null)
  assert.equal(parseRecord('null'), null)
  assert.equal(parseRecord(JSON.stringify({value: -1})), null)
  assert.equal(parseRecord(JSON.stringify({value: 'x'})), null)
  assert.deepEqual(parseRecord(JSON.stringify({value: 7.9, day: 3, at: 9})), {
    value: 7,
    day: 3,
    at: 9,
  })
  assert.deepEqual(parseRecord(JSON.stringify({value: 2, day: 0})), {
    value: 2,
    day: null,
    at: null,
  })
  const all = parseRecords({score: JSON.stringify({value: 1, day: 1, at: 1})})
  assert.equal(all.score?.value, 1)
  assert.equal(all.streak, null)
})

test('applyGame: the first game sets records without announcing them', () => {
  const {next, beaten} = applyGame(
    EMPTY,
    facts({winStrikes: 0, perfect: true}),
    4,
    100,
    true,
  )
  assert.deepEqual(beaten, [])
  assert.deepEqual(next.score, {value: 50, day: 4, at: 100})
  assert.deepEqual(next.fewestStrikes, {value: 0, day: 4, at: 100})
  assert.deepEqual(next.perfect, {value: 1, day: 4, at: 100})
  assert.deepEqual(next.streak, {value: 1, day: 4, at: 100})
})

test('applyGame: better beats, ties do not, losses never set strikes', () => {
  const prev = applyGame(EMPTY, facts({winStrikes: 1}), 1, 1, true).next
  const tie = applyGame(prev, facts({winStrikes: 1}), 2, 2, false)
  assert.deepEqual(tie.beaten, [])
  assert.equal(tie.next.score?.day, 1)
  const lost = applyGame(prev, facts({score: 10, found: 1}), 2, 2, false)
  assert.equal(lost.next.fewestStrikes?.value, 1)
  assert.deepEqual(lost.beaten, [])
  const better = applyGame(
    prev,
    facts({score: 80, found: 6, winStrikes: 0, streak: 2, perfect: true}),
    3,
    3,
    false,
  )
  assert.deepEqual(better.beaten, [
    {kind: 'score', value: 80, prev: 50},
    {kind: 'found', value: 6, prev: 4},
    {kind: 'fewestStrikes', value: 0, prev: 1},
    {kind: 'streak', value: 2, prev: 1},
  ])
  // The perfect count grows but is never reported as beaten.
  assert.equal(better.next.perfect?.value, 1)
  const again = applyGame(better.next, facts({perfect: true}), 4, 4, false)
  assert.equal(again.next.perfect?.value, 2)
  assert.equal(again.next.perfect?.day, 4)
})

test('applyGame: a streak from before tracking is kept without a date', () => {
  const {next, beaten} = applyGame(
    EMPTY,
    facts({streak: 2, bestStreak: 9}),
    5,
    5,
    false,
  )
  assert.deepEqual(next.streak, {value: 9, day: null, at: null})
  assert.equal(
    beaten.some(b => b.kind === 'streak'),
    false,
  )
  // A late game (streak 0) never touches the record.
  const late = applyGame(next, facts({streak: 0, bestStreak: 9}), 6, 6, false)
  assert.equal(late.next.streak, next.streak)
})

test('pbValueText / beatenText', () => {
  assert.equal(pbValueText('score', 87), '87 pts')
  assert.equal(pbValueText('found', 1), '1 answer')
  assert.equal(pbValueText('fewestStrikes', 0), '0 strikes')
  assert.equal(pbValueText('streak', 12), '12 days')
  assert.equal(pbValueText('perfect', 3), '3')
  assert.equal(
    beatenText({kind: 'score', value: 87, prev: 74}),
    'Best score: 87 pts (was 74 pts)',
  )
})

test('recordGame: concurrent finishes both land', async () => {
  await Promise.all([
    recordGame('t2_x', facts({score: 30}), 1, 1),
    recordGame('t2_x', facts({score: 60}), 2, 2),
    recordGame('t2_x', facts({score: 45}), 3, 3),
  ])
  const h = mem.hGetAll(PBK.user('t2_x'))
  assert.equal(h.games, '3')
  assert.equal(parseRecord(h.score)?.value, 60)
  assert.equal(mem.ttls.get(PBK.user('t2_x')), userDataTtlSeconds)
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: no records', async () => {
  as(undefined)
  assert.deepEqual(await me(), {signedIn: false})
})

test('finishes set and beat records; the panel lists them with days', async () => {
  const first = xOf<PersonalBestsFinish>(await play(1, 2))
  assert.ok(first)
  assert.deepEqual(first.beaten, [])
  const r1 = await me()
  assert.ok(r1.signedIn)
  assert.equal(r1.games, 1)
  assert.equal(r1.records.found?.value, 2)
  assert.equal(r1.records.found?.day, 1)
  assert.equal(r1.records.fewestStrikes, null)

  await advance(1)
  as('t2_alice', postOf(2))
  const second = xOf<PersonalBestsFinish>(await play(2, 8))
  assert.ok(second)
  const kinds = second.beaten.map(b => b.kind)
  assert.ok(kinds.includes('score'), JSON.stringify(second.beaten))
  assert.ok(kinds.includes('found'))
  assert.ok(kinds.includes('streak'))
  assert.equal(second.records.fewestStrikes?.value, 0)
  assert.equal(second.records.perfect?.value, 1)
  assert.equal(second.records.streak?.value, 2)
  assert.equal(second.records.score?.day, 2)

  // Bob's records are separate.
  as('t2_bob', postOf(2))
  const bob = await me()
  assert.ok(bob.signedIn)
  assert.equal(bob.games, 0)
})

test('the panel route is rate limited', async () => {
  for (let i = 0; i < 30; i++) await me()
  err(await get(PersonalBestsEndpoint.Me), 429, 'rate_limited')
})

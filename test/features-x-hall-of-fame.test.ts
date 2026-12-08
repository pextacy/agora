// Feature tests: hall-of-fame. Pure helpers are unit-tested; routes and hooks are exercised end to
// end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks. The
// feature module is imported for its side-effect registration (the registry index does not list
// it yet). Redis/reddit calls the shared mock lacks are patched locally and restored afterwards.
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
import '../src/server/features/hall-of-fame.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  applyCandidates,
  beats,
  cleanCandidates,
  elapsedMs,
  FK,
  isPerfect,
  MAX_FAST_MS,
  MIN_FAST_MS,
  parseRecords,
  parseStart,
  READS_PER_MINUTE,
  type StoredRecords,
  toRecordViews,
} from '../src/server/features/hall-of-fame.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
} from '../src/shared/api.ts'
import {
  type FameRecordsRsp,
  formatFameDuration,
  formatFameValue,
  HallOfFameEndpoint,
  type HallOfFameFinishExtras,
  isFameCategory,
  isFameFinishExtras,
  speakFameValue,
} from '../src/shared/features/hall-of-fame.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'hall-of-fame'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
/** Usernames getModerators reports as moderators. */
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
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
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
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', () => ({
    all: async () => mods.map(username => ({username})),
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
const records = () => get<FameRecordsRsp | ErrorRsp>(HallOfFameEndpoint.Records)
const reset = (body: unknown) =>
  post<FameRecordsRsp | ErrorRsp>(HallOfFameEndpoint.Reset, body)
const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as HallOfFameFinishExtras | undefined
const rec = (rsp: FameRecordsRsp, cat: string) => {
  const r = rsp.records.find(x => x.category === cat)
  assert.ok(r, cat)
  return r
}

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Finds every tile; `beforeLast` runs before the last guess (e.g. to backdate the start). */
async function playPerfect(beforeLast?: () => void): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const [i, l] of labels.entries()) {
    if (i === labels.length - 1) beforeLast?.()
    last = ok(await guess(l))
    assert.equal(last.result, 'hit', l)
  }
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  return last
}

/** Finds `hits` then misses until the game is lost. */
async function playLose(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const l of hits) last = ok(await guess(l))
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.equal(last.state.status, 'lost')
  return last
}

function backdate(userId: string, ms: number, postDay = 1): void {
  const key = FK.start(postDay, userId)
  const v = mem.get(key)
  assert.ok(v, 'start was stamped')
  mem.set(key, String(Number(v) - ms))
}

// ------------------------------------------------------------------ pure helpers

test('formatFameDuration / formatFameValue / speakFameValue', () => {
  assert.equal(formatFameDuration(8_499), '8.4s')
  assert.equal(formatFameDuration(65_200), '1:05.2')
  assert.equal(formatFameDuration(3_723_000), '1:02:03')
  assert.equal(formatFameDuration(-1), 'No time')
  assert.equal(formatFameDuration(Number.NaN), 'No time')
  assert.equal(formatFameValue('score', 1234), '1,234')
  assert.equal(formatFameValue('fastest', 8_400), '8.4s')
  assert.equal(speakFameValue('score', 1), '1 point')
  assert.equal(speakFameValue('perfect', 2), '2 perfect boards')
  assert.equal(speakFameValue('perfect', 1), '1 perfect board')
  assert.equal(speakFameValue('streak', 5), '5 days')
  assert.equal(speakFameValue('fastest', 65_200), '1 minute 5.2 seconds')
  assert.equal(speakFameValue('fastest', 3_600_000), '1 hour')
  assert.equal(speakFameValue('fastest', -1), 'no time')
})

test('isFameCategory / isFameFinishExtras validate shapes', () => {
  assert.equal(isFameCategory('score'), true)
  assert.equal(isFameCategory('nope'), false)
  assert.equal(isFameCategory(3), false)
  assert.equal(isFameFinishExtras(null), false)
  assert.equal(isFameFinishExtras({newRecords: 'x'}), false)
  assert.equal(
    isFameFinishExtras({newRecords: [{category: 'x', value: 1, display: '1'}]}),
    false,
  )
  assert.equal(
    isFameFinishExtras({
      newRecords: [{category: 'score', value: 1, display: '1', previous: null}],
    }),
    true,
  )
})

test('parseRecords drops garbage and unknown categories', () => {
  assert.deepEqual(parseRecords(undefined), {})
  assert.deepEqual(parseRecords('{{'), {})
  assert.deepEqual(parseRecords('[1]'), {})
  const good = {value: 5, userId: 'u1', username: 'a', day: 2, at: 9}
  const out = parseRecords(
    JSON.stringify({
      score: good,
      streak: {...good, value: -1},
      games: {...good, userId: ''},
      perfect: {...good, username: ''},
      fastest: {...good, day: 1.5},
      bogus: good,
    }),
  )
  assert.deepEqual(out, {score: good, perfect: {...good, username: null}})
})

test('beats: strict, direction-aware', () => {
  assert.equal(beats('score', 5, null), true)
  assert.equal(beats('score', 5, 5), false, 'ties keep the first holder')
  assert.equal(beats('score', 6, 5), true)
  assert.equal(beats('fastest', 4_000, 5_000), true)
  assert.equal(beats('fastest', 6_000, 5_000), false)
  assert.equal(beats('score', Number.NaN, null), false)
  assert.equal(beats('score', -1, null), false)
})

test('cleanCandidates rejects zero, non-finite and out-of-range values', () => {
  assert.deepEqual(
    cleanCandidates({
      score: 0,
      streak: 2.6,
      perfect: Number.NaN,
      games: Number.POSITIVE_INFINITY,
      fastest: MIN_FAST_MS - 1,
    }),
    {streak: 3},
  )
  assert.deepEqual(cleanCandidates({fastest: MAX_FAST_MS + 1}), {})
  assert.deepEqual(cleanCandidates({fastest: 5_000}), {fastest: 5_000})
})

test('applyCandidates announces takeovers, not own counter extensions', () => {
  const who = {userId: 'a', username: 'alice', day: 3, now: 100}
  const first = applyCandidates({}, {score: 50, games: 1, fastest: 9_000}, who)
  assert.deepEqual(
    first.changes.map(c => [c.category, c.announce, c.previous]),
    [
      ['score', true, null],
      ['games', true, null],
      ['fastest', true, null],
    ],
  )
  // Alice extends her own games record: silent. Beats her own score: announced.
  const again = applyCandidates(
    first.next,
    {score: 60, games: 2, fastest: 9_500},
    {...who, day: 4},
  )
  assert.deepEqual(
    again.changes.map(c => [c.category, c.announce]),
    [
      ['score', true],
      ['games', false],
    ],
  )
  assert.equal(again.next.fastest?.value, 9_000, 'slower time ignored')
  // Bob takes the score record from Alice.
  const bob = applyCandidates(
    again.next,
    {score: 61},
    {userId: 'b', username: null, day: 5, now: 200},
  )
  const change = bob.changes[0]
  assert.equal(change?.announce, true)
  assert.equal(change?.previous?.username, 'alice')
  assert.equal(bob.next.score?.username, null, 'never borrows another name')
  // The original document is not mutated.
  assert.equal(again.next.score?.userId, 'a')
})

test('elapsedMs / parseStart / isPerfect', () => {
  assert.equal(elapsedMs(null, 5_000), null)
  assert.equal(elapsedMs(1_000, 1_500), null, 'under the minimum')
  assert.equal(elapsedMs(1_000, 6_000), 5_000)
  assert.equal(elapsedMs(0, MAX_FAST_MS + 1), null)
  assert.equal(parseStart(undefined), null)
  assert.equal(parseStart('abc'), null)
  assert.equal(parseStart('0'), null)
  assert.equal(parseStart('1700000000000'), 1_700_000_000_000)
  const v = (status: GuessView['status'], found: boolean[]) =>
    ({
      status,
      tiles: found.map((f, i) => ({
        rank: i + 1,
        label: 'x',
        share: 1,
        found: f,
      })),
    }) as unknown as GuessView
  assert.equal(isPerfect(v('won', [true, true])), true)
  assert.equal(isPerfect(v('won', [true, false])), false)
  assert.equal(isPerfect(v('lost', [true])), false)
  assert.equal(isPerfect(v('won', [])), false)
})

test('toRecordViews hides user ids and marks mine', () => {
  const r: StoredRecords = {
    score: {value: 42, userId: 'u1', username: 'alice', day: 2, at: 7},
  }
  const views = toRecordViews(r, 'u1')
  assert.equal(views.length, 5)
  assert.deepEqual(views[0], {
    category: 'score',
    value: 42,
    display: '42',
    holder: 'alice',
    day: 2,
    at: 7,
    mine: true,
  })
  assert.equal(views[1]?.holder, null)
  assert.equal(views[1]?.display, 'None')
  assert.ok(!JSON.stringify(views).includes('u1'))
  assert.equal(toRecordViews(r, null)[0]?.mine, false)
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: records are public and empty, me is null', async () => {
  as(undefined)
  const r = ok(await records())
  assert.equal(r.records.length, 5)
  assert.ok(r.records.every(x => x.value === null && !x.mine))
  assert.equal(r.me, null)
  assert.equal(r.canModerate, false)
})

test('a perfect board sets every record and toasts them', async () => {
  const last = await playPerfect(() => backdate('t2_alice', 65_000))
  const x = xOf(last)
  assert.ok(x, 'finish extras announce new records')
  assert.ok(isFameFinishExtras(x))
  const cats = x.newRecords.map(r => r.category)
  assert.deepEqual(cats, ['score', 'streak', 'perfect', 'games', 'fastest'])
  assert.ok(x.newRecords.every(r => r.previous === null))
  const fast = x.newRecords.find(r => r.category === 'fastest')
  assert.ok(fast && fast.value >= 65_000 && fast.value < 75_000)
  assert.equal(
    x.newRecords.find(r => r.category === 'score')?.value,
    last.finalScore ?? last.state.score,
  )

  const r = ok(await records())
  for (const c of cats) {
    const v = rec(r, c)
    assert.equal(v.holder, 'name_t2_alice')
    assert.equal(v.day, 1)
    assert.equal(v.mine, true)
  }
  assert.deepEqual(r.me, {
    games: 1,
    perfect: 1,
    held: ['score', 'streak', 'perfect', 'games', 'fastest'],
  })

  // Retention: per-user data expires; the records document does not.
  assert.equal(mem.ttls.get(FK.user('t2_alice')), userDataTtlSeconds)
  assert.ok(mem.expiresAt.has(FK.counted(1, 't2_alice')))
  assert.equal(mem.expiresAt.has(FK.records), false)
})

test('a lost game counts as played but never as perfect or fastest', async () => {
  const last = await playLose([labels[0] ?? ''])
  const x = xOf(last)
  assert.ok(x)
  assert.deepEqual(
    x.newRecords.map(r => r.category),
    ['score', 'streak', 'games'],
  )
  const r = ok(await records())
  assert.equal(rec(r, 'perfect').value, null)
  assert.equal(rec(r, 'fastest').value, null)
  assert.deepEqual(r.me, {
    games: 1,
    perfect: 0,
    held: ['score', 'streak', 'games'],
  })
})

test('a game lost with no tiles scores 0 and sets no score record', async () => {
  const last = await playLose([])
  const x = xOf(last)
  assert.ok(x)
  assert.ok(!x.newRecords.some(r => r.category === 'score'))
})

test('fastest needs a sane stamped start', async () => {
  // Not backdated: the run is under MIN_FAST_MS, so no fastest record.
  const last = await playPerfect()
  const x = xOf(last)
  assert.ok(x)
  assert.ok(!x.newRecords.some(r => r.category === 'fastest'))
})

test('only counted guesses stamp the start, and the first one wins', async () => {
  ok(await guess('   '))
  assert.equal(mem.get(FK.start(1, 't2_alice')), undefined)
  ok(await guess(JUNK[0] ?? ''))
  const start = mem.get(FK.start(1, 't2_alice'))
  assert.ok(start)
  assert.ok((mem.expiresAt.get(FK.start(1, 't2_alice')) ?? 0) > Date.now())
  ok(await guess(labels[0] ?? ''))
  assert.equal(mem.get(FK.start(1, 't2_alice')), start)
})

test('another player takes a record; ties keep the first holder', async () => {
  await playPerfect(() => backdate('t2_alice', 90_000))
  as('t2_bob')
  const bob = await playPerfect(() => backdate('t2_bob', 30_000))
  const x = xOf(bob)
  assert.ok(x)
  // Same score/streak/perfect/games as Alice: ties do not move; Bob was faster.
  assert.deepEqual(
    x.newRecords.map(r => r.category),
    ['fastest'],
  )
  const prev = x.newRecords[0]?.previous
  assert.equal(prev?.holder, 'name_t2_alice')
  assert.ok(prev && prev.value >= 90_000)

  const r = ok(await records())
  assert.equal(rec(r, 'fastest').holder, 'name_t2_bob')
  assert.equal(rec(r, 'fastest').mine, true)
  assert.equal(rec(r, 'score').holder, 'name_t2_alice')
  assert.equal(rec(r, 'score').mine, false)
  assert.deepEqual(r.me?.held, ['fastest'])
})

test('a finish already counted for the post is never counted twice', async () => {
  // Simulates a replayed finish hook: the NX guard is already set.
  mem.set(FK.counted(1, 't2_alice'), '1')
  const last = await playPerfect(() => backdate('t2_alice', 20_000))
  assert.equal(xOf(last), undefined)
  const r = ok(await records())
  assert.deepEqual(r.me, {games: 0, perfect: 0, held: []})
  assert.ok(r.records.every(x => x.value === null))
  // Guessing after the end is refused by the core and changes nothing.
  err(await guess(labels[0] ?? ''), 409, 'game_over')
})

test('corrupt records document does not break the finish', async () => {
  mem.set(FK.records, '{not json')
  const last = await playLose([labels[0] ?? ''])
  assert.ok(xOf(last), 'records rebuilt from scratch')
  const r = ok(await records())
  assert.equal(rec(r, 'games').holder, 'name_t2_alice')
})

test('reads are rate limited per user', async () => {
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await records())
  err(await records(), 429, 'rate_limited')
  as('t2_bob')
  ok(await records())
})

test('reset: login, validation and moderator checks', async () => {
  await playLose([labels[0] ?? ''])
  as(undefined)
  err(await reset({category: 'score', confirm: true}), 401, 'login_required')
  as('t2_alice')
  err(await reset({category: 'nope', confirm: true}), 400, 'empty')
  err(await reset({category: 'score'}), 400, 'empty')
  err(await reset({category: 'score', confirm: true}), 403, 'blocked')
  assert.equal(rec(ok(await records()), 'score').holder, 'name_t2_alice')
})

test('a moderator resets one record; others stay', async () => {
  await playLose([labels[0] ?? ''])
  mods = ['name_t2_mod']
  as('t2_mod')
  const before = ok(await records())
  assert.equal(before.canModerate, true)
  const after = ok(await reset({category: 'score', confirm: true}))
  assert.equal(rec(after, 'score').value, null)
  assert.equal(rec(after, 'games').holder, 'name_t2_alice')
  // Resetting a vacant record is a harmless no-op.
  const again = ok(await reset({category: 'score', confirm: true}))
  assert.equal(rec(again, 'score').value, null)
  // The next finished game can claim it again.
  as('t2_bob')
  const x = xOf(await playLose([labels[0] ?? '']))
  assert.ok(x?.newRecords.some(r => r.category === 'score'))
})

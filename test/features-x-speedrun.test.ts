// Feature tests: speedrun. Pure helpers are unit-tested; the routes and hooks are exercised end to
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
import '../src/server/features/speedrun.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  addRun,
  elapsedMs,
  emptyRecord,
  isPerfect,
  MAX_RUN_MS,
  parseDayQuery,
  parseRecord,
  parseRun,
  parseStart,
  READS_PER_MINUTE,
  SK,
} from '../src/server/features/speedrun.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  formatSpeedrunTime,
  SPEEDRUN_RECENT_MAX,
  SPEEDRUN_TOP,
  type SpeedrunBoardRsp,
  SpeedrunEndpoint,
  type SpeedrunExtras,
  type SpeedrunMeRsp,
  speakSpeedrunTime,
} from '../src/shared/features/speedrun.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'speedrun'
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
const board = (day?: string) =>
  get<SpeedrunBoardRsp | ErrorRsp>(
    day === undefined
      ? SpeedrunEndpoint.Board
      : `${SpeedrunEndpoint.Board}?day=${encodeURIComponent(day)}`,
  )
const me = () => get<SpeedrunMeRsp | ErrorRsp>(SpeedrunEndpoint.Me)
const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as SpeedrunExtras | undefined

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Finds every tile; `beforeLast` runs after the first guess (e.g. to backdate the start). */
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

/** Moves a player's stored start back by `ms` (simulates a slower run). */
function backdate(userId: string, ms: number, postDay = 1): void {
  const key = SK.start(postDay, userId)
  const v = mem.get(key)
  assert.ok(v, 'start was stamped')
  mem.set(key, String(Number(v) - ms))
}

// ------------------------------------------------------------------ pure helpers

test('formatSpeedrunTime truncates tenths and switches units', () => {
  assert.equal(formatSpeedrunTime(0), '0.0s')
  assert.equal(formatSpeedrunTime(8_499), '8.4s')
  assert.equal(formatSpeedrunTime(59_999), '59.9s')
  assert.equal(formatSpeedrunTime(65_200), '1:05.2')
  assert.equal(formatSpeedrunTime(3_723_000), '1:02:03')
  assert.equal(formatSpeedrunTime(-1), '—')
  assert.equal(formatSpeedrunTime(Number.NaN), '—')
})

test('speakSpeedrunTime reads naturally', () => {
  assert.equal(speakSpeedrunTime(8_400), '8.4 seconds')
  assert.equal(speakSpeedrunTime(65_200), '1 minute 5.2 seconds')
  assert.equal(speakSpeedrunTime(3_723_000), '1 hour 2 minutes 3 seconds')
  assert.equal(speakSpeedrunTime(7_200_000), '2 hours')
  assert.equal(speakSpeedrunTime(-5), 'no time')
})

test('isPerfect needs a win with every tile found', () => {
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
  assert.equal(isPerfect(v('lost', [true, true])), false)
  assert.equal(isPerfect(v('won', [])), false)
})

test('elapsedMs clamps and handles a missing start', () => {
  assert.equal(elapsedMs(1_000, 5_500, 4), 4_500)
  assert.equal(elapsedMs(9_000, 5_000, 4), 0, 'clock skew never goes negative')
  assert.equal(elapsedMs(null, 5_000, 1), 0, 'finished by the first guess')
  assert.equal(elapsedMs(null, 5_000, 0), 0)
  assert.equal(elapsedMs(null, 5_000, 3), null, 'no start, no time')
  assert.equal(elapsedMs(0, MAX_RUN_MS * 3, 2), MAX_RUN_MS)
})

test('parseStart / parseRun / parseRecord survive garbage', () => {
  assert.equal(parseStart(undefined), null)
  assert.equal(parseStart('abc'), null)
  assert.equal(parseStart('-5'), null)
  assert.equal(parseStart('0'), null)
  assert.equal(parseStart('1700000000000'), 1_700_000_000_000)

  assert.equal(parseRun(null), null)
  assert.equal(parseRun('nope'), null)
  assert.equal(parseRun('{"ms":5}'), null)
  assert.deepEqual(parseRun('{"ms":-3,"perfect":true,"at":"x"}'), {
    ms: null,
    perfect: true,
    at: 0,
    newBest: false,
  })
  assert.deepEqual(
    parseRun('{"ms":1.5,"perfect":false,"at":9,"newBest":true}'),
    {
      ms: null,
      perfect: false,
      at: 9,
      newBest: true,
    },
  )

  assert.deepEqual(parseRecord(undefined), emptyRecord())
  assert.deepEqual(parseRecord('{{'), emptyRecord())
  assert.deepEqual(parseRecord('[1]'), {...emptyRecord(), recent: []})
  const r = parseRecord(
    JSON.stringify({
      bestMs: 100,
      bestDay: 'x',
      perfectRuns: -1,
      recent: [{day: 3, ms: 400}, {day: 'a', ms: 1}, null, {day: 2, ms: 500}],
    }),
  )
  assert.equal(r.bestMs, null, 'best needs both fields')
  assert.equal(r.perfectRuns, 2, 'falls back to the recent count')
  assert.deepEqual(r.recent, [
    {day: 3, ms: 400},
    {day: 2, ms: 500},
  ])
})

test('addRun keeps the best, counts each day once and caps recent', () => {
  let rec = emptyRecord()
  let out = addRun(rec, 1, 5_000)
  assert.equal(out.newBest, true)
  rec = out.next
  out = addRun(rec, 2, 7_000)
  assert.equal(out.newBest, false)
  assert.equal(out.next.bestMs, 5_000)
  assert.equal(out.next.bestDay, 1)
  rec = out.next
  out = addRun(rec, 3, 5_000)
  assert.equal(out.newBest, false, 'a tie keeps the earlier best')
  rec = out.next
  out = addRun(rec, 4, 4_000)
  assert.equal(out.newBest, true)
  assert.equal(out.next.bestDay, 4)
  rec = out.next
  const dup = addRun(rec, 4, 1)
  assert.equal(dup.newBest, false)
  assert.equal(dup.next, rec, 'same day is not counted twice')
  for (let d = 5; d < 20; d++) rec = addRun(rec, d, 9_000).next
  assert.equal(rec.recent.length, SPEEDRUN_RECENT_MAX)
  assert.equal(rec.recent[0]?.day, 19, 'newest first')
  assert.equal(rec.perfectRuns, 19)
})

test('parseDayQuery validates the day', () => {
  assert.equal(parseDayQuery(null, 3, 5), 3)
  assert.equal(parseDayQuery('', 3, 5), 3)
  assert.equal(parseDayQuery('5', 3, 5), 5)
  for (const bad of ['0', '6', '-1', '1.5', 'abc', '1e3', '9999999999']) {
    assert.throws(() => parseDayQuery(bad, 3, 5), FeatureError, bad)
  }
})

// ------------------------------------------------------------------ routes + hooks

test('logged out: no extras, me is 401, board is public', async () => {
  as(undefined)
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
  err(await me(), 401, 'login_required')
  const b = ok(await board())
  assert.deepEqual(b, {day: 1, players: 0, entries: [], me: null})
})

test('state goes idle -> running; only counted guesses start the clock', async () => {
  let x = xOf(await state())
  assert.ok(x)
  assert.equal(x.status, 'idle')
  assert.equal(x.best, null)
  assert.deepEqual(x.top, [])

  // An invalid guess does not start the clock.
  ok(await guess('   '))
  assert.equal(mem.get(SK.start(1, 't2_alice')), undefined)
  assert.equal(xOf(await state())?.status, 'idle')

  const g = ok(await guess(JUNK[0] ?? ''))
  assert.equal(g.result, 'miss')
  assert.equal(xOf(g), undefined, 'nothing sent mid-game')
  const start = mem.get(SK.start(1, 't2_alice'))
  assert.ok(start)
  assert.ok((mem.expiresAt.get(SK.start(1, 't2_alice')) ?? 0) > Date.now())
  x = xOf(await state())
  assert.equal(x?.status, 'running')

  // Later guesses (and repeats) never move the start.
  ok(await guess(JUNK[0] ?? ''))
  ok(await guess(labels[0] ?? ''))
  assert.equal(mem.get(SK.start(1, 't2_alice')), start)
})

test('a perfect board is timed, ranked and becomes the personal best', async () => {
  const last = await playPerfect(() => backdate('t2_alice', 65_000))
  const x = xOf(last)
  assert.ok(x, 'finish extras carry the speedrun card')
  assert.equal(x.status, 'done')
  assert.equal(x.day, 1)
  assert.ok(x.run)
  assert.equal(x.run.perfect, true)
  assert.equal(x.run.rank, 1)
  assert.ok(x.run.ms !== null && x.run.ms >= 65_000 && x.run.ms < 75_000)
  assert.equal(x.newBest, true)
  assert.equal(x.players, 1)
  assert.deepEqual(x.top, [
    {rank: 1, username: 'name_t2_alice', ms: x.run.ms, me: true},
  ])
  assert.deepEqual(x.best, {ms: x.run.ms, day: 1})

  // Retention: every per-user key has a TTL.
  for (const k of [
    SK.run(1, 't2_alice'),
    SK.board(1),
    SK.names(1),
    SK.record('t2_alice'),
  ]) {
    assert.ok(mem.expiresAt.has(k), `${k} expires`)
  }
  assert.equal(mem.ttls.get(SK.board(1)), userDataTtlSeconds)

  // State after the finish shows the same card.
  const s = xOf(await state())
  assert.deepEqual(s, x)

  const m = ok(await me())
  assert.deepEqual(m, {
    best: {ms: x.run.ms, day: 1},
    perfectRuns: 1,
    recent: [{day: 1, ms: x.run.ms}],
  })
})

test('a lost game shows its time but is not ranked', async () => {
  const last = await playLose([labels[0] ?? '', labels[1] ?? ''])
  const x = xOf(last)
  assert.ok(x)
  assert.equal(x.status, 'done')
  assert.ok(x.run)
  assert.equal(x.run.perfect, false)
  assert.equal(x.run.rank, null)
  assert.equal(typeof x.run.ms, 'number')
  assert.equal(x.newBest, false)
  assert.equal(x.players, 0)
  assert.equal(mem.zCard(SK.board(1)), 0)
  assert.equal(mem.get(SK.record('t2_alice')), undefined)
  const m = ok(await me())
  assert.deepEqual(m, {best: null, perfectRuns: 0, recent: []})
})

test('leaderboard orders fastest first with ranks for each player', async () => {
  await playPerfect(() => backdate('t2_alice', 90_000))
  as('t2_bob')
  await playPerfect(() => backdate('t2_bob', 30_000))
  as('t2_carol')
  await playLose([labels[0] ?? ''])
  as('t2_dave')
  const last = await playPerfect(() => backdate('t2_dave', 60_000))
  const x = xOf(last)
  assert.ok(x)
  assert.equal(x.run?.rank, 2)
  assert.equal(x.players, 3)
  assert.deepEqual(
    x.top.map(e => [e.rank, e.username, e.me]),
    [
      [1, 'name_t2_bob', false],
      [2, 'name_t2_dave', true],
      [3, 'name_t2_alice', false],
    ],
  )

  // Board route, viewed by alice (3rd) and logged out.
  as('t2_alice')
  const b = ok(await board())
  assert.equal(b.players, 3)
  assert.equal(b.entries.length, 3)
  assert.equal(b.me?.rank, 3)
  assert.equal(b.entries[2]?.me, true)
  as(undefined)
  const pub = ok(await board('1'))
  assert.equal(pub.me, null)
  assert.ok(pub.entries.every(e => !e.me))
  // Carol (not perfect) sees the top but has no rank.
  as('t2_carol')
  const c = ok(await board())
  assert.equal(c.me, null)
  const cx = xOf(await state())
  assert.equal(cx?.run?.rank, null)
  assert.equal(cx?.top.length, 3)
})

test('top list is capped at SPEEDRUN_TOP', async () => {
  for (let i = 0; i < SPEEDRUN_TOP + 2; i++) {
    mem.zAdd(SK.board(1), {member: `t2_p${i}`, score: 1_000 * (i + 1)})
    mem.hSet(SK.names(1), {[`t2_p${i}`]: `p${i}`})
  }
  const b = ok(await board())
  assert.equal(b.players, SPEEDRUN_TOP + 2)
  assert.equal(b.entries.length, SPEEDRUN_TOP)
  assert.equal(b.entries[0]?.username, 'p0')
  assert.equal(b.me, null)
  // A finisher outside the top 10 still gets their rank.
  const last = await playPerfect()
  const x = xOf(last)
  assert.equal(x?.top.length, SPEEDRUN_TOP)
  assert.equal(typeof x?.run?.rank, 'number')
})

test('missing names show as [deleted]', async () => {
  mem.zAdd(SK.board(1), {member: 't2_gone', score: 1234})
  const b = ok(await board())
  assert.equal(b.entries[0]?.username, '[deleted]')
})

test('board day query is validated', async () => {
  err(await board('abc'), 400, 'empty')
  err(await board('0'), 404, 'not_found')
  err(await board('2'), 404, 'not_found')
  ok(await board('1'))
})

test('a slower later run does not replace the personal best', async () => {
  // Earlier best from day 0 on record (would be an older post).
  mem.set(
    SK.record('t2_alice'),
    JSON.stringify({
      bestMs: 1_000,
      bestDay: 0,
      perfectRuns: 1,
      recent: [{day: 0, ms: 1_000}],
    }),
  )
  const last = await playPerfect(() => backdate('t2_alice', 20_000))
  const x = xOf(last)
  assert.equal(x?.newBest, false)
  assert.deepEqual(x?.best, {ms: 1_000, day: 0})
  const m = ok(await me())
  assert.equal(m.perfectRuns, 2)
  assert.equal(m.recent[0]?.day, 1)
})

test('a perfect run with no recorded start is not timed or ranked', async () => {
  const last = await playPerfect(() => {
    mem.del(SK.start(1, 't2_alice'))
  })
  const x = xOf(last)
  assert.ok(x?.run)
  assert.equal(x.run.perfect, true)
  assert.equal(x.run.ms, null)
  assert.equal(x.run.rank, null)
  assert.equal(x.players, 0)
})

test('duplicate finish data is reported, not re-recorded', async () => {
  await playPerfect(() => backdate('t2_alice', 10_000))
  const before = mem.get(SK.record('t2_alice'))
  // Guessing after the game is over is rejected and records nothing new.
  const r = await guess(labels[0] ?? '')
  assert.equal(r.status, 409)
  assert.equal(mem.get(SK.record('t2_alice')), before)
  assert.equal(mem.zCard(SK.board(1)), 1)
})

test('reads are rate limited per user', async () => {
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await me())
  err(await me(), 429, 'rate_limited')
  err(await board(), 429, 'rate_limited')
  // Another user is unaffected; logged-out reads are not counted.
  as('t2_bob')
  ok(await me())
  as(undefined)
  ok(await board())
})

test('a broken record never breaks the finish', async () => {
  mem.set(SK.record('t2_alice'), '{not json')
  const last = await playPerfect()
  assert.equal(last.state.status, 'won')
  const x = xOf(last)
  assert.equal(x?.newBest, true)
  assert.equal(parseRecord(mem.get(SK.record('t2_alice'))).perfectRuns, 1)
})

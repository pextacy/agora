// Feature "teams" (weekly Greek tribes): pure helpers unit-tested, then the state extras, finish
// credit and standings route exercised end to end through the real router (src/server/server.ts)
// with the in-memory Redis/Reddit mocks. The feature registry index does not import this module
// yet, so it is imported here for its side-effect registration. Redis commands the shared mock
// lacks (zIncrBy) and the platform calls other features make are patched locally.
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
import {getBoard} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildExtras,
  CREDIT_GRACE_DAYS,
  creditFinish,
  isCreditable,
  MAX_POINTS_PER_GAME,
  pointsForScore,
  readLastWeek,
  readStandings,
  TK,
  TOP_PER_TEAM,
} from '../src/server/features/teams.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  applyFinish,
  fnv1a,
  isoWeekId,
  isoWeekStart,
  isTeamId,
  isWeekId,
  ordinal,
  rankStandings,
  TEAM_IDS,
  TEAMS,
  type TeamId,
  TeamsEndpoint,
  type TeamsExtras,
  type TeamsFinishExtras,
  type TeamsStandingsRsp,
  teamFor,
  timeLeft,
  WEEK_MS,
  weekLabel,
} from '../src/shared/features/teams.ts'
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

const DAY = 24 * 60 * 60 * 1000
/** Wednesday 2026-12-09 12:00 UTC (ISO week 2026-W50). */
const WED = Date.UTC(2026, 11, 9, 12)
/**
 * Wednesday 12:00 UTC of the week the suite runs in. Stored data gets real TTLs, so tests that
 * write through Redis must use a date near now, not a fixed one that slides into the past.
 */
const LIVE_WED = (() => {
  const d = new Date()
  const sinceMonday = (d.getUTCDay() + 6) % 7
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() - sinceMonday + 2,
    12,
  )
})()

// ------------------------------------------------------------------ local patches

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

function patchRedisExtras(m: MemoryRedis): () => void {
  return patchObj(redis, {
    zIncrBy: async (key: string, member: string, value: number) => {
      const next = (m.zScore(key, member) ?? 0) + value
      m.zAdd(key, {member, score: next})
      return next
    },
    zRemRangeByRank: async (key: string, start: number, stop: number) =>
      m.zRem(
        key,
        m.zRange(key, start, stop).map(x => x.member),
      ),
    hKeys: async (key: string) => Object.keys(m.hGetAll(key)),
    hMGet: async (key: string, fields: string[]) =>
      fields.map(f => m.hGet(key, f) ?? null),
  })
}

/** Platform calls other features make during the same requests: harmless stubs. */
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

/** Errors logged by this feature (other features' noise is ignored). */
let ourErrors: string[] = []
function captureConsole(): () => void {
  const saved = {error: console.error, log: console.log, warn: console.warn}
  const record = (...args: unknown[]) => {
    const text = args
      .map(a => (a instanceof Error ? (a.stack ?? a.message) : String(a)))
      .join(' ')
    if (/^(teams:|feature teams )/.test(text)) ourErrors.push(text)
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
  ourErrors = []
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice')
})

afterEach(() => {
  assert.deepEqual(ourErrors, [], 'teams logged failures')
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

const state = async () => ok(await get<StateRsp>(Endpoint.State))
const standings = () =>
  get<TeamsStandingsRsp | ErrorRsp>(TeamsEndpoint.Standings)
const guess = async (g: string) =>
  ok(await post<GuessRsp>(Endpoint.Guess, {guess: g}))

function teamsOf(s: StateRsp): TeamsExtras {
  const v = s.extras?.teams
  assert.ok(v, 'extras.teams present')
  return v as TeamsExtras
}

/** Hits every tile of post day 1's board; returns the finishing response. */
async function winAll(): Promise<GuessRsp> {
  const board = await getBoard(0)
  assert.ok(board)
  const removed = new Set(board.removed)
  let last: GuessRsp | undefined
  for (const t of board.tiles) {
    if (!removed.has(t.key)) last = await guess(t.label)
  }
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  return last
}

/** A user id that hashes into `team` for `week`. */
function userIn(team: TeamId, week: string, prefix = 't2_u'): string {
  for (let i = 0; i < 10_000; i++) {
    const id = `${prefix}${i}`
    if (teamFor(id, week) === team) return id
  }
  throw Error(`no user for ${team}`)
}

// ------------------------------------------------------------------ pure helpers

test('isoWeekId / isoWeekStart / weekLabel follow ISO-8601 in UTC', () => {
  assert.equal(isoWeekId(WED), '2026-W50')
  assert.equal(isoWeekStart(WED), Date.UTC(2026, 11, 7))
  assert.equal(weekLabel(WED), 'Dec 7 – Dec 13')
  // Sunday late night is still the same week; Monday 00:00 starts the next.
  assert.equal(isoWeekId(Date.UTC(2026, 11, 13, 23, 59)), '2026-W50')
  assert.equal(isoWeekId(Date.UTC(2026, 11, 14)), '2026-W51')
  // Year boundaries: 2021-01-03 belongs to 2020-W53, 2024-12-30 to 2025-W01.
  assert.equal(isoWeekId(Date.UTC(2021, 0, 3)), '2020-W53')
  assert.equal(isoWeekId(Date.UTC(2024, 11, 30)), '2025-W01')
  assert.equal(weekLabel(Date.UTC(2024, 11, 30)), 'Dec 30 – Jan 5')
})

test('isWeekId / isTeamId validate', () => {
  assert.ok(isWeekId('2026-W01'))
  assert.ok(isWeekId('2020-W53'))
  for (const bad of ['2026-W00', '2026-W54', '2026W10', '', 5, null]) {
    assert.equal(isWeekId(bad), false, String(bad))
  }
  for (const t of TEAM_IDS) assert.ok(isTeamId(t))
  assert.equal(isTeamId('zeus'), false)
  assert.equal(isTeamId(undefined), false)
})

test('fnv1a matches reference vectors', () => {
  assert.equal(fnv1a(''), 0x811c9dc5)
  assert.equal(fnv1a('a'), 0xe40c292c)
  assert.equal(fnv1a('foobar'), 0xbf9cf968)
})

test('teamFor is deterministic, balanced and reshuffles weekly', () => {
  assert.equal(teamFor('t2_alice', '2026-W50'), teamFor('t2_alice', '2026-W50'))
  const counts: Record<string, number> = {}
  let moved = 0
  const n = 8000
  for (let i = 0; i < n; i++) {
    const id = `t2_${i.toString(36)}`
    const a = teamFor(id, '2026-W50')
    assert.ok(isTeamId(a))
    counts[a] = (counts[a] ?? 0) + 1
    if (teamFor(id, '2026-W51') !== a) moved++
  }
  for (const t of TEAM_IDS) {
    const share = (counts[t] ?? 0) / n
    assert.ok(share > 0.22 && share < 0.28, `${t} share ${share}`)
  }
  // Roughly three quarters of players land in a different tribe next week.
  assert.ok(moved / n > 0.65 && moved / n < 0.85, `moved ${moved / n}`)
})

test('rankStandings sorts best first and shares ranks on ties', () => {
  const r = rankStandings([
    {team: 'athena', points: 10, players: 1},
    {team: 'ares', points: 30, players: 2},
    {team: 'apollo', points: 10, players: 3},
    {team: 'poseidon', points: 0, players: 0},
  ])
  assert.deepEqual(
    r.map(x => [x.team, x.rank]),
    [
      ['ares', 1],
      ['athena', 2],
      ['apollo', 2],
      ['poseidon', 4],
    ],
  )
})

test('ordinal', () => {
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal), [
    '1st',
    '2nd',
    '3rd',
    '4th',
    '11th',
    '12th',
    '13th',
    '21st',
    '22nd',
    '101st',
    '111th',
  ])
})

test('pointsForScore clamps and rounds; isCreditable bounds the window', () => {
  assert.equal(pointsForScore(41.6), 42)
  assert.equal(pointsForScore(-5), 0)
  assert.equal(pointsForScore(Number.NaN), 0)
  assert.equal(pointsForScore(Number.POSITIVE_INFINITY), 0)
  assert.equal(pointsForScore(1e9), MAX_POINTS_PER_GAME)
  assert.ok(isCreditable(5, 5))
  assert.ok(isCreditable(5 - CREDIT_GRACE_DAYS, 5))
  assert.equal(isCreditable(5 - CREDIT_GRACE_DAYS - 1, 5), false)
  assert.equal(isCreditable(6, 5), false)
  assert.equal(isCreditable(1.5, 2), false)
})

test('timeLeft formats the time until the week closes', () => {
  assert.equal(timeLeft(30_000), '<1m')
  assert.equal(timeLeft(Number.NaN), '<1m')
  assert.equal(timeLeft(5 * 60_000), '5m')
  assert.equal(timeLeft(2 * 3_600_000 + 7 * 60_000), '2h 7m')
  assert.equal(timeLeft(3 * DAY + 4 * 3_600_000 + 59_000), '3d 4h')
})

test('applyFinish updates the cached standings and your totals', () => {
  const x: TeamsExtras = {
    week: '2026-W50',
    label: 'Dec 7 – Dec 13',
    endsAt: 0,
    you: {team: 'ares', points: 0, games: 0},
    standings: rankStandings([
      {team: 'athena', points: 30, players: 2},
      {team: 'ares', points: 10, players: 1},
      {team: 'apollo', points: 0, players: 0},
      {team: 'poseidon', points: 0, players: 0},
    ]),
    lastWeek: null,
  }
  const fin: TeamsFinishExtras = {
    team: 'ares',
    week: '2026-W50',
    added: 25,
    skipped: null,
    teamPoints: 35,
    yourPoints: 25,
  }
  const y = applyFinish(x, fin)
  assert.deepEqual(y.you, {team: 'ares', points: 25, games: 1})
  assert.deepEqual(y.standings[0], {
    team: 'ares',
    rank: 1,
    points: 35,
    players: 2,
  })
  // Another week or a zero credit leaves the cache alone.
  assert.equal(applyFinish(x, {...fin, week: '2026-W51'}), x)
  assert.equal(applyFinish(x, {...fin, added: 0, skipped: 'duplicate'}), x)
  // A second game does not add another player.
  const z = applyFinish(y, {...fin, teamPoints: 50, yourPoints: 40})
  assert.equal(z.standings[0]?.players, 2)
  assert.equal(z.you?.games, 2)
})

test('every tribe has display info', () => {
  for (const t of TEAM_IDS) {
    assert.equal(TEAMS[t].id, t)
    assert.ok(TEAMS[t].name && TEAMS[t].icon && TEAMS[t].members)
  }
})

// ------------------------------------------------------------------ server helpers

test('creditFinish adds the score once per post and counts distinct players', async () => {
  const week = isoWeekId(LIVE_WED)
  const a = userIn('athena', week, 't2_a')
  const base = {currentDay: 5, username: 'alice'}
  const r1 = await creditFinish(
    {...base, userId: a, postDay: 5, score: 40},
    LIVE_WED,
  )
  assert.deepEqual(r1, {
    team: 'athena',
    week,
    added: 40,
    skipped: null,
    teamPoints: 40,
    yourPoints: 40,
  })
  // Same post again (double finish): nothing added.
  const dup = await creditFinish(
    {...base, userId: a, postDay: 5, score: 40},
    LIVE_WED,
  )
  assert.equal(dup.added, 0)
  assert.equal(dup.skipped, 'duplicate')
  assert.equal(dup.teamPoints, 40)
  // Yesterday's post still counts; an older one does not.
  const r2 = await creditFinish(
    {...base, userId: a, postDay: 4, score: 12.4},
    LIVE_WED,
  )
  assert.equal(r2.added, 12)
  assert.equal(r2.teamPoints, 52)
  assert.equal(r2.yourPoints, 52)
  const old = await creditFinish(
    {...base, userId: a, postDay: 2, score: 99},
    LIVE_WED,
  )
  assert.equal(old.skipped, 'old_post')
  assert.equal(old.teamPoints, 52)
  // A second Athena player.
  const a2 = userIn('athena', week, 't2_b')
  await creditFinish(
    {...base, userId: a2, username: null, postDay: 5, score: 0},
    LIVE_WED,
  )
  const s = await readStandings(week)
  const athena = s.find(x => x.team === 'athena')
  assert.deepEqual(athena, {team: 'athena', rank: 1, points: 52, players: 2})
  assert.equal(s.length, 4)
  // TTLs: aggregate totals keep 8 weeks, per-user data stays within the user-data limit.
  assert.equal(mem.ttls.get(TK.points(week)), 8 * 7 * 24 * 60 * 60)
  for (const k of [TK.top(week, 'athena'), TK.games(week), TK.names(week)]) {
    const ttl = mem.ttls.get(k)
    assert.ok(ttl !== undefined && ttl <= userDataTtlSeconds, k)
  }
  assert.ok(mem.expiresAt.has(TK.credited(5, a)))
  const you = (await buildExtras(a, LIVE_WED)).you
  assert.deepEqual(you, {team: 'athena', points: 52, games: 2})
})

test('creditFinish uses the week of the finish time', async () => {
  const sunday = Date.UTC(2026, 11, 13, 23, 30)
  const monday = Date.UTC(2026, 11, 14, 0, 30)
  const u = 't2_weekly'
  const r1 = await creditFinish(
    {userId: u, username: 'w', postDay: 7, currentDay: 7, score: 10},
    sunday,
  )
  const r2 = await creditFinish(
    {userId: u, username: 'w', postDay: 8, currentDay: 8, score: 20},
    monday,
  )
  assert.equal(r1.week, '2026-W50')
  assert.equal(r2.week, '2026-W51')
  assert.equal(r1.team, teamFor(u, '2026-W50'))
  assert.equal(r2.team, teamFor(u, '2026-W51'))
  assert.equal(r2.yourPoints, 20)
})

test('readLastWeek reports the previous week winner, with ties and empty weeks', async () => {
  assert.equal(await readLastWeek(LIVE_WED), null)
  const prev = isoWeekId(LIVE_WED - WEEK_MS)
  mem.zAdd(
    TK.points(prev),
    {member: 'apollo', score: 90},
    {member: 'ares', score: 50},
  )
  mem.zAdd(
    TK.players(prev),
    {member: 'apollo', score: 3},
    {member: 'ares', score: 2},
  )
  let lw = await readLastWeek(LIVE_WED)
  assert.deepEqual(lw, {
    week: prev,
    label: weekLabel(LIVE_WED - WEEK_MS),
    winners: ['apollo'],
    points: 90,
  })
  mem.zAdd(TK.points(prev), {member: 'poseidon', score: 90})
  lw = await readLastWeek(LIVE_WED)
  assert.deepEqual(lw?.winners, ['apollo', 'poseidon'])
  // Players but no points: reported, with no winner.
  mem.reset()
  mem.zAdd(TK.players(prev), {member: 'ares', score: 1})
  lw = await readLastWeek(LIVE_WED)
  assert.deepEqual(lw?.winners, [])
  assert.equal(lw?.points, 0)
})

test('readStandings ignores junk members and negative scores', async () => {
  const week = isoWeekId(LIVE_WED)
  mem.zAdd(
    TK.points(week),
    {member: 'zeus', score: 500},
    {member: 'ares', score: -4},
    {member: 'athena', score: 7},
  )
  const s = await readStandings(week)
  assert.deepEqual(
    s.map(x => [x.team, x.points]),
    [
      ['athena', 7],
      ['ares', 0],
      ['apollo', 0],
      ['poseidon', 0],
    ],
  )
})

// ------------------------------------------------------------------ end to end

test('state extras show the tribe, standings and week window', async () => {
  const now = Date.now()
  const x = teamsOf(await state())
  assert.equal(x.week, isoWeekId(now))
  assert.equal(x.endsAt, isoWeekStart(now) + WEEK_MS)
  assert.ok(x.endsAt > now)
  assert.deepEqual(x.you, {
    team: teamFor('t2_alice', x.week),
    points: 0,
    games: 0,
  })
  assert.equal(x.standings.length, 4)
  assert.ok(x.standings.every(s => s.points === 0 && s.rank === 1))
  assert.equal(x.lastWeek, null)
})

test('logged-out state has standings but no tribe', async () => {
  as(undefined)
  const x = teamsOf(await state())
  assert.equal(x.you, null)
  assert.equal(x.standings.length, 4)
})

test('finishing a game adds the final score to the tribe', async () => {
  const before = Date.now()
  const last = await winAll()
  const fin = last.extras?.teams as TeamsFinishExtras | undefined
  assert.ok(fin, 'finish extras present')
  const week = isoWeekId(before)
  assert.equal(fin.week, week)
  assert.equal(fin.team, teamFor('t2_alice', week))
  assert.equal(fin.skipped, null)
  assert.equal(fin.added, last.finalScore)
  assert.ok(fin.added > 0)
  assert.equal(fin.teamPoints, fin.added)
  assert.equal(fin.yourPoints, fin.added)

  const x = teamsOf(await state())
  assert.deepEqual(x.you, {team: fin.team, points: fin.added, games: 1})
  const mine = x.standings[0]
  assert.equal(mine?.team, fin.team)
  assert.equal(mine?.points, fin.added)
  assert.equal(mine?.players, 1)

  // A second player in another tribe (or the same one) also counts.
  as('t2_bob')
  const bob = (await winAll()).extras?.teams as TeamsFinishExtras
  assert.equal(bob.team, teamFor('t2_bob', week))
  const r = ok(await standings())
  const total = r.standings.reduce((a, s) => a + s.points, 0)
  assert.equal(total, fin.added + bob.added)
  const players = r.standings.reduce((a, s) => a + s.players, 0)
  assert.equal(players, 2)
  assert.deepEqual(r.top[fin.team][0]?.username !== undefined, true)
  const names = TEAM_IDS.flatMap(t => r.top[t].map(c => c.username))
  assert.ok(names.includes('name_t2_alice'))
  assert.ok(names.includes('name_t2_bob'))
  // Bob's view shows his own tribe.
  assert.equal(r.you?.team, bob.team)
})

test('standings route lists at most TOP_PER_TEAM contributors per tribe, best first', async () => {
  const week = isoWeekId(Date.now())
  for (let i = 0; i < 5; i++) {
    mem.zAdd(TK.top(week, 'ares'), {member: `t2_x${i}`, score: 10 * (i + 1)})
    mem.hSet(TK.names(week), {[`t2_x${i}`]: `spear${i}`})
  }
  mem.zAdd(TK.top(week, 'ares'), {member: 't2_zero', score: 0})
  const r = ok(await standings())
  assert.deepEqual(r.top.ares, [
    {username: 'spear4', points: 50},
    {username: 'spear3', points: 40},
    {username: 'spear2', points: 30},
  ])
  assert.equal(r.top.ares.length, TOP_PER_TEAM)
  assert.deepEqual(r.top.athena, [])
})

test('standings route works logged out and rate-limits logged-in reads', async () => {
  as(undefined)
  const anon = ok(await standings())
  assert.equal(anon.you, null)
  as('t2_reader')
  let last = await standings()
  for (let i = 0; i < 30; i++) last = await standings()
  assert.equal(last.status, 429)
  assert.equal((last.body as ErrorRsp).code, 'rate_limited')
})

test('standings route rejects POST', async () => {
  const r = await post<ErrorRsp>(TeamsEndpoint.Standings, {})
  assert.notEqual(r.status, 200)
})

test('a redis failure in the finish hook never breaks the game', async () => {
  const undo = patchObj(redis, {
    zIncrBy: async () => {
      throw Error('boom')
    },
  })
  try {
    const last = await winAll()
    assert.equal(last.state.status, 'won')
    assert.equal(last.extras?.teams, undefined)
  } finally {
    undo()
  }
  assert.equal(ourErrors.length, 1)
  assert.match(ourErrors[0] ?? '', /teams: crediting/)
  ourErrors = []
})

test('last week winner appears in state extras', async () => {
  const now = Date.now()
  const prev = isoWeekId(isoWeekStart(now) - DAY)
  mem.zAdd(TK.points(prev), {member: 'poseidon', score: 321})
  mem.zAdd(TK.players(prev), {member: 'poseidon', score: 4})
  const x = teamsOf(await state())
  assert.equal(x.lastWeek?.week, prev)
  assert.deepEqual(x.lastWeek?.winners, ['poseidon'])
  assert.equal(x.lastWeek?.points, 321)
})

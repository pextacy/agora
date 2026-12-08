// Feature test: seasons. Pure month/countdown helpers, archive parsing, crediting, crowning and
// pruning, then the finish hook, state extras, the board route and the real rollover end to end
// through the router with the in-memory Redis/Reddit mocks. Reddit/realtime/settings/scheduler
// calls other features might make are stubbed locally.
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
import '../src/server/features/seasons.ts'
import {
  CREDIT_GRACE_DAYS,
  creditSeason,
  crownSeason,
  parseChampion,
  pruneLapsed,
  SEASON_KEEP_MS,
  SK,
  seasonBoard,
  seasonRollover,
  seasonTtlSeconds,
  sortChampions,
} from '../src/server/features/seasons.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  describeSeasonCountdown,
  formatSeasonCountdown,
  isSeasonId,
  prevSeasonId,
  SEASON_ARCHIVE_MAX,
  SEASON_TOP,
  type SeasonBoardRsp,
  type SeasonChampion,
  type SeasonFinishExtras,
  type SeasonStateExtras,
  SeasonsEndpoint,
  seasonEnd,
  seasonIdOf,
  seasonInfo,
  seasonLabel,
  seasonStart,
} from '../src/shared/features/seasons.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'seasons'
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
  // Commands the shared mock lacks.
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

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const boardRoute = async () =>
  ok(await get<SeasonBoardRsp>(SeasonsEndpoint.Board))

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

/** Plays `hits` then misses until the game ends; returns the finishing response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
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

/** Seeds a player's season totals directly. */
function seed(
  season: string,
  userId: string,
  points: number,
  games = 1,
  seenAt = Date.now(),
) {
  mem.zAdd(SK.points(season), {member: userId, score: points})
  mem.zAdd(SK.games(season), {member: userId, score: games})
  mem.zAdd(SK.seen(season), {member: userId, score: seenAt})
  mem.hSet(SK.names(season), {[userId]: `name_${userId}`})
}

const DEC = Date.UTC(2026, 11, 15, 12)

// ================================================================== pure helpers

test('season ids, bounds and labels follow the UTC calendar month', () => {
  assert.equal(seasonIdOf(DEC), '2026-12')
  assert.equal(seasonIdOf(Date.UTC(2027, 0, 1, 0, 0, 0)), '2027-01')
  assert.equal(seasonIdOf(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), '2026-12')
  assert.equal(seasonIdOf(Number.NaN), '1970-01')
  assert.equal(seasonStart('2026-12'), Date.UTC(2026, 11, 1))
  assert.equal(seasonEnd('2026-12'), Date.UTC(2027, 0, 1))
  assert.equal(seasonEnd('2024-02') - seasonStart('2024-02'), 29 * 86_400_000)
  assert.ok(Number.isNaN(seasonStart('2026-13')))
  assert.ok(Number.isNaN(seasonEnd('nope')))
  assert.equal(seasonLabel('2026-12'), 'December 2026')
  assert.equal(seasonLabel('bad'), 'bad')
  assert.equal(prevSeasonId('2027-01'), '2026-12')
  assert.equal(prevSeasonId('2026-07'), '2026-06')
  assert.equal(isSeasonId('2026-00'), false)
  assert.equal(isSeasonId('2026-1'), false)
  assert.equal(isSeasonId(202612), false)
  const info = seasonInfo(DEC)
  assert.deepEqual(info, {
    id: '2026-12',
    label: 'December 2026',
    startsAt: Date.UTC(2026, 11, 1),
    endsAt: Date.UTC(2027, 0, 1),
  })
})

test('countdown formatting, visual and spoken', () => {
  const m = 60_000
  assert.equal(formatSeasonCountdown(0), '<1m')
  assert.equal(formatSeasonCountdown(-5), '<1m')
  assert.equal(formatSeasonCountdown(Number.NaN), '<1m')
  assert.equal(formatSeasonCountdown(12 * m), '12m')
  assert.equal(formatSeasonCountdown(5 * 60 * m + 20 * m), '5h 20m')
  assert.equal(formatSeasonCountdown((12 * 24 + 4) * 60 * m + 59 * m), '12d 4h')
  assert.equal(describeSeasonCountdown(30_000), 'less than a minute')
  assert.equal(describeSeasonCountdown(1 * m), '1 minute')
  assert.equal(describeSeasonCountdown(61 * m), '1 hour 1 minute')
  assert.equal(describeSeasonCountdown((2 * 24 + 1) * 60 * m), '2 days 1 hour')
})

test('seasonTtlSeconds counts to the month end plus the keep margin', () => {
  const ttl = seasonTtlSeconds('2026-12', DEC)
  assert.equal(ttl, (Date.UTC(2027, 0, 1) + SEASON_KEEP_MS - DEC) / 1000)
  assert.equal(seasonTtlSeconds('2020-01', DEC), 60, 'never below a minute')
})

test('parseChampion and sortChampions tolerate bad stored data', () => {
  assert.equal(parseChampion(undefined), null)
  assert.equal(parseChampion('not json'), null)
  assert.equal(parseChampion('null'), null)
  assert.equal(parseChampion('{"season":"bad","username":"x"}'), null)
  assert.equal(parseChampion('{"season":"2026-11"}'), null)
  const c = parseChampion(
    JSON.stringify({
      season: '2026-11',
      label: 'forged',
      username: 'zeus',
      points: -4,
      games: 3.6,
      players: 'x',
      runnersUp: [
        {username: 'hera', points: 10},
        null,
        {username: 'apollo'},
        {username: 'ares', points: 5},
        {username: 'hermes', points: 1},
      ],
      crownedAt: 7,
    }),
  )
  assert.ok(c)
  assert.equal(c.label, 'November 2026', 'label recomputed from the id')
  assert.equal(c.points, 0)
  assert.equal(c.games, 4)
  assert.equal(c.players, 0)
  assert.deepEqual(c.runnersUp, [
    {username: 'hera', points: 10},
    {username: 'ares', points: 5},
  ])

  const mk = (season: string) =>
    JSON.stringify({season, username: `u${season}`, points: 1})
  const sorted = sortChampions(
    {
      '2026-01': mk('2026-01'),
      '2026-03': mk('2026-03'),
      junk: mk('2026-02'),
      '2025-12': mk('2025-12'),
      '2026-02': 'broken',
    },
    2,
  )
  assert.deepEqual(
    sorted.map(s => s.season),
    ['2026-03', '2026-01'],
  )
})

// ================================================================== crediting

test('creditSeason credits the stored core score once per post', async () => {
  const now = DEC
  mem.zAdd(K.leaderboard(5), {member: 't2_bob', score: 73})
  const c = {postDay: 5, currentDay: 5, userId: 't2_bob', username: 'bob'}
  const first = await creditSeason(c, now)
  assert.equal(first.credited, true)
  assert.equal(first.season, '2026-12')
  assert.equal(first.gained, 73)
  assert.deepEqual(first.me, {rank: 1, points: 73, games: 1})
  assert.equal(first.players, 1)

  const again = await creditSeason(c, now)
  assert.equal(again.credited, false)
  assert.equal(again.gained, 0)
  assert.equal(mem.zScore(SK.points('2026-12'), 't2_bob'), 73)

  // A second post adds up; another player ranks against bob.
  mem.zAdd(K.leaderboard(6), {member: 't2_bob', score: 40})
  mem.zAdd(K.leaderboard(6), {member: 't2_cat', score: 90})
  await creditSeason({...c, postDay: 6, currentDay: 6}, now)
  const cat = await creditSeason(
    {postDay: 6, currentDay: 6, userId: 't2_cat', username: 'cat'},
    now,
  )
  assert.deepEqual(cat.me, {rank: 2, points: 90, games: 1})
  assert.equal(cat.players, 2)
  assert.equal(mem.zScore(SK.points('2026-12'), 't2_bob'), 113)
  assert.equal(mem.zScore(SK.games('2026-12'), 't2_bob'), 2)
  assert.equal(mem.hGet(SK.names('2026-12'), 't2_cat'), 'cat')

  // Keys expire a few days after the month ends; the guard expires too.
  const ttl = mem.ttls.get(SK.points('2026-12'))
  assert.ok(ttl && Math.abs(ttl - seasonTtlSeconds('2026-12', now)) <= 1)
  assert.ok(mem.ttls.get(SK.credited(6)))
})

test('creditSeason ignores old posts, missing scores and concurrent duplicates', async () => {
  mem.zAdd(K.leaderboard(2), {member: 't2_bob', score: 50})
  const old = await creditSeason(
    {
      postDay: 2,
      currentDay: 2 + CREDIT_GRACE_DAYS + 1,
      userId: 't2_bob',
      username: 'bob',
    },
    DEC,
  )
  assert.equal(old.credited, false)
  // Yesterday's post is still creditable.
  const yday = await creditSeason(
    {
      postDay: 2,
      currentDay: 2 + CREDIT_GRACE_DAYS,
      userId: 't2_bob',
      username: 'bob',
    },
    DEC,
  )
  assert.equal(yday.credited, true)

  const none = await creditSeason(
    {postDay: 3, currentDay: 3, userId: 't2_ghost', username: null},
    DEC,
  )
  assert.equal(none.credited, false, 'no core leaderboard score')

  mem.zAdd(K.leaderboard(4), {member: 't2_eve', score: 20})
  const results = await Promise.all(
    Array.from({length: 5}, () =>
      creditSeason(
        {postDay: 4, currentDay: 4, userId: 't2_eve', username: 'eve'},
        DEC,
      ),
    ),
  )
  assert.equal(results.filter(r => r.credited).length, 1)
  assert.equal(mem.zScore(SK.points('2026-12'), 't2_eve'), 20)
})

test('pruneLapsed drops players idle past the user-data TTL', async () => {
  const now = DEC
  seed('2026-12', 't2_old', 50, 1, now - userDataTtlSeconds * 1000 - 1000)
  seed('2026-12', 't2_new', 10, 1, now - 1000)
  assert.equal(await pruneLapsed('2026-12', now), 1)
  assert.equal(mem.zScore(SK.points('2026-12'), 't2_old'), undefined)
  assert.equal(mem.hGet(SK.names('2026-12'), 't2_old'), undefined)
  assert.equal(mem.zScore(SK.points('2026-12'), 't2_new'), 10)
  assert.equal(await pruneLapsed('2026-12', now), 0)
})

// ================================================================== crowning

test('crownSeason archives the podium once', async () => {
  const now = Date.UTC(2027, 0, 1, 0, 5)
  seed('2026-12', 't2_a', 300, 10, now - 86_400_000)
  seed('2026-12', 't2_b', 500, 12, now - 86_400_000)
  seed('2026-12', 't2_c', 100, 3, now - 86_400_000)
  seed('2026-12', 't2_d', 50, 1, now - 86_400_000)
  const champ = await crownSeason('2026-12', now)
  assert.ok(champ)
  assert.equal(champ.username, 'name_t2_b')
  assert.equal(champ.points, 500)
  assert.equal(champ.games, 12)
  assert.equal(champ.players, 4)
  assert.equal(champ.label, 'December 2026')
  assert.deepEqual(champ.runnersUp, [
    {username: 'name_t2_a', points: 300},
    {username: 'name_t2_c', points: 100},
  ])
  assert.equal(await crownSeason('2026-12', now), null, 'idempotent')
  assert.equal(await crownSeason('2026-11', now), null, 'no players')
  assert.equal(await crownSeason('bogus', now), null)
  const stored = parseChampion(mem.hGet(SK.archive, '2026-12'))
  assert.deepEqual(stored, champ)
})

test('seasonRollover crowns when a new month is first seen; archive is capped', async () => {
  const dec = Date.UTC(2026, 11, 20)
  assert.deepEqual(await seasonRollover(dec), [])
  assert.equal(mem.get(SK.lastSeen), '2026-12')
  seed('2026-12', 't2_a', 80, 2, dec)
  // Still December: nothing to crown.
  assert.deepEqual(await seasonRollover(dec + 86_400_000), [])

  const jan = Date.UTC(2027, 0, 1, 0, 1)
  const crowned = await seasonRollover(jan)
  assert.deepEqual(
    crowned.map(c => c.season),
    ['2026-12'],
  )
  assert.equal(mem.get(SK.lastSeen), '2027-01')
  assert.deepEqual(await seasonRollover(jan + 60_000), [], 'same month again')

  // A missed record (lastSeen two months back) crowns both ended seasons.
  mem.set(SK.lastSeen, '2027-01')
  seed('2027-01', 't2_x', 10, 1, Date.UTC(2027, 0, 31, 12))
  seed('2027-02', 't2_y', 20, 1, Date.UTC(2027, 1, 20))
  const mar = Date.UTC(2027, 2, 1, 0, 1)
  const both = await seasonRollover(mar)
  assert.deepEqual(
    both.map(c => c.season),
    ['2027-01', '2027-02'],
  )

  // Fill the archive past its cap: oldest entries are trimmed.
  for (let i = 0; i < SEASON_ARCHIVE_MAX + 3; i++) {
    const id = `2030-${String((i % 12) + 1).padStart(2, '0')}`
    const year = 2030 + Math.floor(i / 12)
    const sid = `${year}${id.slice(4)}`
    seed(sid, 't2_z', 5, 1, Date.UTC(year, i % 12, 10))
    await crownSeason(sid, Date.UTC(year, i % 12, 10))
  }
  const keys = Object.keys(mem.hGetAll(SK.archive))
  assert.equal(keys.length, SEASON_ARCHIVE_MAX)
  assert.ok(!keys.includes('2026-12'), 'oldest season trimmed')
})

// ================================================================== end to end

test('board route: logged out sees the board but no standing', async () => {
  const id = seasonIdOf(Date.now())
  seed(id, 't2_a', 90, 3)
  seed(id, 't2_b', 40, 1)
  as(undefined)
  const b = await boardRoute()
  assert.equal(b.loggedIn, false)
  assert.equal(b.me, null)
  assert.equal(b.players, 2)
  assert.equal(b.season.id, id)
  assert.deepEqual(
    b.entries.map(e => [e.rank, e.username, e.points, e.games]),
    [
      [1, 'name_t2_a', 90, 3],
      [2, 'name_t2_b', 40, 1],
    ],
  )
  assert.ok(Math.abs(b.now - Date.now()) < 5000)

  const s = await state()
  const st = s.extras?.[ID] as SeasonStateExtras | undefined
  assert.ok(st)
  assert.equal(st.me, null)
  assert.equal(st.players, 2)
})

test('board route: top 25 plus the caller rank outside it; bad season 404', async () => {
  const id = seasonIdOf(Date.now())
  for (let i = 0; i < SEASON_TOP + 5; i++) seed(id, `t2_p${i}`, 1000 - i)
  seed(id, 't2_alice', 1, 1)
  const b = await boardRoute()
  assert.equal(b.entries.length, SEASON_TOP)
  assert.equal(b.entries[0]?.username, 'name_t2_p0')
  assert.equal(b.players, SEASON_TOP + 6)
  assert.deepEqual(b.me, {rank: SEASON_TOP + 6, points: 1, games: 1})
  assert.equal(b.loggedIn, true)

  const bad = await get<ErrorRsp>(`${SeasonsEndpoint.Board}?season=2001-01`)
  assert.equal(bad.status, 404)
  assert.equal(bad.body.code, 'not_found')
  const same = await get<SeasonBoardRsp>(
    `${SeasonsEndpoint.Board}?season=${id}`,
  )
  assert.equal(same.status, 200)
})

test('finishing a game adds the final score to the season', async () => {
  const before = await state()
  const st = before.extras?.[ID] as SeasonStateExtras | undefined
  assert.ok(st)
  assert.equal(st.me, null)
  assert.equal(st.season.id, seasonIdOf(Date.now()))

  const end = await play(prologueLabels.slice(0, 3))
  const fin = end.extras?.[ID] as SeasonFinishExtras | undefined
  assert.ok(fin, 'finish extras expected')
  const stored = mem.zScore(K.leaderboard(1), 't2_alice')
  assert.ok(stored !== undefined)
  assert.equal(fin.credited, true)
  assert.equal(fin.gained, stored)
  assert.deepEqual(fin.me, {rank: 1, points: stored, games: 1})

  const b = await boardRoute()
  assert.equal(b.entries[0]?.username, 'name_t2_alice')
  assert.equal(b.entries[0]?.points, stored)
  assert.deepEqual(b.me, {rank: 1, points: stored, games: 1})

  const s = await state()
  const st2 = s.extras?.[ID] as SeasonStateExtras | undefined
  assert.deepEqual(st2?.me, {rank: 1, points: stored, games: 1})

  // Guesses after the end change nothing.
  await guess(prologueLabels[5] ?? 'x')
  assert.equal(mem.zScore(SK.points(fin.season), 't2_alice'), stored)
})

test('the real rollover crowns the previous month on first sight of a new one', async () => {
  const now = Date.now()
  const prev = prevSeasonId(seasonIdOf(now))
  seed(prev, 't2_hero', 777, 20, now - 3600_000)
  mem.set(SK.lastSeen, prev)
  const out = await rollover(now, {force: true})
  assert.equal(out.rolled, true)
  const champ = parseChampion(mem.hGet(SK.archive, prev))
  assert.ok(champ, 'champion archived')
  assert.equal(champ.username, 'name_t2_hero')
  assert.equal(mem.get(SK.lastSeen), seasonIdOf(now))

  const b = await boardRoute()
  assert.equal(b.champions.length, 1)
  const c: SeasonChampion | undefined = b.champions[0]
  assert.equal(c?.season, prev)
  assert.equal(c?.points, 777)
})

test('seasonBoard works without a user and with an empty season', async () => {
  const b = await seasonBoard(null, DEC)
  assert.equal(b.players, 0)
  assert.deepEqual(b.entries, [])
  assert.equal(b.me, null)
  assert.deepEqual(b.champions, [])
})

// Feature test: profile-card (your profile card, opt-out switch, username lookup). Exercised end
// to end through the real router with the in-memory Redis/Reddit mocks. The feature registry
// index does not include this module yet, so it is imported here for its side-effect registration.
import '../src/server/features/profile-card.ts'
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
import {
  applyGame,
  emptyProfile,
  gameOf,
  isListed,
  LOOKUPS_PER_MINUTE,
  MAX_DAYS,
  PK,
  parseProfile,
  profileUsernameBlocked,
  recordGame,
  TOGGLES_PER_MINUTE,
  toCardView,
} from '../src/server/features/profile-card.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
} from '../src/shared/api.ts'
import {
  ProfileCardEndpoint,
  type ProfileFinishExtras,
  type ProfileLookupRsp,
  type ProfileMeRsp,
  type ProfileVisibilityRsp,
  parseProfileUsername,
} from '../src/shared/features/profile-card.ts'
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
/** Logs in as t2_<id> with username Name_<id>. */
function as(id: string | undefined, postId = 't3_post1') {
  ctx = {
    postId,
    userId: id ? `t2_${id}` : undefined,
    username: id ? `Name_${id}` : undefined,
  }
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
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(reddit, 'submitComment', async () => {
    throw Error('comments are not under test')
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
  as('alice')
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

const me = async () =>
  ok(await get<ProfileMeRsp | ErrorRsp>(ProfileCardEndpoint.Me))
const lookup = (username: string) =>
  get<ProfileLookupRsp | ErrorRsp>(
    `${ProfileCardEndpoint.Lookup}?username=${encodeURIComponent(username)}`,
  )
const setHidden = (hidden: unknown) =>
  post<ProfileVisibilityRsp | ErrorRsp>(ProfileCardEndpoint.Visibility, {
    hidden,
  })

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Zeppelin']
/** Top labels of the prologue seed (the board played on post 1). */
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Finds `hits` labels then misses until the game ends; returns the final response. */
async function play(hits: number): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const l of labels.slice(0, hits)) {
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: l}))
    assert.equal(last.result, 'hit', l)
    if (last.state.status !== 'playing') return last
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: j}))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

function fakeView(status: GuessView['status'], strikes: number): GuessView {
  return {status, strikes} as unknown as GuessView
}

// ================================================================== pure helpers

test('profile-card: parseProfileUsername accepts handles and links, rejects junk', () => {
  assert.equal(parseProfileUsername('alice_01'), 'alice_01')
  assert.equal(parseProfileUsername('  u/Bob-Smith '), 'Bob-Smith')
  assert.equal(parseProfileUsername('/u/bob'), 'bob')
  assert.equal(parseProfileUsername('@carol'), 'carol')
  assert.equal(
    parseProfileUsername('https://www.reddit.com/user/Dave/'),
    'Dave',
  )
  assert.equal(parseProfileUsername('reddit.com/u/eve?x=1'), 'eve')
  assert.equal(parseProfileUsername('ab'), null)
  assert.equal(parseProfileUsername('a'.repeat(21)), null)
  assert.equal(parseProfileUsername('has space'), null)
  assert.equal(parseProfileUsername('bad!name'), null)
  assert.equal(parseProfileUsername(''), null)
  assert.equal(parseProfileUsername('x'.repeat(200)), null)
  assert.equal(parseProfileUsername(42), null)
  assert.equal(parseProfileUsername(null), null)
})

test('profile-card: parseProfile tolerates junk and clamps counters', () => {
  assert.equal(parseProfile(null), null)
  assert.equal(parseProfile(''), null)
  assert.equal(parseProfile('not json'), null)
  assert.equal(parseProfile('[1,2]'), null)
  assert.equal(parseProfile('5'), null)
  assert.deepEqual(parseProfile('{}'), emptyProfile())
  const p = parseProfile(
    JSON.stringify({
      name: 'Bob',
      played: 3.7,
      wins: 9,
      perfect: 5,
      scoreSum: -4,
      best: 88.4,
      bestDay: 4,
      since: 'x',
      last: 7,
      hidden: 'yes',
    }),
  )
  assert.deepEqual(p, {
    name: 'Bob',
    played: 3,
    wins: 3,
    perfect: 3,
    scoreSum: 0,
    best: 88,
    bestDay: 4,
    since: null,
    last: 7,
    hidden: false,
  })
  // Nothing played: no best / since even if stored.
  const empty = parseProfile(JSON.stringify({best: 5, since: 2, hidden: true}))
  assert.equal(empty?.best, null)
  assert.equal(empty?.since, null)
  assert.equal(empty?.hidden, true)
})

test('profile-card: gameOf / applyGame accumulate totals, best, since and last', () => {
  assert.deepEqual(
    gameOf({postDay: 3, score: 41.6, view: fakeView('won', 0)}),
    {day: 3, score: 42, won: true, perfect: true},
  )
  assert.deepEqual(gameOf({postDay: 3, score: -5, view: fakeView('won', 1)}), {
    day: 3,
    score: 0,
    won: true,
    perfect: false,
  })
  assert.deepEqual(
    gameOf({postDay: 2, score: Number.NaN, view: fakeView('lost', 3)}),
    {day: 2, score: 0, won: false, perfect: false},
  )

  const a = applyGame(
    emptyProfile(),
    {day: 5, score: 40, won: true, perfect: false},
    'Amy',
  )
  assert.equal(a.newBest, false, 'the first game is not a "new best"')
  assert.deepEqual(a.next, {
    name: 'Amy',
    played: 1,
    wins: 1,
    perfect: 0,
    scoreSum: 40,
    best: 40,
    bestDay: 5,
    since: 5,
    last: 5,
    hidden: false,
  })
  const b = applyGame(
    a.next,
    {day: 3, score: 70, won: true, perfect: true},
    null,
  )
  assert.equal(b.newBest, true)
  assert.equal(b.next.name, 'Amy')
  assert.equal(
    b.next.since,
    3,
    'an older post finished later moves "since" back',
  )
  assert.equal(b.next.last, 5)
  assert.equal(b.next.best, 70)
  assert.equal(b.next.bestDay, 3)
  assert.equal(b.next.perfect, 1)
  const c = applyGame(
    b.next,
    {day: 6, score: 70, won: false, perfect: false},
    'Amy',
  )
  assert.equal(c.newBest, false, 'a tie is not a new best')
  assert.equal(c.next.bestDay, 3)
  assert.equal(c.next.played, 3)
  assert.equal(c.next.wins, 2)
  assert.equal(c.next.scoreSum, 180)
})

test('profile-card: toCardView computes rates, averages and streaks', () => {
  const empty = toCardView(emptyProfile(), 'Zed', {current: 0, best: 0})
  assert.deepEqual(empty, {
    username: 'Zed',
    played: 0,
    wins: 0,
    winRate: 0,
    bestScore: null,
    bestScoreDay: null,
    averageScore: 0,
    perfect: 0,
    currentStreak: 0,
    bestStreak: 0,
    memberSinceDay: null,
    lastPlayedDay: null,
  })
  const p = {
    ...emptyProfile('Amy'),
    played: 3,
    wins: 2,
    perfect: 1,
    scoreSum: 100,
    best: 50,
    bestDay: 2,
    since: 1,
    last: 4,
  }
  const v = toCardView(p, 'Amy', {current: 3, best: 2})
  assert.equal(v.winRate, 67)
  assert.equal(v.averageScore, 33.3)
  assert.equal(v.bestStreak, 3, 'best streak is never below the current one')
  assert.equal(v.memberSinceDay, 1)
  assert.equal(v.lastPlayedDay, 4)
  assert.equal(isListed(p), true)
  assert.equal(isListed({...p, hidden: true}), false)
  assert.equal(isListed(emptyProfile()), false)
  assert.equal(isListed(null), false)
})

test('profile-card: profileUsernameBlocked uses the core filter but ignores digits', () => {
  assert.equal(profileUsernameBlocked('user_12345678901'), false)
  assert.equal(profileUsernameBlocked('alice_smith'), false)
  assert.equal(profileUsernameBlocked('12345678'), false)
  assert.equal(profileUsernameBlocked('nigger_1'), true)
})

// ================================================================== routes

test('profile-card: logged-out players get login_required', async () => {
  as(undefined)
  err(await get(ProfileCardEndpoint.Me), 401, 'login_required')
  err(await lookup('Name_bob'), 401, 'login_required')
  err(await setHidden(true), 401, 'login_required')
  // Wrong methods are not routed.
  as('alice')
  assert.equal((await post(ProfileCardEndpoint.Me, {})).status, 404)
})

test('profile-card: a new player has an empty, unlisted card', async () => {
  const r = await me()
  assert.equal(r.card.username, 'Name_alice')
  assert.equal(r.card.played, 0)
  assert.equal(r.card.bestScore, null)
  assert.equal(r.card.memberSinceDay, null)
  assert.equal(r.hidden, false)
  assert.equal(r.listed, false)
  assert.equal(typeof r.currentDay, 'number')
  // Not findable before playing, even by themselves.
  err(await lookup('Name_alice'), 404, 'not_found')
  // Reading writes nothing.
  assert.equal(mem.get(PK.record('t2_alice')), undefined)
})

test('profile-card: finishing a game fills the card from the server-side final score', async () => {
  const end = await play(3)
  const finalScore = end.finalScore ?? -1
  assert.ok(finalScore > 0)
  const extras = end.extras?.['profile-card'] as ProfileFinishExtras
  assert.deepEqual(extras, {played: 1, newBest: false})

  const r = await me()
  assert.equal(r.card.played, 1)
  assert.equal(r.card.wins, end.state.status === 'won' ? 1 : 0)
  assert.equal(r.card.bestScore, finalScore)
  assert.equal(r.card.averageScore, finalScore)
  assert.equal(r.card.bestScoreDay, 1)
  assert.equal(r.card.memberSinceDay, 1)
  assert.equal(r.card.lastPlayedDay, 1)
  assert.equal(r.card.currentStreak, 1)
  assert.equal(r.card.bestStreak, 1)
  assert.equal(r.listed, true)

  // User data carries the retention TTL.
  for (const key of [
    PK.record('t2_alice'),
    PK.days('t2_alice'),
    PK.name('name_alice'),
  ]) {
    assert.ok(mem.exists(key), key)
    assert.equal(mem.ttls.get(key), userDataTtlSeconds, key)
  }
  assert.equal(mem.get(PK.name('name_alice')), 't2_alice')
})

test('profile-card: a perfect game counts as a win and a perfect board', async () => {
  const end = await play(8)
  assert.equal(end.state.status, 'won')
  assert.equal(end.state.strikes, 0)
  const r = await me()
  assert.equal(r.card.wins, 1)
  assert.equal(r.card.perfect, 1)
  assert.equal(r.card.winRate, 100)
})

test('profile-card: recordGame counts each post once', async () => {
  const g = {day: 9, score: 30, won: false, perfect: false}
  const first = await recordGame('t2_zoe', 'Name_zoe', g)
  assert.deepEqual(first, {played: 1, newBest: false})
  assert.equal(await recordGame('t2_zoe', 'Name_zoe', {...g, score: 99}), null)
  const second = await recordGame('t2_zoe', 'Name_zoe', {
    ...g,
    day: 10,
    score: 50,
  })
  assert.deepEqual(second, {played: 2, newBest: true})
  const p = parseProfile(mem.get(PK.record('t2_zoe')))
  assert.equal(p?.played, 2)
  assert.equal(p?.scoreSum, 80)
  assert.equal(p?.best, 50)
})

test('profile-card: other players can look up a public card by username', async () => {
  as('bob')
  const bobEnd = await play(2)
  const bobScore = bobEnd.finalScore ?? -1

  as('alice')
  for (const typed of ['Name_bob', 'name_BOB', 'u/name_bob', '/u/Name_bob']) {
    const r = ok(await lookup(typed))
    assert.equal(r.isYou, false, typed)
    assert.equal(r.card.username, 'Name_bob')
    assert.equal(r.card.played, 1)
    assert.equal(r.card.bestScore, bobScore)
    assert.equal(r.card.currentStreak, 1)
  }

  // Input validation.
  err(await lookup(''), 400, 'empty')
  err(await lookup('   '), 400, 'empty')
  err(await lookup('no spaces here'), 400, 'empty')
  err(await lookup('x'.repeat(200)), 400, 'too_long')
  err(await lookup('nigger_1'), 400, 'blocked')
  err(await get(ProfileCardEndpoint.Lookup), 400, 'empty')

  // Players who never finished a game are not found.
  err(await lookup('Name_carol'), 404, 'not_found')
  err(await lookup('never_seen'), 404, 'not_found')
})

test('profile-card: hiding your card removes it from lookups but not from you', async () => {
  await play(2)
  as('bob')
  ok(await lookup('Name_alice'))

  as('alice')
  err(await setHidden('yes'), 400, 'empty')
  err(await setHidden(undefined), 400, 'empty')
  err(await setHidden(1), 400, 'empty')
  const hid = ok(await setHidden(true))
  assert.deepEqual(hid, {hidden: true, listed: false})
  const m = await me()
  assert.equal(m.hidden, true)
  assert.equal(m.listed, false)
  assert.equal(m.card.played, 1, 'hiding keeps your stats')
  // You can still look yourself up.
  const self = ok(await lookup('name_alice'))
  assert.equal(self.isYou, true)
  assert.equal(self.card.username, 'Name_alice')

  as('bob')
  const hidden = await lookup('Name_alice')
  err(hidden, 404, 'not_found')
  // Same answer as for a player who never played (no existence leak).
  const never = await lookup('Name_nobody')
  assert.equal((hidden.body as ErrorRsp).error, (never.body as ErrorRsp).error)

  as('alice')
  assert.deepEqual(ok(await setHidden(false)), {hidden: false, listed: true})
  as('bob')
  ok(await lookup('Name_alice'))
})

test('profile-card: opting out before playing persists through the first game', async () => {
  assert.deepEqual(ok(await setHidden(true)), {hidden: true, listed: false})
  assert.equal(mem.ttls.get(PK.record('t2_alice')), userDataTtlSeconds)
  // Unplayed players are not indexed by name.
  assert.equal(mem.get(PK.name('name_alice')), undefined)
  await play(1)
  const m = await me()
  assert.equal(m.hidden, true)
  assert.equal(m.card.played, 1)
  as('bob')
  err(await lookup('Name_alice'), 404, 'not_found')
})

test('profile-card: lookups and toggles are rate limited', async () => {
  for (let i = 0; i < LOOKUPS_PER_MINUTE; i++) {
    err(await lookup(`nobody${i}`), 404, 'not_found')
  }
  err(await lookup('nobody_more'), 429, 'rate_limited')
  // Invalid input is rejected before it costs a lookup.
  err(await lookup('bad name'), 400, 'empty')

  for (let i = 0; i < TOGGLES_PER_MINUTE; i++) ok(await setHidden(i % 2 === 0))
  err(await setHidden(true), 429, 'rate_limited')
  // Reading your own card is not limited.
  await me()
})

test('profile-card: corrupt records never break the card or the game', async () => {
  mem.set(PK.record('t2_alice'), '{nope')
  const r = await me()
  assert.equal(r.card.played, 0)
  const end = await play(1)
  assert.notEqual(end.state.status, 'playing')
  assert.equal((await me()).card.played, 1)
})

test('profile-card: the once-per-post guard stays bounded', async () => {
  const days: Record<string, string> = {}
  for (let i = 0; i < MAX_DAYS + 5; i++) days[String(1000 + i)] = '10'
  mem.hSet(PK.days('t2_alice'), days)
  await play(1)
  assert.equal(mem.hLen(PK.days('t2_alice')), MAX_DAYS)
  // The newest days are kept.
  assert.ok(mem.hGet(PK.days('t2_alice'), String(1000 + MAX_DAYS + 4)))
})

test('profile-card: without a transaction slot the game is still recorded once', async () => {
  const realWatch = redis.watch
  stub(redis, 'watch', async () => {
    throw Error('no tx slot')
  })
  try {
    const end = await play(1)
    assert.notEqual(end.state.status, 'playing')
    // Fallback path still records the game once.
    assert.equal((await me()).card.played, 1)
  } finally {
    stub(redis, 'watch', realWatch)
  }
})

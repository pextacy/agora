// Feature test: friends (follow players, "Friends today" mini leaderboard). Exercised end to end
// through the real router with the in-memory Redis/Reddit mocks. The feature registry index
// does not include this module yet, so it is imported here for its side-effect registration.
import '../src/server/features/friends.ts'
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
  FK,
  parseFollows,
  rankToday,
  sortFollows,
  usernameBlocked,
} from '../src/server/features/friends.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  FRIENDS_MAX,
  FriendsEndpoint,
  type FriendsExtras,
  type FriendsListRsp,
  parseUsername,
} from '../src/shared/features/friends.ts'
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

/** Lower-cased usernames that getUserByUsername reports as missing. */
const missingUsers = new Set<string>()
/** When true, getUserByUsername throws (API outage). */
let lookupFails = false
let lookups = 0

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
  stub(reddit, 'getUserByUsername', async (name: string) => {
    lookups++
    if (lookupFails) throw Error('reddit is down')
    if (missingUsers.has(name.toLowerCase())) return undefined
    // Canonical casing: "Name_x" for our players, else as typed.
    const m = /^name_(.+)$/i.exec(name)
    return {id: `t2_${name}`, username: m ? `Name_${m[1]}` : name}
  })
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
  missingUsers.clear()
  lookupFails = false
  lookups = 0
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

const follow = (username: unknown) =>
  post<FriendsListRsp | ErrorRsp>(FriendsEndpoint.Follow, {username})
const unfollow = (username: unknown) =>
  post<FriendsListRsp | ErrorRsp>(FriendsEndpoint.Unfollow, {username})
const list = async () =>
  ok(await get<FriendsListRsp | ErrorRsp>(FriendsEndpoint.List))
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const friendsOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.friends as FriendsExtras | undefined

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Zeppelin']
/** Top labels of the prologue seed (the board played on post 1). */
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Finds `hits` labels then misses until the game ends; returns the final response. */
async function play(hits: number): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const l of labels.slice(0, hits)) {
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: l}))
    assert.equal(last.result, 'hit', l)
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: j}))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

// ================================================================== pure helpers

test('friends: parseUsername accepts handles and links, rejects junk', () => {
  assert.equal(parseUsername('alice_01'), 'alice_01')
  assert.equal(parseUsername('  u/Bob-Smith '), 'Bob-Smith')
  assert.equal(parseUsername('/u/bob'), 'bob')
  assert.equal(parseUsername('@carol'), 'carol')
  assert.equal(parseUsername('https://www.reddit.com/user/Dave/'), 'Dave')
  assert.equal(parseUsername('reddit.com/u/eve'), 'eve')
  assert.equal(parseUsername('ab'), null)
  assert.equal(parseUsername('a'.repeat(21)), null)
  assert.equal(parseUsername('has space'), null)
  assert.equal(parseUsername('bad!name'), null)
  assert.equal(parseUsername(''), null)
  assert.equal(parseUsername(42), null)
  assert.equal(parseUsername(null), null)
})

test('friends: parseFollows tolerates bad data and dedupes case-insensitively', () => {
  assert.deepEqual(parseFollows(null), {list: []})
  assert.deepEqual(parseFollows('not json'), {list: []})
  assert.deepEqual(parseFollows('{"list":5}'), {list: []})
  const raw = JSON.stringify({
    list: [
      {name: 'Bob', at: 2},
      {name: 'bob', at: 3},
      {name: 'bad name', at: 1},
      {name: 7},
      null,
      {name: 'Carol', at: 'x'},
    ],
  })
  assert.deepEqual(parseFollows(raw), {
    list: [
      {name: 'Bob', at: 2},
      {name: 'Carol', at: 0},
    ],
  })
  const many = JSON.stringify({
    list: Array.from({length: FRIENDS_MAX + 5}, (_, i) => ({
      name: `user${i}`,
      at: i,
    })),
  })
  assert.equal(parseFollows(many).list.length, FRIENDS_MAX)
})

test('friends: sortFollows puts the newest first, then by name', () => {
  assert.deepEqual(
    sortFollows([
      {name: 'b', at: 1},
      {name: 'a', at: 1},
      {name: 'c', at: 5},
    ]).map(f => f.name),
    ['c', 'a', 'b'],
  )
})

test('friends: rankToday uses competition ranking with you first on ties', () => {
  const out = rankToday([
    {username: 'zed', score: 50, isYou: false},
    {username: 'me', score: 80, isYou: true},
    {username: 'amy', score: 80, isYou: false},
    {username: 'bo', score: 10, isYou: false},
  ])
  assert.deepEqual(
    out.map(e => [e.rank, e.username, e.isYou]),
    [
      [1, 'me', true],
      [1, 'amy', false],
      [3, 'zed', false],
      [4, 'bo', false],
    ],
  )
  assert.deepEqual(rankToday([]), [])
})

test('friends: usernameBlocked uses the core filter but ignores digits', () => {
  assert.equal(usernameBlocked('user_12345678901'), false)
  assert.equal(usernameBlocked('alice_smith'), false)
  assert.equal(usernameBlocked('12345678'), false)
  assert.equal(usernameBlocked('nigger_1'), true)
})

// ================================================================== routes

test('friends: logged-out players get login_required and no extras', async () => {
  as(undefined)
  err(await get(FriendsEndpoint.List), 401, 'login_required')
  err(await follow('bob'), 401, 'login_required')
  err(await unfollow('bob'), 401, 'login_required')
  const s = await state()
  assert.equal(friendsOf(s), undefined)
})

test('friends: follow validates input and resolves canonical names', async () => {
  err(await follow(''), 400, 'empty')
  err(await follow(42), 400, 'empty')
  err(await follow('no spaces allowed'), 400, 'empty')
  err(await follow('x'.repeat(60)), 400, 'too_long')
  err(await follow('Name_alice'), 400, 'blocked') // yourself
  err(await follow('u/name_ALICE'), 400, 'blocked')
  missingUsers.add('ghost_user')
  err(await follow('ghost_user'), 404, 'not_found')

  const r = ok(await follow('u/name_bob'))
  assert.equal(r.changed, 'Name_bob')
  assert.deepEqual(
    r.following.map(f => f.username),
    ['Name_bob'],
  )
  assert.equal(r.max, FRIENDS_MAX)
  assert.equal(r.following[0]?.score, null)
  assert.deepEqual(r.extras, {following: 1, max: FRIENDS_MAX, today: null})

  // Following again (any casing) is a no-op without another lookup.
  const before = lookups
  const again = ok(await follow('NAME_BOB'))
  assert.equal(again.changed, 'Name_bob')
  assert.equal(again.following.length, 1)
  assert.equal(lookups, before)

  // A failed lookup accepts the name as typed.
  lookupFails = true
  const typed = ok(await follow('Some_Body'))
  assert.equal(typed.changed, 'Some_Body')
  assert.deepEqual(
    typed.following.map(f => f.username),
    ['Some_Body', 'Name_bob'],
  )

  // Stored per user with the user-data TTL.
  const key = FK.follows('t2_alice')
  assert.ok(mem.get(key))
  assert.equal(mem.ttls.get(key), userDataTtlSeconds)

  // Other players have their own lists.
  as('bob')
  assert.equal((await list()).following.length, 0)
})

test('friends: offensive usernames are rejected', async () => {
  err(await follow('nigger_1'), 400, 'blocked')
  assert.equal(lookups, 0)
})

test('friends: unfollow removes (case-insensitively) and is idempotent', async () => {
  ok(await follow('name_bob'))
  ok(await follow('name_carol'))
  err(await unfollow(''), 400, 'empty')
  const r = ok(await unfollow('NAME_BOB'))
  assert.equal(r.changed, 'Name_bob')
  assert.deepEqual(
    r.following.map(f => f.username),
    ['Name_carol'],
  )
  const again = ok(await unfollow('name_bob'))
  assert.equal(again.following.length, 1)
  const last = ok(await unfollow('name_carol'))
  assert.equal(last.following.length, 0)
  assert.equal(last.extras.following, 0)
  assert.equal((await list()).following.length, 0)
})

test('friends: at most FRIENDS_MAX follows', async () => {
  const full = {
    list: Array.from({length: FRIENDS_MAX}, (_, i) => ({
      name: `friend${i}`,
      at: i,
    })),
  }
  mem.set(FK.follows('t2_alice'), JSON.stringify(full))
  const before = lookups
  err(await follow('one_more'), 409, 'blocked')
  assert.equal(lookups, before)
  // Already-followed names still answer OK at the cap.
  ok(await follow('friend3'))
  ok(await unfollow('friend0'))
  ok(await follow('one_more'))
  assert.equal((await list()).following.length, FRIENDS_MAX)
})

test('friends: writes are rate limited', async () => {
  let limited = false
  for (let i = 0; i < 30; i++) {
    const r = await unfollow(`nobody${i}`)
    if (r.status === 429) {
      err(r, 429, 'rate_limited')
      limited = true
      break
    }
    ok(r)
  }
  assert.ok(limited, 'expected a rate limit')
  // Reads are not limited.
  await list()
})

// ================================================================== today's board

test('friends: finishing records scores and shows a "Friends today" board', async () => {
  // Bob and Carol play first; Dave never plays.
  as('bob')
  const bobEnd = await play(3)
  const bobScore = bobEnd.finalScore ?? -1
  assert.ok(bobScore > 0)
  // Bob's finish is stored under his lower-cased name with the user-data TTL.
  const scoresKey = FK.scores(1)
  assert.equal(mem.zScore(scoresKey, 'name_bob'), bobScore)
  assert.equal(mem.ttls.get(scoresKey), userDataTtlSeconds)

  as('carol')
  const carolScore = (await play(1)).finalScore ?? -1

  as('alice')
  ok(await follow('name_bob'))
  ok(await follow('name_carol'))
  ok(await follow('name_dave'))

  // While playing: no board yet (state extras carry only the count).
  const s0 = await state()
  assert.deepEqual(friendsOf(s0), {
    following: 3,
    max: FRIENDS_MAX,
    today: null,
  })
  // The list shows who already finished.
  const l0 = await list()
  const byName = new Map(l0.following.map(f => [f.username, f.score]))
  assert.equal(byName.get('Name_bob'), bobScore)
  assert.equal(byName.get('Name_carol'), carolScore)
  assert.equal(byName.get('Name_dave'), null)
  assert.equal(l0.extras.today, null)

  const end = await play(2)
  const mine = end.finalScore ?? -1
  const fx = friendsOf(end)
  assert.ok(fx?.today, 'finish extras carry the board')
  assert.equal(fx.today.postDay, 1)
  assert.equal(fx.today.waiting, 1)
  const expected = [
    {username: 'Name_alice', score: mine, isYou: true},
    {username: 'Name_bob', score: bobScore, isYou: false},
    {username: 'Name_carol', score: carolScore, isYou: false},
  ]
  assert.deepEqual(
    fx.today.entries.map(e => ({
      username: e.username,
      score: e.score,
      isYou: e.isYou,
    })),
    rankToday(expected).map(e => ({
      username: e.username,
      score: e.score,
      isYou: e.isYou,
    })),
  )
  assert.equal(fx.today.entries[0]?.rank, 1)

  // State after the game shows the same board.
  const s1 = await state()
  assert.deepEqual(friendsOf(s1)?.today, fx.today)

  // Dave finishes later; Alice's board picks him up.
  as('dave')
  const daveScore = (await play(0)).finalScore ?? -1
  as('alice')
  const s2 = await state()
  const today = friendsOf(s2)?.today
  assert.ok(today)
  assert.equal(today.waiting, 0)
  assert.equal(
    today.entries.find(e => e.username === 'Name_dave')?.score,
    daveScore,
  )
  // Unfollowing removes them from the board right away.
  const u = ok(await unfollow('name_dave'))
  assert.ok(u.extras.today)
  assert.equal(
    u.extras.today.entries.some(e => e.username === 'Name_dave'),
    false,
  )
})

test('friends: scores come from the server, never the client', async () => {
  as('bob')
  const end = await play(1)
  // A forged body on follow cannot set a score; stored score equals the leaderboard's.
  assert.equal(mem.zScore(FK.scores(1), 'name_bob'), end.finalScore)
  assert.equal(mem.zScore(K.leaderboard(1), 't2_bob'), end.finalScore)
  as('alice')
  ok(await post(FriendsEndpoint.Follow, {username: 'name_bob', score: 9999}))
  assert.equal(mem.zScore(FK.scores(1), 'name_bob'), end.finalScore)
})

test('friends: a finish the feature missed is backfilled from the core leaderboard', async () => {
  // Bob finished before the feature existed: only the core leaderboard has him.
  mem.zAdd(K.leaderboard(1), {member: 't2_bob', score: 42})
  mem.zAdd(K.leaderboard(1), {member: 't2_alice', score: 30})
  mem.set(
    K.guess(1, 't2_alice'),
    JSON.stringify({
      found: [],
      misses: ['a', 'b', 'c'],
      missKeys: ['a', 'b', 'c'],
      history: [],
      status: 'lost',
      finishedAt: Date.now(),
      strikesMax: 3,
    }),
  )
  ok(await follow('name_bob'))
  // Bob opens the post: his score is now visible to friends.
  as('bob')
  mem.set(
    K.guess(1, 't2_bob'),
    JSON.stringify({
      found: [],
      misses: ['a', 'b', 'c'],
      missKeys: ['a', 'b', 'c'],
      history: [],
      status: 'lost',
      finishedAt: Date.now(),
      strikesMax: 3,
    }),
  )
  await state()
  assert.equal(mem.zScore(FK.scores(1), 'name_bob'), 42)
  as('alice')
  const today = friendsOf(await state())?.today
  assert.ok(today)
  assert.deepEqual(
    today.entries.map(e => [e.rank, e.username, e.score]),
    [
      [1, 'Name_bob', 42],
      [2, 'Name_alice', 30],
    ],
  )
})

test('friends: corrupt follow data never breaks the game', async () => {
  mem.set(FK.follows('t2_alice'), '{oops')
  const s = await state()
  assert.ok(s.guess)
  assert.deepEqual(friendsOf(s), {
    following: 0,
    max: FRIENDS_MAX,
    today: null,
  })
  // Following overwrites the bad record.
  ok(await follow('name_bob'))
  assert.equal((await list()).following.length, 1)
})

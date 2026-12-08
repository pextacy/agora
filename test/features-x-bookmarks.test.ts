// Feature tests: bookmarks. Pure helpers are unit-tested; the routes and hooks are exercised end
// to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration (the registry index does not
// list it yet). Redis/reddit calls the shared mock lacks are patched locally and restored after.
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
import '../src/server/features/bookmarks.ts'
import {getBoard, saveBoard} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  BMK,
  BOOKMARK_WRITES_PER_MINUTE,
  PROMPT_MAX,
  parseAll,
  parseDay,
  parseStored,
  postUrl,
  toView,
} from '../src/server/features/bookmarks.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  BOOKMARKS_MAX,
  type BookmarkAddRsp,
  type BookmarkRemoveRsp,
  BookmarksEndpoint,
  type BookmarksExtras,
  type BookmarksListRsp,
  isBookmarkDay,
} from '../src/shared/features/bookmarks.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'bookmarks'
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
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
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
const add = (body: unknown = {}) =>
  post<BookmarkAddRsp | ErrorRsp>(BookmarksEndpoint.Add, body)
const remove = (body: unknown) =>
  post<BookmarkRemoveRsp | ErrorRsp>(BookmarksEndpoint.Remove, body)
const list = () => get<BookmarksListRsp | ErrorRsp>(BookmarksEndpoint.List)
const xOf = (s: StateRsp) => s.extras?.[ID] as BookmarksExtras | undefined

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[] = []): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const g of hits) {
    last = ok(await guess(g))
    assert.equal(last.result, 'hit', g)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

/** Copies board 0 to `boardDay` (played on post `boardDay + 1`) with another prompt. */
async function cloneBoard(boardDay: number, prompt: string, seeded = false) {
  const b = await getBoard(0)
  assert.ok(b)
  await saveBoard({...b, day: boardDay, prompt, seeded})
}

// ------------------------------------------------------------------ pure helpers

test('isBookmarkDay accepts positive safe integers only', () => {
  for (const v of [1, 2, 999]) assert.ok(isBookmarkDay(v), String(v))
  for (const v of [0, -1, 1.5, '3', null, undefined, Number.NaN, 2 ** 60]) {
    assert.ok(!isBookmarkDay(v), String(v))
  }
})

test('parseStored survives garbage and clamps fields', () => {
  assert.equal(parseStored(null), null)
  assert.equal(parseStored(''), null)
  assert.equal(parseStored('{oops'), null)
  assert.equal(parseStored('null'), null)
  assert.equal(parseStored('{"prompt":3}'), null)
  assert.deepEqual(parseStored('{"prompt":"Q"}'), {
    prompt: 'Q',
    seeded: false,
    score: null,
    at: 0,
    postId: null,
  })
  const long = 'x'.repeat(PROMPT_MAX + 50)
  const b = parseStored(
    JSON.stringify({
      prompt: long,
      seeded: true,
      score: -4,
      at: 'soon',
      postId: 'javascript:alert(1)',
    }),
  )
  assert.ok(b)
  assert.equal(b.prompt.length, PROMPT_MAX)
  assert.equal(b.seeded, true)
  assert.equal(b.score, null)
  assert.equal(b.at, 0)
  assert.equal(b.postId, null)
  assert.equal(
    parseStored(JSON.stringify({prompt: 'Q', score: 42, postId: 't3_abc'}))
      ?.score,
    42,
  )
})

test('parseAll sorts newest first, drops bad fields and caps', () => {
  const good = (p: string) => JSON.stringify({prompt: p, at: 1})
  const out = parseAll({
    '3': good('c'),
    '10': good('j'),
    '1': good('a'),
    '0': good('zero'),
    '-2': good('neg'),
    abc: good('nope'),
    '4': 'garbage',
    '05': good('leading zero'),
  })
  assert.deepEqual(
    out.map(x => [x.day, x.b.prompt]),
    [
      [10, 'j'],
      [3, 'c'],
      [1, 'a'],
    ],
  )
  assert.deepEqual(parseAll(null), [])
  const many: Record<string, string> = {}
  for (let d = 1; d <= BOOKMARKS_MAX + 20; d++) many[String(d)] = good(`${d}`)
  const capped = parseAll(many)
  assert.equal(capped.length, BOOKMARKS_MAX)
  assert.equal(capped[0]?.day, BOOKMARKS_MAX + 20)
})

test('parseDay defaults to the post day and validates range', () => {
  assert.equal(parseDay({}, 4, 5), 4)
  assert.equal(parseDay({day: null}, 4, 5), 4)
  assert.equal(parseDay({day: 2}, 4, 5), 2)
  assert.equal(parseDay({day: 5}, 4, 5), 5)
  for (const day of ['2', 0, -1, 2.5, true, {}]) {
    assert.throws(() => parseDay({day}, 4, 5), FeatureError, String(day))
  }
  assert.throws(
    () => parseDay({day: 6}, 4, 5),
    (e: unknown) => e instanceof FeatureError && e.status === 404,
  )
})

test('postUrl and toView', () => {
  assert.equal(
    postUrl('testsub', 't3_abc'),
    'https://www.reddit.com/r/testsub/comments/abc/',
  )
  assert.equal(postUrl('testsub', null), null)
  assert.equal(postUrl('', 't3_abc'), null)
  assert.deepEqual(
    toView(
      3,
      {prompt: 'Q', seeded: true, score: 7, at: 9, postId: 't3_x'},
      's',
    ),
    {
      day: 3,
      prompt: 'Q',
      seeded: true,
      score: 7,
      at: 9,
      postUrl: 'https://www.reddit.com/r/s/comments/x/',
    },
  )
})

// ------------------------------------------------------------------ routes

test('logged-out players get login_required and no extras', async () => {
  as(undefined)
  err(await list(), 401, 'login_required')
  err(await add({}), 401, 'login_required')
  err(await remove({day: 1}), 401, 'login_required')
  assert.equal(xOf(await state()), undefined)
})

test('add today, idempotent re-add, state extras and TTL', async () => {
  let x = xOf(await state())
  assert.deepEqual(x, {day: 1, bookmarked: false, count: 0, max: 100})

  const a = ok(await add({}))
  assert.equal(a.added, true)
  assert.equal(a.count, 1)
  assert.equal(a.max, BOOKMARKS_MAX)
  assert.equal(a.bookmark.day, 1)
  assert.equal(a.bookmark.prompt, prompts.prologue.prompt)
  assert.equal(a.bookmark.score, null, 'not finished yet')
  assert.equal(
    a.bookmark.postUrl,
    'https://www.reddit.com/r/testsub/comments/post1/',
  )
  assert.equal(mem.ttls.get(BMK.user('t2_alice')), userDataTtlSeconds)

  const again = ok(await add({day: 1}))
  assert.equal(again.added, false)
  assert.equal(again.count, 1)
  assert.equal(again.bookmark.at, a.bookmark.at)

  x = xOf(await state())
  assert.deepEqual(x, {day: 1, bookmarked: true, count: 1, max: 100})

  // Other players are unaffected.
  as('t2_bob')
  assert.equal(xOf(await state())?.bookmarked, false)
  assert.equal(ok(await list()).bookmarks.length, 0)
})

test('finishing a bookmarked game records the server-side final score', async () => {
  ok(await add({score: 9999}))
  const last = await play(prologueLabels.slice(0, 2))
  assert.equal(typeof last.finalScore, 'number')
  const l = ok(await list())
  assert.equal(l.bookmarks.length, 1)
  assert.equal(l.bookmarks[0]?.score, last.finalScore)
  assert.notEqual(l.bookmarks[0]?.score, 9999)
  const stored = parseStored(mem.hGet(BMK.user('t2_alice'), '1'))
  assert.equal(stored?.score, last.finalScore)
})

test('bookmarking after finishing snapshots the leaderboard score', async () => {
  const last = await play(prologueLabels.slice(0, 1))
  const a = ok(await add({}))
  assert.equal(a.bookmark.score, last.finalScore)
})

test('finishing a non-bookmarked game does not create a bookmark', async () => {
  await play()
  assert.equal(mem.hLen(BMK.user('t2_alice')), 0)
  assert.equal(ok(await list()).bookmarks.length, 0)
})

test('remove, double remove and validation', async () => {
  ok(await add({}))
  const r = ok(await remove({day: 1}))
  assert.deepEqual(r, {day: 1, removed: true, count: 0, max: BOOKMARKS_MAX})
  const r2 = ok(await remove({day: 1}))
  assert.equal(r2.removed, false)
  assert.equal(xOf(await state())?.bookmarked, false)
  for (const day of [undefined, '1', 0, 1.5, null]) {
    err(await remove({day}), 400, 'empty')
  }
})

test('add validates the day and requires a board', async () => {
  for (const day of ['1', 0, -3, 2.5, true]) err(await add({day}), 400, 'empty')
  err(await add({day: 7}), 404, 'not_found')
  // Day 2 is live but its board (built from day 1) does not exist yet.
  await redis.set(K.currentDay, '2')
  err(await add({day: 2}), 404, 'no_board')
  await cloneBoard(1, 'Second question?', true)
  const a = ok(await add({day: 2}))
  assert.equal(a.bookmark.prompt, 'Second question?')
  assert.equal(a.bookmark.seeded, true)
  assert.equal(a.bookmark.postUrl, null, 'day 2 has no post meta')
})

test('list: newest first, fills unknown scores from leaderboards', async () => {
  await redis.set(K.currentDay, '3')
  await cloneBoard(1, 'Q2?')
  await cloneBoard(2, 'Q3?')
  ok(await add({day: 1}))
  ok(await add({day: 3}))
  ok(await add({day: 2}))
  // Score for day 3 appears on the leaderboard later (finish hook missed).
  await redis.zAdd(K.leaderboard(3), {member: 't2_alice', score: 37})
  // Corrupt field is ignored.
  mem.hSet(BMK.user('t2_alice'), {'9': '{broken'})
  const l = ok(await list())
  assert.equal(l.max, BOOKMARKS_MAX)
  assert.deepEqual(
    l.bookmarks.map(b => [b.day, b.prompt, b.score]),
    [
      [3, 'Q3?', 37],
      [2, 'Q2?', null],
      [1, prompts.prologue.prompt, null],
    ],
  )
})

test(`at most ${BOOKMARKS_MAX} bookmarks`, async () => {
  const key = BMK.user('t2_alice')
  const fields: Record<string, string> = {}
  for (let d = 2; d < BOOKMARKS_MAX + 2; d++) {
    fields[String(d)] = JSON.stringify({prompt: `Q${d}`, at: d})
  }
  mem.hSet(key, fields)
  assert.equal(mem.hLen(key), BOOKMARKS_MAX)
  const full = await add({day: 1})
  err(full, 409, 'game_over')
  assert.match((full.body as ErrorRsp).error, /100 bookmarks/)
  assert.equal(mem.hLen(key), BOOKMARKS_MAX)
  assert.equal(xOf(await state())?.count, BOOKMARKS_MAX)
  // Freeing one slot allows the add.
  ok(await remove({day: 2}))
  const a = ok(await add({day: 1}))
  assert.equal(a.count, BOOKMARKS_MAX)
})

test('concurrent adds never exceed the cap', async () => {
  const key = BMK.user('t2_alice')
  const fields: Record<string, string> = {}
  for (let d = 10; d < BOOKMARKS_MAX + 9; d++) {
    fields[String(d)] = JSON.stringify({prompt: `Q${d}`, at: d})
  }
  mem.hSet(key, fields)
  assert.equal(mem.hLen(key), BOOKMARKS_MAX - 1)
  await redis.set(K.currentDay, '3')
  await cloneBoard(1, 'Q2?')
  await cloneBoard(2, 'Q3?')
  const rs = await Promise.all([add({day: 1}), add({day: 2}), add({day: 3})])
  const okCount = rs.filter(r => r.status === 200).length
  assert.ok(okCount >= 1)
  assert.ok(mem.hLen(key) <= BOOKMARKS_MAX)
})

test('writes are rate limited per minute', async () => {
  for (let i = 0; i < BOOKMARK_WRITES_PER_MINUTE; i++) {
    const r = i % 2 === 0 ? await add({}) : await remove({day: 1})
    assert.equal(r.status, 200, `write ${i}`)
  }
  err(await add({}), 429, 'rate_limited')
  err(await remove({day: 1}), 429, 'rate_limited')
  // Reads are not limited.
  ok(await list())
})

test('a removed bookmark is not resurrected by a late finish', async () => {
  ok(await add({}))
  ok(await remove({day: 1}))
  await play()
  assert.equal(mem.hLen(BMK.user('t2_alice')), 0)
})

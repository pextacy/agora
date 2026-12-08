// Feature tests: prompt-search. Query normalising, matching and highlighting are unit-tested; the
// search route runs end to end through the real router with the in-memory mocks: only fully
// public boards are searchable, the lazy index backfills in bounded steps, tiles hidden by
// moderators after indexing never match, and the rollover hook indexes newly public boards.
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
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'
import '../src/server/features/prompt-search.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {type StoredBoard, saveBoard} from '../src/server/board.ts'
import {
  BACKFILL_PER_REQUEST,
  newestPublicDay,
  PSK,
  parseIndexEntry,
  resultFor,
  SEARCHES_PER_MINUTE,
  toIndexEntry,
} from '../src/server/features/prompt-search.ts'
import {K} from '../src/server/keys.ts'
import {
  highlightParts,
  matchBoard,
  normaliseSearch,
  PromptSearchEndpoint,
  type SearchRsp,
  searchTokens,
} from '../src/shared/features/prompt-search.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
/** Usernames getModerators reports as moderators. */
let mods: string[] = []
/** Subreddit setting values settings.get returns. */
let settingValues: Record<string, unknown> = {}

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
  stub(settings, 'getAll', async () => ({...settingValues}))
  stub(settings, 'get', async (name: string) => settingValues[name])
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
  settingValues = {}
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

/** A real (or seeded) stored board for `day` with labels in rank order. */
function mkBoard(
  day: number,
  prompt: string,
  labels: readonly string[],
  opts: {
    seeded?: boolean
    total?: number
    removed?: string[]
    shares?: number[]
  } = {},
): StoredBoard {
  const shares = opts.shares ?? labels.map((_, i) => Math.max(1, 30 - i * 4))
  return {
    day,
    prompt,
    seeded: opts.seeded ?? false,
    total: opts.total ?? 100,
    tiles: labels.map((label, i) => {
      const key = label.toLowerCase()
      return {
        key,
        label,
        count: shares[i] ?? 1,
        share: shares[i] ?? 1,
        aliases: [key],
      }
    }),
    removed: opts.removed ?? [],
  }
}

async function setDay(day: number): Promise<void> {
  await redis.set(K.currentDay, String(day))
}

const search = (q: string) =>
  get<SearchRsp | ErrorRsp>(
    `${PromptSearchEndpoint.Search}?q=${encodeURIComponent(q)}`,
  )
const PIZZA = ['Pineapple', 'Anchovies', 'Olives', 'Mushrooms']

/** Current day 40: boards 1..39 exist, 1..37 are public. */
async function fortyDays(): Promise<void> {
  await setDay(40)
  for (let d = 1; d <= 39; d++) {
    await saveBoard(
      mkBoard(d, `Name filler question ${d}`, ['Alpha', 'Beta', 'Gamma']),
    )
  }
  await saveBoard(mkBoard(12, 'Name a pizza topping people argue about', PIZZA))
  await saveBoard(
    mkBoard(20, 'Name a snack at the movies', ['Popcorn', 'Nachos', 'Pizza']),
  )
  await saveBoard(
    mkBoard(
      30,
      'Name something at the airport',
      ['Long lines', 'Delays', 'Coffee'],
      {seeded: true},
    ),
  )
  // Live and not-yet-public boards must never be searchable.
  await saveBoard(mkBoard(38, 'Name a pizza place', ['Corner shop']))
  await saveBoard(mkBoard(39, 'Name a pizza size', ['Large']))
}

// ------------------------------------------------------------------ pure helpers

test('normaliseSearch and searchTokens', () => {
  assert.equal(normaliseSearch('  Café, CRÈME-brûlée!  '), 'cafe creme brulee')
  assert.deepEqual(searchTokens('Name something PIZZA pizza x the'), ['pizza'])
  assert.deepEqual(searchTokens('a b'), [])
  assert.deepEqual(searchTokens('one two three four five six seven'), [
    'one',
    'two',
    'three',
    'four',
    'five',
  ])
  assert.deepEqual(searchTokens('x'.repeat(80)), ['x'.repeat(40)])
})

test('matchBoard: every token somewhere; answer hits flagged', () => {
  const m = matchBoard('Name a pizza topping', PIZZA, ['pizza', 'pineapple'])
  assert.equal(m.match, true)
  assert.equal(m.inPrompt, false)
  assert.deepEqual(m.hits, [true, false, false, false])
  assert.equal(
    matchBoard('Name a pizza topping', PIZZA, ['pizza']).inPrompt,
    true,
  )
  assert.equal(
    matchBoard('Name a pizza topping', PIZZA, ['sushi']).match,
    false,
  )
  assert.equal(matchBoard('Name a pizza topping', PIZZA, []).match, false)
  assert.deepEqual(matchBoard('Q', ['Olive oil', 'Olives'], ['olive']).hits, [
    true,
    true,
  ])
})

test('highlightParts marks every token occurrence, case-insensitive', () => {
  assert.deepEqual(highlightParts('Pizza and PIZZA', ['pizza']), [
    {text: 'Pizza', hit: true},
    {text: ' and ', hit: false},
    {text: 'PIZZA', hit: true},
  ])
  assert.deepEqual(highlightParts('abc', []), [{text: 'abc', hit: false}])
  assert.deepEqual(highlightParts('', ['a']), [{text: '', hit: false}])
})

test('index entries round-trip; junk is ignored', () => {
  const b = mkBoard(3, 'Q', PIZZA, {removed: ['olives']})
  const e = toIndexEntry(b)
  assert.deepEqual(e, {
    p: 'Q',
    s: 0,
    l: ['Pineapple', 'Anchovies', 'Mushrooms'],
  })
  assert.deepEqual(parseIndexEntry(JSON.stringify(e)), e)
  assert.equal(parseIndexEntry(''), null)
  assert.equal(parseIndexEntry(undefined), null)
  assert.equal(parseIndexEntry('{bad'), null)
  assert.equal(parseIndexEntry('{"p":1,"l":[]}'), null)
  assert.deepEqual(parseIndexEntry('{"p":"x","s":7,"l":["a",3]}'), {
    p: 'x',
    s: 0,
    l: ['a'],
  })
})

test('newestPublicDay and resultFor', () => {
  assert.equal(newestPublicDay(40), 37)
  assert.equal(newestPublicDay(3), 0)
  assert.equal(newestPublicDay(2), -1)
  const r = resultFor(
    mkBoard(5, 'Name a pizza topping', PIZZA, {removed: ['anchovies']}),
    ['pizza'],
  )
  assert.ok(r)
  assert.equal(r.tileCount, 3)
  assert.deepEqual(
    r.tiles.map(t => [t.rank, t.label, t.hit]),
    [
      [1, 'Pineapple', false],
      [2, 'Olives', false],
      [3, 'Mushrooms', false],
    ],
  )
  assert.equal(
    resultFor(mkBoard(5, 'Q', PIZZA, {removed: ['olives']}), ['olives']),
    null,
  )
})

// ------------------------------------------------------------------ route

test('search: validation', async () => {
  err(await search(''), 400, 'empty')
  err(await search('a'), 400, 'empty')
  err(await search('name the something'), 400, 'empty')
  err(await search('x'.repeat(201)), 400, 'too_long')
})

test('search: nothing is public on a new subreddit', async () => {
  const r = ok(await search('phone'))
  assert.deepEqual(r.results, [])
  assert.equal(r.newestDay, -1)
})

test('search: question and answer matches over public boards only', async () => {
  await fortyDays()
  const r = ok(await search('Pizza'))
  assert.equal(r.query, 'Pizza')
  assert.equal(r.newestDay, 37)
  assert.equal(r.partial, false)
  // The question match ranks above the answer-only match; days 38 and 39 never show.
  assert.deepEqual(
    r.results.map(x => [x.day, x.inPrompt]),
    [
      [12, true],
      [20, false],
    ],
  )
  assert.deepEqual(
    r.results[1]?.tiles.filter(t => t.hit).map(t => t.label),
    ['Pizza'],
  )
  // Words spread over the question and an answer.
  const combo = ok(await search('topping pineapple'))
  assert.deepEqual(
    combo.results.map(x => x.day),
    [12],
  )
  // Seeded boards are searchable and labelled.
  const air = ok(await search('airport'))
  assert.equal(air.results[0]?.seeded, true)
  assert.deepEqual(ok(await search('sushi')).results, [])
})

test('search: an old board for a question still being played never shows', async () => {
  await fortyDays()
  assert.deepEqual(
    ok(await search('topping')).results.map(x => x.day),
    [12],
  )
  // The same question comes round again on the live board (seed rotation).
  await saveBoard(
    mkBoard(39, 'Name a pizza topping people argue about!', PIZZA),
  )
  assert.deepEqual(ok(await search('topping')).results, [])
})

test('search: a tile removed after indexing never matches', async () => {
  await fortyDays()
  assert.equal(ok(await search('anchovies')).results.length, 1)
  assert.ok(mem.hGet(PSK.index, '12'))
  await saveBoard(
    mkBoard(12, 'Name a pizza topping people argue about', PIZZA, {
      removed: ['anchovies'],
    }),
  )
  assert.deepEqual(ok(await search('anchovies')).results, [])
  const again = ok(await search('pizza'))
  assert.ok(
    again.results[0]?.tiles.every(t => t.label !== 'Anchovies'),
    'removed tile hidden',
  )
})

test('search: the index backfills older boards in bounded steps', async () => {
  const days = BACKFILL_PER_REQUEST + 20
  await setDay(days + 3)
  for (let d = 0; d <= days; d++) {
    await saveBoard(
      mkBoard(d, `Name question number ${d}`, ['Alpha', 'Beta', 'Gamma']),
    )
  }
  const first = ok(await search('alpha'))
  assert.equal(first.partial, true)
  assert.equal(first.more, true)
  assert.equal(first.results.length, 20)
  assert.equal(first.results[0]?.day, days)
  const second = ok(await search('alpha'))
  assert.equal(second.partial, false)
  assert.equal(Object.keys(mem.hGetAll(PSK.index)).length, days + 1)
})

test('rollover indexes the board that just became public', async () => {
  await setDay(10)
  await saveBoard(mkBoard(8, 'Name a rollover question', ['Alpha', 'Beta']))
  assert.equal((await rollover(Date.now(), {force: true})).rolled, true)
  assert.equal(
    parseIndexEntry(mem.hGet(PSK.index, '8'))?.p,
    'Name a rollover question',
  )
  assert.equal(mem.hGet(PSK.index, '9'), undefined)
  assert.ok(mem.get(K.board(10)), 'the closed day has a board')
})

test('search: works logged out and is rate limited', async () => {
  as(undefined)
  ok(await search('phone'))
  as('t2_alice')
  for (let i = 0; i < SEARCHES_PER_MINUTE; i++) ok(await search('phone'))
  err(await search('phone'), 429, 'rate_limited')
})

// Feature tests: instant-load. The shared cache helpers (snapshot stripping, validation,
// expiry, version keying, size caps) are unit-tested; the ping route and the state extras are
// exercised end to end through the real router (src/server/server.ts) with the in-memory
// Redis/Reddit mocks. The feature module is imported for its side-effect registration (the
// registry index does not list it yet). Missing mock calls are patched locally and restored.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  runWithContext,
  scheduler,
  settings,
} from '@devvit/web/server'
import '../src/server/features/instant-load.ts'
import {
  instantLoadExtras,
  pingResponse,
} from '../src/server/features/instant-load.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  agoText,
  CACHE_MAX_AGE_MS,
  CACHE_MAX_CHARS,
  CACHE_MAX_ENTRIES,
  CACHE_VERSION,
  type CacheFile,
  cacheKey,
  emptyCache,
  entryKey,
  hashTag,
  INSTANT_LOAD_ID,
  InstantLoadEndpoint,
  type InstantLoadExtras,
  isFresh,
  type PingRsp,
  PROMPT_MAX_CHARS,
  parseCache,
  parseSnapshot,
  previewSummary,
  putEntry,
  type Snapshot,
  snapshotOf,
} from '../src/shared/features/instant-load.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = INSTANT_LOAD_ID
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined) {
  ctx = {
    postId: 't3_post1',
    userId,
    username: userId ? `Name_${userId}` : undefined,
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

const state = async () => ok(await get<StateRsp>(Endpoint.State))
const xOf = (s: StateRsp) => s.extras?.[ID] as InstantLoadExtras | undefined

// ------------------------------------------------------------------ fixtures

function fakeState(over: Partial<StateRsp> = {}): StateRsp {
  return {
    subreddit: 'testsub',
    username: 'Alice',
    day: 4,
    currentDay: 4,
    isCurrentDay: true,
    guess: {
      boardDay: 3,
      prompt: 'Name something you take to the beach',
      seeded: false,
      totalAnswers: 120,
      strikesMax: 3,
      strikes: 1,
      status: 'playing',
      score: 37,
      tiles: [
        {rank: 1, label: 'Towel', share: 22, found: true},
        {rank: 2, label: 'Sunscreen', share: 15, found: true},
        {rank: 3, label: null, share: null, found: false},
        {rank: 4, label: null, share: null, found: false},
      ],
      misses: ['umbrella secret'],
      history: ['hit', 'miss', 'hit'],
    },
    ask: {
      day: 4,
      prompt: 'Name a fruit',
      open: true,
      myAnswer: 'my secret answer',
      answerCount: 41,
      closesAt: 1_800_000_000_000,
    },
    streak: {current: 5, best: 9, playedToday: false},
    yourAnswer: {
      answer: 'private',
      label: 'Private',
      rank: 2,
      share: 10,
      onBoard: true,
    },
    extras: {other: {secret: 'x'}},
    ...over,
  }
}

const NOW = 1_700_000_000_000

// ------------------------------------------------------------------ pure helpers

test('cacheKey is version-keyed and namespaced', () => {
  assert.equal(cacheKey(), `agora:f:instant-load:v${CACHE_VERSION}`)
  assert.equal(cacheKey(7), 'agora:f:instant-load:v7')
  assert.notEqual(cacheKey(1), cacheKey(2))
})

test('hashTag is stable, short and does not leak the input', () => {
  const a = hashTag('t2_alice')
  assert.match(a, /^[0-9a-f]{8}$/)
  assert.equal(a, hashTag('t2_alice'))
  assert.notEqual(a, hashTag('t2_bob'))
  assert.ok(!a.includes('alice'))
  assert.equal(hashTag(''), '811c9dc5')
})

test('entryKey separates users and posts, logged-out users share "anon"', () => {
  assert.equal(entryKey('t3_a', null), 't3_a|anon')
  assert.equal(entryKey('t3_a', undefined), 't3_a|anon')
  assert.notEqual(entryKey('t3_a', 't2_x'), entryKey('t3_a', 't2_y'))
  assert.notEqual(entryKey('t3_a', 't2_x'), entryKey('t3_b', 't2_x'))
  assert.ok(!entryKey('t3_a', 't2_x').includes('t2_x'))
})

test('snapshotOf keeps the preview fields and strips anything personal', () => {
  const snap = snapshotOf(fakeState())
  assert.deepEqual(snap, {
    subreddit: 'testsub',
    day: 4,
    currentDay: 4,
    isCurrentDay: true,
    guess: {
      prompt: 'Name something you take to the beach',
      status: 'playing',
      score: 37,
      found: 2,
      tiles: 4,
      strikes: 1,
      strikesMax: 3,
      seeded: false,
    },
    ask: {
      prompt: 'Name a fruit',
      open: true,
      answered: true,
      answerCount: 41,
      closesAt: 1_800_000_000_000,
    },
    streak: 5,
  })
  const json = JSON.stringify(snap)
  for (const secret of [
    'Alice',
    'my secret answer',
    'Towel',
    'Sunscreen',
    'umbrella',
    'private',
    'Private',
    'extras',
  ]) {
    assert.ok(!json.includes(secret), secret)
  }
})

test('snapshotOf handles no board and clips long prompts', () => {
  const long = 'x'.repeat(500)
  const s = fakeState({guess: null})
  s.ask = {...s.ask, prompt: long, myAnswer: null}
  const snap = snapshotOf(s)
  assert.equal(snap.guess, null)
  assert.equal(snap.ask.answered, false)
  assert.equal(snap.ask.prompt.length, PROMPT_MAX_CHARS)
  assert.ok(snap.ask.prompt.endsWith('…'))
})

test('parseSnapshot round-trips a valid snapshot and rejects junk', () => {
  const snap = snapshotOf(fakeState())
  assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(snap))), snap)
  const noBoard = snapshotOf(fakeState({guess: null}))
  assert.deepEqual(parseSnapshot(noBoard), noBoard)
  for (const bad of [
    null,
    undefined,
    7,
    'x',
    [],
    {},
    {...snap, day: 'x'},
    {...snap, subreddit: 3},
    {...snap, isCurrentDay: 'yes'},
    {...snap, ask: null},
    {...snap, ask: {...snap.ask, open: 'no'}},
    {...snap, ask: {...snap.ask, answerCount: Number.NaN}},
    {...snap, guess: {...snap.guess, status: 'cheating'}},
    {...snap, guess: {...snap.guess, tiles: 'eight'}},
    {...snap, guess: 'board'},
    {...snap, guess: undefined},
  ]) {
    assert.equal(parseSnapshot(bad), null, JSON.stringify(bad))
  }
})

test('parseSnapshot clamps inconsistent numbers', () => {
  const snap = snapshotOf(fakeState())
  const odd = {
    ...snap,
    day: -3,
    guess: {...snap.guess, found: 99, tiles: 8, strikes: 10, strikesMax: 3},
  }
  const out = parseSnapshot(odd)
  assert.ok(out?.guess)
  assert.equal(out.day, 0)
  assert.equal(out.guess.found, 8)
  assert.equal(out.guess.strikes, 3)
})

test('isFresh enforces the 6h window and tolerates small clock skew', () => {
  assert.equal(CACHE_MAX_AGE_MS, 6 * 60 * 60 * 1000)
  assert.ok(isFresh(NOW, NOW))
  assert.ok(isFresh(NOW - CACHE_MAX_AGE_MS, NOW))
  assert.ok(!isFresh(NOW - CACHE_MAX_AGE_MS - 1, NOW))
  assert.ok(isFresh(NOW + 30_000, NOW))
  assert.ok(!isFresh(NOW + 10 * 60_000, NOW))
  assert.ok(isFresh(NOW - 2 * 60_000, NOW, 3 * 60_000))
  assert.ok(!isFresh(NOW - 4 * 60_000, NOW, 3 * 60_000))
})

test('parseCache drops malformed JSON, other versions, expired and invalid entries', () => {
  assert.deepEqual(parseCache(null, NOW), emptyCache())
  assert.deepEqual(parseCache('', NOW), emptyCache())
  assert.deepEqual(parseCache('{not json', NOW), emptyCache())
  assert.deepEqual(parseCache('"str"', NOW), emptyCache())
  assert.deepEqual(parseCache('null', NOW), emptyCache())
  const snap = snapshotOf(fakeState())
  const other = JSON.stringify({
    v: CACHE_VERSION + 1,
    entries: {a: {savedAt: NOW, snap}},
  })
  assert.deepEqual(parseCache(other, NOW).entries, {})
  const raw = JSON.stringify({
    v: CACHE_VERSION,
    entries: {
      fresh: {savedAt: NOW - 1000, snap},
      old: {savedAt: NOW - CACHE_MAX_AGE_MS - 1, snap},
      bad: {savedAt: NOW, snap: {nope: true}},
      noTime: {snap},
      nullEntry: null,
      [`${'k'.repeat(81)}`]: {savedAt: NOW, snap},
    },
  })
  const out = parseCache(raw, NOW)
  assert.deepEqual(Object.keys(out.entries), ['fresh'])
  assert.deepEqual(out.entries.fresh?.snap, snap)
  // A shorter (server-tuned) max age expires more.
  assert.deepEqual(Object.keys(parseCache(raw, NOW, 500).entries), [])
})

test('putEntry replaces, evicts expired + oldest, and caps the entry count', () => {
  const snap = snapshotOf(fakeState())
  let cache: CacheFile = emptyCache()
  for (let i = 0; i < CACHE_MAX_ENTRIES + 5; i++) {
    cache = putEntry(cache, `p${i}`, snap, NOW + i * 1000).cache
  }
  const keys = Object.keys(cache.entries)
  assert.equal(keys.length, CACHE_MAX_ENTRIES)
  assert.ok(!keys.includes('p0'))
  assert.ok(keys.includes(`p${CACHE_MAX_ENTRIES + 4}`))
  // Re-saving a key replaces it (no duplicates) and makes it the newest.
  const later = NOW + 100_000
  const re = putEntry(cache, 'p10', snap, later).cache
  assert.equal(Object.keys(re.entries).length, CACHE_MAX_ENTRIES)
  assert.equal(re.entries.p10?.savedAt, later)
  // Entries past max age are dropped on the next write.
  const far = putEntry(re, 'new', snap, later + CACHE_MAX_AGE_MS - 50_000).cache
  assert.deepEqual(Object.keys(far.entries).sort(), ['new', 'p10'])
})

test('putEntry keeps the JSON under the size cap', () => {
  const snap = snapshotOf(fakeState())
  let cache = emptyCache()
  let json = ''
  for (let i = 0; i < 10; i++) {
    ;({cache, json} = putEntry(cache, `p${i}`, snap, NOW + i, {maxChars: 1500}))
    assert.ok(json.length <= 1500, `${json.length}`)
    assert.deepEqual(JSON.parse(json), cache)
  }
  assert.ok(cache.entries.p9, 'newest entry is kept')
  assert.ok(Object.keys(cache.entries).length < 10)
  // Default cap fits a full set of maximal entries.
  const big = snapshotOf(
    fakeState({
      ask: {...fakeState().ask, prompt: 'y'.repeat(400)},
    }),
  )
  let all = emptyCache()
  for (let i = 0; i < CACHE_MAX_ENTRIES; i++) {
    ;({cache: all, json} = putEntry(all, `t3_${i}|deadbeef`, big, NOW + i))
  }
  assert.ok(json.length <= CACHE_MAX_CHARS)
  // A cap too small for even one entry yields an empty cache instead of an oversized one.
  const tiny = putEntry(emptyCache(), 'p', snap, NOW, {maxChars: 10})
  assert.deepEqual(tiny.cache.entries, {})
})

test('agoText formats ages', () => {
  assert.equal(agoText(0), 'just now')
  assert.equal(agoText(59_000), 'just now')
  assert.equal(agoText(Number.NaN), 'just now')
  assert.equal(agoText(5 * 60_000), '5m ago')
  assert.equal(agoText(59 * 60_000), '59m ago')
  assert.equal(agoText(2 * 3_600_000 + 10 * 60_000), '2h ago')
})

test('previewSummary describes progress without spoilers', () => {
  const s = snapshotOf(fakeState())
  assert.equal(
    previewSummary(s),
    '2 of 4 found · 2 strikes left · 37 pts · 41 answers collected',
  )
  const one = snapshotOf(fakeState())
  assert.ok(one.guess)
  one.guess.strikes = 2
  one.ask.answerCount = 1
  assert.match(previewSummary(one), /1 strike left/)
  assert.match(previewSummary(one), /1 answer collected/)
  const won = snapshotOf(fakeState())
  assert.ok(won.guess)
  won.guess.status = 'won'
  assert.match(previewSummary(won), /^Won: 2 of 4 · 37 pts/)
  const lost = snapshotOf(fakeState())
  assert.ok(lost.guess)
  lost.guess.status = 'lost'
  assert.match(previewSummary(lost), /^Finished: 2 of 4/)
  const noBoard: Snapshot = snapshotOf(fakeState({guess: null}))
  assert.equal(previewSummary(noBoard), 'You answered · 41 answers collected')
  noBoard.ask.answered = false
  noBoard.ask.answerCount = 0
  assert.equal(previewSummary(noBoard), 'Answers open')
})

test('pingResponse / instantLoadExtras are well-formed', () => {
  assert.deepEqual(pingResponse({currentDay: 5}, NOW), {
    ok: true,
    now: NOW,
    currentDay: 5,
  })
  assert.equal(pingResponse({currentDay: Number.NaN}, NOW).currentDay, 0)
  assert.equal(pingResponse({currentDay: -1}, NOW).currentDay, 0)
  assert.deepEqual(instantLoadExtras(), {
    v: CACHE_VERSION,
    maxAgeMs: CACHE_MAX_AGE_MS,
  })
})

// ------------------------------------------------------------------ routes

test('ping answers logged-in and logged-out players with the live day', async () => {
  const s = await state()
  const before = Date.now()
  const r = ok(await get<PingRsp>(InstantLoadEndpoint.Ping))
  assert.equal(r.ok, true)
  assert.equal(r.currentDay, s.currentDay)
  assert.ok(r.now >= before && r.now <= Date.now() + 5)
  as(undefined)
  const anon = ok(await get<PingRsp>(InstantLoadEndpoint.Ping))
  assert.equal(anon.currentDay, s.currentDay)
  // Nothing user specific in the probe.
  assert.deepEqual(Object.keys(anon).sort(), ['currentDay', 'now', 'ok'])
})

test('ping reads and writes nothing in redis', async () => {
  const data = (mem as unknown as {data: Map<string, unknown>}).data
  const keysBefore = [...data.keys()].sort()
  const versions = new Map(mem.versions)
  await get(InstantLoadEndpoint.Ping)
  await get(InstantLoadEndpoint.Ping)
  assert.deepEqual([...data.keys()].sort(), keysBefore)
  assert.deepEqual(new Map(mem.versions), versions)
  for (const k of data.keys())
    assert.ok(!k.startsWith('agora:f:instant-load:'), k)
})

test('ping rejects POST', async () => {
  const r = await post<ErrorRsp>(InstantLoadEndpoint.Ping, {})
  assert.notEqual(r.status, 200)
})

test('state carries the cache version + max age for every viewer', async () => {
  const s = await state()
  assert.deepEqual(xOf(s), {v: CACHE_VERSION, maxAgeMs: CACHE_MAX_AGE_MS})
  as(undefined)
  const anon = await state()
  assert.deepEqual(xOf(anon), {v: CACHE_VERSION, maxAgeMs: CACHE_MAX_AGE_MS})
})

test('a real StateRsp snapshots and round-trips through the cache', async () => {
  const s = await state()
  const snap = snapshotOf(s)
  assert.equal(snap.day, s.day)
  assert.equal(snap.subreddit, s.subreddit)
  const {json} = putEntry(
    emptyCache(),
    entryKey('t3_post1', 't2_alice'),
    snap,
    NOW,
  )
  const back = parseCache(json, NOW + 60_000)
  assert.deepEqual(back.entries[entryKey('t3_post1', 't2_alice')]?.snap, snap)
  // A guess still works with the feature registered (no interference with the core).
  if (s.guess && s.guess.status === 'playing') {
    const g = await post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: 'zzzq'})
    assert.equal(g.status, 200, JSON.stringify(g.body))
  }
})

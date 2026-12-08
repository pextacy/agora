// Feature tests: perfect-gallery. Pure helpers are unit-tested; the route and the finish hook run
// end to end through src/server/server.ts with the in-memory mocks. The module is imported for
// its side-effect registration.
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
import '../src/server/features/perfect-gallery.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  overflow,
  PGK,
  parseEntry,
  parseGallery,
  record,
} from '../src/server/features/perfect-gallery.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  GALLERY_MAX,
  type GalleryEntry,
  galleryDate,
  isGalleryEntry,
  isPerfectGame,
  PerfectGalleryEndpoint,
  type PerfectGalleryFinishExtras,
  type PerfectGalleryRsp,
  type PerfectGalleryStateExtras,
  strikesText,
} from '../src/shared/features/perfect-gallery.ts'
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

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const label = (i: number) => labels[i] ?? ''

/** Plays `hits` then misses until the game ends; returns the last response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const xOf = <T>(r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as T | undefined

const ID = 'perfect-gallery'
const list = () =>
  get<PerfectGalleryRsp | ErrorRsp>(PerfectGalleryEndpoint.List)

const entry = (
  day: number,
  over: Partial<GalleryEntry> = {},
): GalleryEntry => ({
  day,
  prompt: `Prompt ${day}`,
  at: 1000 + day,
  strikes: 0,
  strikesMax: 3,
  score: 100,
  tiles: 8,
  seeded: false,
  ...over,
})

// ------------------------------------------------------------------ pure helpers

test('isPerfectGame needs a won game with every tile found', () => {
  const tiles = (found: boolean[]) =>
    found.map((f, i) => ({rank: i + 1, label: 'x', share: 1, found: f}))
  assert.ok(isPerfectGame({status: 'won', tiles: tiles([true, true])}))
  assert.ok(!isPerfectGame({status: 'lost', tiles: tiles([true, true])}))
  assert.ok(!isPerfectGame({status: 'won', tiles: tiles([true, false])}))
  assert.ok(!isPerfectGame({status: 'won', tiles: []}))
})

test('strikesText and galleryDate', () => {
  assert.equal(strikesText(0), 'No strikes')
  assert.equal(strikesText(1), '1 strike')
  assert.equal(strikesText(2), '2 strikes')
  assert.equal(strikesText(Number.NaN), 'No strikes')
  assert.equal(galleryDate(Date.UTC(2026, 11, 8, 23)), '8 Dec 2026')
  assert.equal(galleryDate(Number.NaN), '')
})

test('entries are validated, sorted newest first and capped oldest first', () => {
  assert.ok(isGalleryEntry(entry(3)))
  assert.ok(!isGalleryEntry({...entry(3), day: 0}))
  assert.ok(!isGalleryEntry({...entry(3), strikes: -1}))
  assert.ok(!isGalleryEntry({...entry(3), prompt: 5}))
  assert.ok(!isGalleryEntry(null))
  assert.equal(parseEntry('{bad'), null)
  assert.equal(parseEntry(undefined), null)
  const g = parseGallery({
    '2': JSON.stringify(entry(2)),
    '9': JSON.stringify(entry(9)),
    '5': JSON.stringify(entry(5)),
    '7': 'junk',
  })
  assert.deepEqual(
    g.map(e => e.day),
    [9, 5, 2],
  )
  assert.deepEqual(overflow(['10', '2', '30', '4'], 2), ['2', '4'])
  assert.deepEqual(overflow(['1'], 2), [])
})

test('record keeps one entry per day and at most GALLERY_MAX', async () => {
  for (let d = 1; d <= GALLERY_MAX + 5; d++) {
    await record('t2_x', entry(d))
  }
  const key = PGK.gallery('t2_x')
  assert.equal(mem.hLen(key), GALLERY_MAX)
  assert.equal(mem.hGet(key, '1'), undefined)
  assert.ok(mem.hGet(key, String(GALLERY_MAX + 5)))
  assert.equal(mem.ttls.get(key), userDataTtlSeconds)
  const n = await record('t2_x', entry(GALLERY_MAX + 5, {score: 7}))
  assert.equal(n, GALLERY_MAX)
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out users get 401 and no extras', async () => {
  as(undefined)
  err(await list(), 401, 'login_required')
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
})

test('an empty gallery', async () => {
  const s = await state()
  assert.deepEqual(s.extras?.[ID] as PerfectGalleryStateExtras, {count: 0})
  const r = ok(await list())
  assert.deepEqual(r, {entries: [], flawless: 0})
})

test('a perfect board is recorded with prompt, strikes and score', async () => {
  ok(await guess('Volcano'))
  const last = await play(labels)
  assert.equal(last.state.status, 'won')
  const x = xOf<PerfectGalleryFinishExtras>(last)
  assert.ok(x)
  assert.equal(x.count, 1)
  assert.equal(x.added.day, 1)
  assert.equal(x.added.prompt, last.state.prompt)
  assert.equal(x.added.strikes, 1)
  assert.equal(x.added.tiles, 8)
  assert.equal(x.added.score, last.finalScore)
  const r = ok(await list())
  assert.equal(r.entries.length, 1)
  assert.equal(r.flawless, 0)
  const s = await state()
  assert.deepEqual(s.extras?.[ID], {count: 1})
})

test('a lost game is not recorded', async () => {
  const last = await play([label(0)])
  assert.equal(last.state.status, 'lost')
  assert.equal(xOf(last), undefined)
  assert.equal(ok(await list()).entries.length, 0)
})

test('players only see their own gallery', async () => {
  await play(labels)
  as('t2_bob')
  assert.equal(ok(await list()).entries.length, 0)
})

test('the route is rate-limited', async () => {
  for (let i = 0; i < 30; i++) ok(await list())
  err(await list(), 429, 'rate_limited')
})

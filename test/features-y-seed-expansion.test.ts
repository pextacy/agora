// Feature tests: seed-expansion. Every seed question (prologue + rotation) is validated: count
// (at least 60 days), ids, unique and short prompt texts, a known theme, label length, and seeded
// boards whose shares add up sensibly. The moderators' runway route is exercised end to end
// through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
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
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'
import '../src/server/features/seed-expansion.ts'
import {seedBoard} from '../src/cluster/index.ts'
import {limits, prompts, type SeedPrompt} from '../src/server/config.ts'
import {
  READS_PER_MINUTE,
  seedForDay,
  themeCounts,
  upcoming,
} from '../src/server/features/seed-expansion.ts'
import {K} from '../src/server/keys.ts'
import {CATEGORIES, isCategory} from '../src/shared/features/content.ts'
import {
  type RunwayRsp,
  runwayHeadline,
  SeedExpansionEndpoint,
  type SeedExpansionExtras,
  seedRunway,
} from '../src/shared/features/seed-expansion.ts'

const ID = 'seed-expansion'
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

const state = async () => ok(await get<StateRsp>(Endpoint.State))

const runway = () => get<RunwayRsp | ErrorRsp>(SeedExpansionEndpoint.Runway)
const all: readonly SeedPrompt[] = [prompts.prologue, ...prompts.prompts]
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

// ------------------------------------------------------------------ seed content

test('the rotation covers at least 60 days with contiguous ids', () => {
  assert.ok(prompts.prompts.length >= 60, `${prompts.prompts.length} seeds`)
  assert.equal(prompts.prompts.length, 90)
  for (const [i, p] of prompts.prompts.entries()) {
    assert.equal(p.id, `p${String(i + 1).padStart(2, '0')}`)
  }
  // Days 1..N each ask a different seed question.
  const asked = new Set<string>()
  for (let d = 1; d <= prompts.prompts.length; d++) asked.add(seedForDay(d).id)
  assert.equal(asked.size, prompts.prompts.length)
  assert.equal(seedForDay(prompts.prompts.length + 1).id, 'p01')
})

test('prompt texts are unique (ignoring case and punctuation), short and plain', () => {
  const seen = new Map<string, string>()
  for (const p of all) {
    const n = norm(p.prompt)
    assert.ok(!seen.has(n), `${p.id} repeats ${seen.get(n)}`)
    seen.set(n, p.id)
    assert.ok(p.prompt.length >= 12 && p.prompt.length <= 70, p.id)
    assert.ok(!p.prompt.includes('—'), `${p.id} has an em dash`)
    assert.ok(!p.prompt.includes('!'), `${p.id} has an exclamation mark`)
    assert.equal(p.prompt, p.prompt.trim(), p.id)
  }
})

test('every seed has a known theme and every theme has at least 8 questions', () => {
  for (const p of all) assert.ok(isCategory(p.category), `${p.id} theme`)
  const counts = themeCounts()
  assert.deepEqual(counts.map(c => c.theme).sort(), [...CATEGORIES].sort())
  for (const c of counts) assert.ok(c.count >= 8, `${c.theme}: ${c.count}`)
  assert.equal(
    counts.reduce((s, c) => s + c.count, 0),
    prompts.prompts.length,
  )
})

test('seed answers are short, unique per board, counted and sorted', () => {
  for (const p of all) {
    assert.ok(p.seed.length >= limits.boardSize + 2, p.id)
    const labels = p.seed.map(([l]) => norm(l))
    assert.equal(new Set(labels).size, labels.length, `${p.id} duplicate`)
    for (const [i, [label, count]] of p.seed.entries()) {
      assert.ok(label.length >= 2, `${p.id} "${label}"`)
      assert.ok(
        [...label].length <= limits.answerMaxLength,
        `${p.id} "${label}"`,
      )
      assert.ok(Number.isInteger(count) && count > 0, `${p.id} "${label}"`)
      const prev = p.seed[i - 1]
      if (prev) assert.ok(prev[1] >= count, `${p.id} order at "${label}"`)
    }
    const total = p.seed.reduce((s, [, c]) => s + c, 0)
    assert.ok(total >= 90 && total <= 130, `${p.id} total ${total}`)
  }
})

test('seeded boards have sensible shares', () => {
  for (const p of all) {
    const {tiles, total} = seedBoard(p.seed, limits.boardSize)
    assert.equal(tiles.length, limits.boardSize, p.id)
    const shares = tiles.map(t => t.share)
    const sum = shares.reduce((s, x) => s + x, 0)
    // The top 8 hold most of the crowd but never more than all of it.
    assert.ok(sum >= 70 && sum <= 100, `${p.id} top-8 shares sum to ${sum}`)
    assert.ok(
      shares.every(s => s >= 1),
      `${p.id} has a 0% tile`,
    )
    for (let i = 1; i < shares.length; i++) {
      assert.ok((shares[i - 1] ?? 0) >= (shares[i] ?? 0), `${p.id} share order`)
    }
    // A #1 answer between 15% and 45%: a clear favourite, never a one-answer board.
    assert.ok(
      (shares[0] ?? 0) >= 15 && (shares[0] ?? 0) <= 45,
      `${p.id} #1 share ${shares[0]}`,
    )
    assert.equal(
      total,
      p.seed.reduce((s, [, c]) => s + c, 0),
      p.id,
    )
  }
})

// ------------------------------------------------------------------ pure helpers

test('seedRunway and runwayHeadline', () => {
  assert.deepEqual(seedRunway(1, 90), {loop: 1, freshDaysLeft: 89})
  assert.deepEqual(seedRunway(90, 90), {loop: 1, freshDaysLeft: 0})
  assert.deepEqual(seedRunway(91, 90), {loop: 2, freshDaysLeft: 0})
  assert.deepEqual(seedRunway(181, 90), {loop: 3, freshDaysLeft: 0})
  assert.deepEqual(seedRunway(0, 90), {loop: 1, freshDaysLeft: 0})
  assert.deepEqual(seedRunway(5, 0), {loop: 1, freshDaysLeft: 0})
  assert.equal(runwayHeadline(0), 'Every seed question has been asked')
  assert.equal(runwayHeadline(1), '1 day of fresh questions left')
  assert.equal(runwayHeadline(29), '29 days of fresh questions left')
})

test('upcoming: queued questions first, then the seed of each day', () => {
  const next = upcoming(10, ['Mod question one', 'Mod question two'], 4)
  assert.deepEqual(
    next.map(n => [n.day, n.source]),
    [
      [11, 'queue'],
      [12, 'queue'],
      [13, 'seed'],
      [14, 'seed'],
    ],
  )
  assert.equal(next[0]?.prompt, 'Mod question one')
  assert.equal(next[0]?.theme, null)
  assert.equal(next[2]?.prompt, prompts.prompts[12]?.prompt)
  assert.equal(next[2]?.theme, prompts.prompts[12]?.category)
  assert.equal(upcoming(89, [], 3)[1]?.prompt, prompts.prompts[0]?.prompt)
})

// ------------------------------------------------------------------ routes

test('runway: login and moderator required', async () => {
  as(undefined)
  err(await runway(), 401, 'login_required')
  as('t2_alice')
  err(await runway(), 403, 'blocked')
})

test('runway: a moderator sees the fresh days left, themes and the next days', async () => {
  mods = ['name_t2_mod']
  as('t2_mod')
  await redis.zAdd(K.promptQueue, {member: 'Name a queued question', score: 1})
  const r = ok(await runway())
  assert.equal(r.currentDay, 1)
  assert.equal(r.seedTotal, 90)
  assert.equal(r.loop, 1)
  assert.equal(r.freshDaysLeft, 89)
  assert.equal(r.queued, 1)
  assert.equal(r.themes.length, CATEGORIES.length)
  assert.equal(r.next.length, 5)
  assert.deepEqual(r.next[0], {
    day: 2,
    prompt: 'Name a queued question',
    source: 'queue',
    theme: null,
  })
  assert.equal(r.next[1]?.prompt, prompts.prompts[2]?.prompt)

  await redis.set(K.currentDay, '95')
  const later = ok(await runway())
  assert.equal(later.loop, 2)
  assert.equal(later.freshDaysLeft, 0)
})

test('runway: rate limited per user', async () => {
  mods = ['name_t2_mod']
  as('t2_mod')
  for (let i = 0; i < READS_PER_MINUTE; i++) ok(await runway())
  err(await runway(), 429, 'rate_limited')
})

test('state extras: isMod hint for logged-in users only', async () => {
  const x = (s: StateRsp) => s.extras?.[ID] as SeedExpansionExtras | undefined
  assert.deepEqual(x(await state()), {isMod: false})
  mods = ['name_t2_mod']
  as('t2_mod')
  assert.deepEqual(x(await state()), {isMod: true})
  as(undefined)
  assert.equal(x(await state()), undefined)
})

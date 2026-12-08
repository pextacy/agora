// Feature "hall-of-quotes" through the real router: mod-only candidate list of the closed day's
// rare answers (moderation filter, mod decisions and board tiles applied), featuring up to 3,
// unfeaturing, the header-card state extras and the public archive. Redis/Reddit are stubbed.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, describe, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  settings,
} from '@devvit/web/server'
import '../src/server/features/hall-of-quotes.ts'
import {answerKey} from '../src/cluster/index.ts'
import type {Cluster} from '../src/cluster/types.ts'
import {rollover} from '../src/schedule/rollover.ts'
import type {StoredBoard} from '../src/server/board.ts'
import {
  ARCHIVE_MAX_DAYS,
  boardKeys,
  HQ,
  parseDay,
  parseHallDay,
  parseId,
  pickCandidates,
} from '../src/server/features/hall-of-quotes.ts'
import {K} from '../src/server/keys.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  HALL_MAX_PER_DAY,
  HALL_OF_QUOTES_ID,
  type HallActionRsp,
  type HallArchiveRsp,
  type HallCandidatesRsp,
  HallOfQuotesEndpoint,
  type HallOfQuotesExtras,
  isHallDay,
  isHallOfQuotesExtras,
} from '../src/shared/features/hall-of-quotes.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

// ------------------------------------------------------------------ harness

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

const MOD = 't2_mod'
const mods = new Set<string>([`name_${MOD}`])

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}

function patch<T extends object>(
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

type ZRangeOpts = Parameters<typeof redis.zRange>[3]

/** Redis methods the shared mock lacks (used by other features loaded through the router). */
function patchRedisExtras(): () => void {
  const zEntries = (key: string) => mem.zRange(key, 0, -1)
  return patch(redis, {
    hMGet: async (key: string, fields: string[]) =>
      fields.map(f => mem.hGet(key, f) ?? null),
    hKeys: async (key: string) => Object.keys(mem.hGetAll(key)),
    hScan: async (key: string) => ({
      cursor: 0,
      fieldValues: Object.entries(mem.hGetAll(key)).map(([field, value]) => ({
        field,
        value,
      })),
    }),
    zIncrBy: async (key: string, member: string, value: number) => {
      const next = (mem.zScore(key, member) ?? 0) + value
      mem.zAdd(key, {member, score: next})
      return next
    },
    zRemRangeByScore: async (key: string, min: number, max: number) =>
      mem.zRem(
        key,
        zEntries(key)
          .filter(x => x.score >= min && x.score <= max)
          .map(x => x.member),
      ),
    zRange: async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: ZRangeOpts,
    ) => {
      if (!opts || opts.by === 'rank') return mem.zRange(key, start, stop, opts)
      if (opts.by !== 'score') throw Error('mock: zRange by lex unsupported')
      let rows = zEntries(key).filter(
        x => x.score >= Number(start) && x.score <= Number(stop),
      )
      if (opts.reverse) rows = rows.reverse()
      if (opts.limit)
        rows = rows.slice(
          opts.limit.offset,
          opts.limit.offset + opts.limit.count,
        )
      return rows
    },
  })
}

let modLookups = 0
function patchPlatform(): () => void {
  const r1 = patch(reddit, {
    getModerators: (opts: {username?: string}) => ({
      all: async () => {
        modLookups++
        return opts.username && mods.has(opts.username.toLowerCase())
          ? [{username: opts.username}]
          : []
      },
    }),
    getUserById: async (id: string) => ({
      id,
      username: `name_${id}`,
      createdAt: new Date(Date.now() - 400 * 86_400_000),
    }),
    submitComment: async () => ({id: 't1_fake'}),
  })
  const r2 = patch(realtime, {send: async () => {}})
  const r3 = patch(settings, {
    getAll: async () => ({}),
    get: async () => undefined,
  })
  return () => {
    r3()
    r2()
    r1()
  }
}

before(async () => {
  restore.push(
    patchRedis(mem),
    patchReddit(fake),
    patchRedisExtras(),
    patchPlatform(),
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
      () => onReqLazy(req, rsp),
    )
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

const serverModule = import('../src/server/server.ts')
const onReqLazy: typeof import('../src/server/server.ts')['onReq'] = async (
  req,
  rsp,
) => (await serverModule).onReq(req, rsp)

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
  modLookups = 0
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

function ok<T>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  const body = r.body as ErrorRsp
  assert.equal(body.status, status)
  assert.equal(body.code, code)
  assert.equal(typeof body.error, 'string')
}

const answer = (a: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: a})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const hallExtras = (s: StateRsp) =>
  s.extras?.[HALL_OF_QUOTES_ID] as HallOfQuotesExtras | undefined
const candidates = () =>
  get<HallCandidatesRsp | ErrorRsp>(HallOfQuotesEndpoint.Candidates)
const feature = (day: unknown, id: unknown) =>
  post<HallActionRsp | ErrorRsp>(HallOfQuotesEndpoint.Feature, {day, id})
const unfeature = (day: unknown, id: unknown) =>
  post<HallActionRsp | ErrorRsp>(HallOfQuotesEndpoint.Unfeature, {day, id})
const archive = (offset?: number | string) =>
  get<HallArchiveRsp | ErrorRsp>(
    offset === undefined
      ? HallOfQuotesEndpoint.Archive
      : `${HallOfQuotesEndpoint.Archive}?offset=${offset}`,
  )

const RARE = ['A talking parrot', 'Grandma’s teeth', 'Soup', 'Moon rock']

/**
 * Fills day 1 with a real board (popular answers) plus rare ones, then rolls over to day 2.
 * One rare answer is written directly with a blocked word, one is rejected by mods.
 */
async function closeDayOne(): Promise<void> {
  // Eight groups of three fill the board, so the rare answers below stay off it.
  const popular = [
    'Phone',
    'Keys',
    'Wallet',
    'Glasses',
    'Charger',
    'Headphones',
    'Remote',
    'Passport',
  ]
  let n = 0
  for (let i = 0; i < 24; i++) {
    as(`t2_user${n++}`)
    ok(await answer(popular[i % popular.length] ?? 'Phone'))
  }
  for (const r of RARE) {
    as(`t2_user${n++}`)
    ok(await answer(r))
  }
  // Two players gave "Soup" (still rare at count 2).
  as(`t2_user${n++}`)
  ok(await answer('soup'))
  // Three players: not rare.
  for (let i = 0; i < 3; i++) {
    as(`t2_user${n++}`)
    ok(await answer('Umbrella'))
  }
  // Slipped past older filters: must never be offered.
  await redis.hSet(K.answers(1), {t2_sneaky: 'shit happens'})
  // Mod-rejected rare answer.
  as(`t2_user${n++}`)
  ok(await answer('Rejected thing'))
  await redis.set(
    K.modDecisions(1),
    JSON.stringify({rejected: [answerKey('Rejected thing')], merges: []}),
  )
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  assert.equal(out.toDay, 2)
}

const POST2 = 't3_post2'

// ================================================================== pure helpers

describe('hall-of-quotes helpers', () => {
  const cl = (key: string, label: string, count: number): Cluster => ({
    key,
    label,
    count,
    variants: {[key]: count},
  })

  test('pickCandidates keeps rare, clean, off-board answers, rarest first', () => {
    const out = pickCandidates(
      [
        cl('phone', 'Phone', 9),
        cl('umbrella', 'Umbrella', 3),
        cl('soup', 'Soup', 2),
        cl('zebra', 'Zebra', 1),
        cl('apple', 'Apple', 1),
        cl('apple pie', 'APPLE', 1),
        cl('key', 'Key', 1),
        cl('shit', 'Shit', 1),
        cl('mail', 'me@example.com', 1),
      ],
      new Set(['key']),
    )
    assert.deepEqual(
      out.map(c => [c.text, c.count]),
      [
        ['Apple', 1],
        ['Zebra', 1],
        ['Soup', 2],
      ],
    )
  })

  test('pickCandidates excludes clusters sharing any variant with the board', () => {
    const c: Cluster = {
      key: 'cat',
      label: 'Cat',
      count: 2,
      variants: {cat: 1, kitty: 1},
    }
    assert.equal(pickCandidates([c], new Set(['kitty'])).length, 0)
    assert.equal(pickCandidates([c], new Set(), 1).length, 0)
    assert.equal(pickCandidates([c], new Set()).length, 1)
  })

  test('boardKeys collects tile keys, aliases and removed keys', () => {
    const board: StoredBoard = {
      day: 1,
      prompt: 'p',
      seeded: false,
      total: 10,
      tiles: [
        {key: 'a', label: 'A', count: 5, share: 50, aliases: ['a', 'aa']},
      ],
      removed: ['b'],
    }
    assert.deepEqual([...boardKeys(board)].sort(), ['a', 'aa', 'b'])
    assert.equal(boardKeys(null).size, 0)
  })

  test('parseDay / parseId validate client input', () => {
    assert.equal(parseDay(3), 3)
    assert.equal(parseDay('12'), 12)
    assert.equal(parseDay(0), null)
    assert.equal(parseDay(-1), null)
    assert.equal(parseDay(1.5), null)
    assert.equal(parseDay('1e3'), null)
    assert.equal(parseDay(null), null)
    assert.equal(parseId(' soup '), 'soup')
    assert.equal(parseId(''), null)
    assert.equal(parseId('x'.repeat(121)), null)
    assert.equal(parseId('a\u0000b'), null)
    assert.equal(parseId(42), null)
  })

  test('parseHallDay tolerates bad JSON and caps quotes', () => {
    assert.equal(parseHallDay('{nope', 1), null)
    assert.equal(parseHallDay(null, 1), null)
    const many = {
      prompt: 'P',
      quotes: [
        ...Array.from({length: 5}, (_, i) => ({id: `q${i}`, text: 'T', at: 1})),
        {id: 1, text: 'bad'},
      ],
    }
    const rec = parseHallDay(JSON.stringify(many), 4)
    assert.ok(rec)
    assert.equal(rec.day, 4)
    assert.equal(rec.quotes.length, HALL_MAX_PER_DAY)
  })

  test('shared type guards', () => {
    assert.ok(isHallDay({day: 1, prompt: 'p', quotes: [{id: 'a', text: 'A'}]}))
    assert.ok(!isHallDay({day: 0, prompt: 'p', quotes: []}))
    assert.ok(
      isHallOfQuotesExtras({
        day: 1,
        prompt: 'p',
        quotes: [],
        isMod: false,
        canCurate: false,
      }),
    )
    assert.ok(!isHallOfQuotesExtras({day: 1, prompt: 'p', quotes: [{}]}))
  })
})

// ================================================================== routes

describe('hall-of-quotes routes', () => {
  test('candidates: login required, mods only, no closed day yet', async () => {
    as(undefined)
    err(await candidates(), 401, 'login_required')
    as('t2_alice')
    err(await candidates(), 403, 'blocked')
    as(MOD)
    err(await candidates(), 404, 'no_board')
  })

  test('candidates list the closed day’s rare, filtered answers only', async () => {
    await closeDayOne()
    as(MOD, POST2)
    const c = ok(await candidates())
    assert.equal(c.day, 1)
    assert.equal(c.max, HALL_MAX_PER_DAY)
    assert.ok(c.prompt.length > 0)
    assert.ok(c.totalAnswers >= 30)
    const texts = c.candidates.map(x => x.text)
    assert.deepEqual(new Set(texts), new Set(RARE))
    // Singletons first, then the pair.
    assert.equal(c.candidates.at(-1)?.text, 'Soup')
    assert.equal(c.candidates.at(-1)?.count, 2)
    for (const banned of ['Phone', 'Umbrella', 'Rejected thing']) {
      assert.ok(!texts.includes(banned), banned)
    }
    assert.ok(!texts.some(t => /shit/i.test(t)))
    assert.ok(c.candidates.every(x => !x.featured))
    assert.deepEqual(c.featured, [])
    // Nothing about who answered leaks.
    assert.ok(!JSON.stringify(c).includes('t2_user'))
    // Cached with a short TTL.
    assert.equal(mem.ttls.get(HQ.candidates(1)), 60)
  })

  test('feature: validates, caps at 3, is idempotent and shows in state', async () => {
    await closeDayOne()
    as(MOD, POST2)
    const c = ok(await candidates())
    const ids = c.candidates.map(x => x.id)
    assert.ok(ids.length >= 4)

    err(await feature(1, ''), 400, 'empty')
    err(await feature('x', ids[0]), 400, 'empty')
    err(await feature(2, ids[0]), 409, 'closed')
    err(await feature(1, 'not-a-candidate'), 404, 'not_found')
    err(await feature(1, answerKey('Phone')), 404, 'not_found')

    let r = ok(await feature(1, ids[0]))
    assert.equal(r.featured.length, 1)
    r = ok(await feature(1, ids[0]))
    assert.equal(r.featured.length, 1, 'featuring twice is a no-op')
    ok(await feature(1, ids[1]))
    r = ok(await feature(1, ids[2]))
    assert.equal(r.featured.length, 3)
    err(await feature(1, ids[3]), 409, 'blocked')

    const stored = parseHallDay(mem.get(HQ.day(1)), 1)
    assert.ok(stored)
    assert.equal(stored.quotes.length, 3)
    assert.ok(!JSON.stringify(stored).includes('t2_'), 'no user ids stored')
    assert.ok(stored.prompt.length > 0)

    const again = ok(await candidates())
    assert.equal(again.candidates.filter(x => x.featured).length, 3)

    // Players on today's post see the quotes anonymously.
    as('t2_alice', POST2)
    const x = hallExtras(await state())
    assert.ok(x && isHallOfQuotesExtras(x))
    assert.equal(x.day, 1)
    assert.equal(x.quotes.length, 3)
    assert.equal(x.isMod, false)
    assert.equal(x.canCurate, false)
    assert.deepEqual(
      x.quotes.map(q => q.text),
      r.featured.map(q => q.text),
    )
    // Logged-out viewers too.
    as(undefined, POST2)
    assert.equal(hallExtras(await state())?.quotes.length, 3)
    // Yesterday's post (board of day 0) shows nothing.
    as('t2_alice', 't3_post1')
    assert.equal(hallExtras(await state()), undefined)
    // Mods get the curate hint on today's post.
    as(MOD, POST2)
    const mx = hallExtras(await state())
    assert.equal(mx?.isMod, true)
    assert.equal(mx?.canCurate, true)
  })

  test('feature / unfeature: mods only, login required', async () => {
    await closeDayOne()
    as(undefined, POST2)
    err(await feature(1, 'soup'), 401, 'login_required')
    err(await unfeature(1, 'soup'), 401, 'login_required')
    as('t2_alice', POST2)
    err(await feature(1, 'soup'), 403, 'blocked')
    err(await unfeature(1, 'soup'), 403, 'blocked')
    assert.equal(mem.get(HQ.day(1)), undefined)
  })

  test('state extras are omitted for players when nothing is featured', async () => {
    await closeDayOne()
    as('t2_alice', POST2)
    assert.equal(hallExtras(await state()), undefined)
    // Logged-out viewers never trigger a moderator lookup.
    as(undefined, POST2)
    const before = modLookups
    assert.equal(hallExtras(await state()), undefined)
    assert.equal(modLookups, before)
    as(MOD, POST2)
    const x = hallExtras(await state())
    assert.ok(x)
    assert.deepEqual(x.quotes, [])
    assert.equal(x.canCurate, true)
  })

  test('unfeature removes a quote and empties the archive entry', async () => {
    await closeDayOne()
    as(MOD, POST2)
    const id = ok(await candidates()).candidates[0]?.id ?? ''
    ok(await feature(1, id))
    assert.equal(ok(await archive()).total, 1)
    err(await unfeature(2, id), 400, 'empty')
    err(await unfeature(0, id), 400, 'empty')
    const r = ok(await unfeature(1, id))
    assert.deepEqual(r.featured, [])
    // Unfeaturing again is harmless.
    ok(await unfeature(1, id))
    const a = ok(await archive())
    assert.equal(a.total, 0)
    assert.deepEqual(a.days, [])
  })

  test('archive is public, newest first and paged', async () => {
    // 12 archived days written directly (older days can no longer be featured via the API).
    for (let d = 1; d <= 12; d++) {
      await redis.set(
        HQ.day(d),
        JSON.stringify({
          day: d,
          prompt: `Prompt ${d}`,
          quotes: [{id: `q${d}`, text: `Quote ${d}`, at: d}],
        }),
      )
      await redis.zAdd(HQ.index, {member: String(d), score: d})
    }
    as(undefined)
    const p1 = ok(await archive())
    assert.equal(p1.total, 12)
    assert.equal(p1.days.length, 10)
    assert.equal(p1.days[0]?.day, 12)
    assert.equal(p1.days[0]?.quotes[0]?.text, 'Quote 12')
    assert.equal(p1.nextOffset, 10)
    const p2 = ok(await archive(10))
    assert.deepEqual(
      p2.days.map(d => d.day),
      [2, 1],
    )
    assert.equal(p2.nextOffset, null)
    // Bad offsets fall back to the first page.
    assert.equal(ok(await archive('-3')).days[0]?.day, 12)
    assert.equal(ok(await archive('abc')).days[0]?.day, 12)
    assert.deepEqual(ok(await archive(999)).days, [])
  })

  test('feature rate limit', async () => {
    await closeDayOne()
    as(MOD, POST2)
    const id = ok(await candidates()).candidates[0]?.id ?? ''
    let limited = false
    for (let i = 0; i < 25; i++) {
      const r = await (i % 2 === 0 ? feature(1, id) : unfeature(1, id))
      if (r.status === 429) {
        err(r, 429, 'rate_limited')
        limited = true
        break
      }
      ok(r)
    }
    assert.ok(limited)
  })

  test('archive is trimmed to the newest days', async () => {
    // Older entries (scores below day 1) fill the archive to the cap.
    for (let i = 0; i < ARCHIVE_MAX_DAYS; i++) {
      mem.zAdd(HQ.index, {member: `old${i}`, score: i / ARCHIVE_MAX_DAYS})
    }
    await closeDayOne()
    as(MOD, POST2)
    const id = ok(await candidates()).candidates[0]?.id ?? ''
    ok(await feature(1, id))
    assert.equal(mem.zCard(HQ.index), ARCHIVE_MAX_DAYS)
    assert.equal(mem.zScore(HQ.index, '1'), 1)
    assert.equal(mem.zScore(HQ.index, 'old0'), undefined)
  })

  test('a corrupt record does not break state', async () => {
    await closeDayOne()
    mem.set(HQ.day(1), '{broken')
    as('t2_alice', POST2)
    const s = await state()
    assert.equal(hallExtras(s), undefined)
    assert.ok(s.guess)
  })
})

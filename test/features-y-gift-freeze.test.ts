// Feature "gift-freeze" through the real router: moving one banked freeze between two
// streak-freeze banks (checked through streak-freeze's own state extras), the weekly limit,
// recipient lookup (recent leaderboards, then Reddit + a streak record), refunds on failure and
// concurrent sends. Redis/Reddit are stubbed.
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
  scheduler,
  settings,
} from '@devvit/web/server'
import {prompts} from '../src/server/config.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'
import '../src/server/features/gift-freeze.ts'
import '../src/server/features/streak-freeze.ts'
import {FREEZE_KEY, GK, parseGift} from '../src/server/features/gift-freeze.ts'
import {IK} from '../src/server/features/inbox.ts'
import {K} from '../src/server/keys.ts'
import {
  GIFT_COOLDOWN_MS,
  GiftFreezeEndpoint,
  type GiftFreezeMeRsp,
  type GiftFreezeSendRsp,
  untilText,
} from '../src/shared/features/gift-freeze.ts'
import {
  STREAK_FREEZE_ID,
  STREAK_FREEZE_MAX,
  type StreakFreezeState,
} from '../src/shared/features/streak-freeze.ts'

// ------------------------------------------------------------------ harness

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

const MOD = 't2_mod'
const mods = new Set<string>([`name_${MOD}`])
/** Lower-case username -> user id that getUserByUsername knows. */
const redditUsers = new Map<string, string>()
let redditDown = false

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
      const lo = start === '-inf' ? -Infinity : Number(start)
      const hi = stop === '+inf' || stop === 'inf' ? Infinity : Number(stop)
      let rows = zEntries(key).filter(x => x.score >= lo && x.score <= hi)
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

function patchPlatform(): () => void {
  const r1 = patch(reddit, {
    getModerators: (opts: {username?: string}) => ({
      all: async () =>
        opts.username && mods.has(opts.username.toLowerCase())
          ? [{username: opts.username}]
          : [],
    }),
    getUserById: async (id: string) => ({
      id,
      username: `name_${id}`,
      createdAt: new Date(Date.now() - 400 * 86_400_000),
    }),
    getUserByUsername: async (username: string) => {
      if (redditDown) throw Error('reddit is down')
      const id = redditUsers.get(username.toLowerCase())
      return id ? {id, username} : undefined
    },
    submitComment: async () => {
      const e = Error('comments are not under test')
      e.stack = e.message
      throw e
    },
  })
  const r2 = patch(realtime, {send: async () => {}})
  const r3 = patch(settings, {
    getAll: async () => ({}),
    get: async () => undefined,
  })
  const r4 = patch(scheduler, {runJob: async () => 'job1'})
  return () => {
    r4()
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
  redditUsers.clear()
  redditDown = false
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
  body: unknown = {},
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
  assert.equal(body.code, code, JSON.stringify(r.body))
  assert.equal(typeof body.error, 'string')
  assert.ok(!body.error.includes('—'), 'no em dashes in copy')
}

const state = async () => ok(await get<StateRsp>(Endpoint.State))
const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']
const SEED = prompts.prologue.seed.map(([l]) => l)

/** Plays the board of the current post as `userId`: `hits` seed answers, then misses to the end. */
async function finish(userId: string, hits: number, postId = 't3_post1') {
  as(userId, postId)
  let last: GuessRsp | undefined
  for (const label of SEED.slice(0, hits)) {
    last = ok(await guess(label))
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

const me = () => get<GiftFreezeMeRsp | ErrorRsp>(GiftFreezeEndpoint.Me)
const send = (username: unknown) =>
  post<GiftFreezeSendRsp | ErrorRsp>(GiftFreezeEndpoint.Send, {username})
/** The streak-freeze feature's own view of the requesting player's bank. */
const bank = async () => {
  const x = (await state()).extras?.[STREAK_FREEZE_ID] as
    | StreakFreezeState
    | undefined
  assert.ok(x)
  return x.freezes
}
const setFreezes = (userId: string, n: number) =>
  mem.hSet(FREEZE_KEY(userId), {freezes: String(n)})

describe('gift-freeze helpers', () => {
  test('parseGift and untilText', () => {
    assert.equal(parseGift(null), null)
    assert.equal(parseGift('{x'), null)
    assert.equal(parseGift(JSON.stringify({to: 'a'})), null)
    assert.deepEqual(parseGift(JSON.stringify({to: 'a', at: 5})), {
      to: 'a',
      at: 5,
    })
    const now = 1_000_000_000
    assert.equal(untilText(now - 1, now), 'now')
    assert.equal(untilText(now + 3_600_000, now), 'in a few hours')
    assert.equal(untilText(now + 20 * 3_600_000, now), 'tomorrow')
    assert.equal(untilText(now + 3 * 86_400_000, now), 'in 3 days')
  })

  test('FREEZE_KEY matches the bank streak-freeze reads', async () => {
    setFreezes('t2_alice', 2)
    assert.equal(await bank(), 2)
  })
})

describe('gift-freeze routes', () => {
  test('logged out gets 401', async () => {
    as(undefined)
    err(await me(), 401, 'login_required')
    err(await send('name_t2_bob'), 401, 'login_required')
  })

  test('gift moves one freeze, notifies, then the weekly limit applies', async () => {
    await finish('t2_bob', 2)
    setFreezes('t2_alice', 2)
    as('t2_alice')
    const before = ok(await me())
    assert.deepEqual(before, {
      freezes: 2,
      max: STREAK_FREEZE_MAX,
      nextGiftAt: null,
      lastGift: null,
    })
    const r = ok(await send('u/NAME_T2_BOB'))
    assert.equal(r.to, 'name_t2_bob')
    assert.equal(r.freezes, 1)
    assert.ok(r.nextGiftAt > Date.now() + GIFT_COOLDOWN_MS - 60_000)
    assert.equal(await bank(), 1)
    const after = ok(await me())
    assert.equal(after.lastGift?.to, 'name_t2_bob')
    assert.ok(after.nextGiftAt !== null)
    err(await send('name_t2_bob'), 429, 'rate_limited')
    assert.equal(await bank(), 1)

    as('t2_bob')
    assert.equal(await bank(), 1)
    const inbox = mem.zRange(IK.items('t2_bob'), 0, -1)
    assert.equal(inbox.length, 1)
    assert.equal(JSON.parse(inbox[0]?.member ?? '{}').kind, 'freeze-gift')

    // A week later the slot is free again.
    const realNow = mem.now
    mem.now = () => Date.now() + GIFT_COOLDOWN_MS + 1000
    try {
      as('t2_alice')
      assert.equal(parseGift(mem.get(GK.last('t2_alice'))), null)
    } finally {
      mem.now = realNow
    }
  })

  test('refusals leave both banks and the weekly slot untouched', async () => {
    await finish('t2_bob', 2)
    as('t2_alice')
    err(await send(''), 400, 'empty')
    err(await send('bad name!'), 400, 'empty')
    err(await send('name_t2_alice'), 400, 'blocked')
    // No freezes to give.
    err(await send('name_t2_bob'), 409, 'closed')
    setFreezes('t2_alice', 1)
    // Unknown player (Reddit does not know them).
    err(await send('name_t2_ghost'), 404, 'not_found')
    // Recipient bank full.
    setFreezes('t2_bob', STREAK_FREEZE_MAX)
    err(await send('name_t2_bob'), 409, 'closed')
    assert.equal(
      mem.hGet(FREEZE_KEY('t2_bob'), 'freezes'),
      String(STREAK_FREEZE_MAX),
    )
    assert.equal(await bank(), 1)
    assert.equal(mem.get(GK.last('t2_alice')), undefined)
    assert.equal(ok(await me()).nextGiftAt, null)
  })

  test('Reddit fallback: an account with a streak record here counts as a player', async () => {
    setFreezes('t2_alice', 1)
    redditUsers.set('oldtimer', 't2_old')
    // Known to Reddit but never played here.
    err(await send('oldtimer'), 404, 'not_found')
    mem.hSet(K.streak('t2_old'), {current: '1', best: '3', lastDay: '0'})
    const r = ok(await send('OldTimer'))
    assert.equal(r.to, 'OldTimer')
    assert.equal(mem.hGet(FREEZE_KEY('t2_old'), 'freezes'), '1')
    assert.equal(await bank(), 0)
  })

  test('Reddit outage is a retryable error', async () => {
    setFreezes('t2_alice', 1)
    redditDown = true
    err(await send('someone'), 503, 'server')
    assert.equal(await bank(), 1)
  })

  test('concurrent gifts: only one goes through', async () => {
    await finish('t2_bob', 2)
    await finish('t2_carol', 2)
    setFreezes('t2_alice', 2)
    as('t2_alice')
    const out = await Promise.all([send('name_t2_bob'), send('name_t2_carol')])
    assert.equal(out.filter(r => r.status === 200).length, 1)
    assert.equal(await bank(), 1)
    const given =
      Number(mem.hGet(FREEZE_KEY('t2_bob'), 'freezes') ?? 0) +
      Number(mem.hGet(FREEZE_KEY('t2_carol'), 'freezes') ?? 0)
    assert.equal(given, 1)
  })
})

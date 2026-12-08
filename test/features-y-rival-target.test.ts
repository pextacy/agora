// Feature "rival-target" through the real router: options (leaderboard + friends who finished),
// setting / clearing a target, validation, and the target in state extras (final public score
// only). Redis/Reddit are stubbed.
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
import '../src/server/features/rival-target.ts'
import {FK as FRIENDS_KEYS} from '../src/server/features/friends.ts'
import {parsePick, RK} from '../src/server/features/rival-target.ts'
import {
  RIVAL_TARGET_ID,
  type RivalOptionsRsp,
  RivalTargetEndpoint,
  type RivalTargetExtras,
  type RivalTargetRsp,
  rivalProgress,
} from '../src/shared/features/rival-target.ts'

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

const options = () =>
  get<RivalOptionsRsp | ErrorRsp>(RivalTargetEndpoint.Options)
const setTarget = (username: unknown) =>
  post<RivalTargetRsp | ErrorRsp>(RivalTargetEndpoint.Set, {username})
const clearTarget = () =>
  post<RivalTargetRsp | ErrorRsp>(RivalTargetEndpoint.Clear)
const extras = async () =>
  (await state()).extras?.[RIVAL_TARGET_ID] as RivalTargetExtras | undefined

describe('rival-target helpers', () => {
  test('rivalProgress bars and lines', () => {
    const t = {username: 'bob', score: 60}
    assert.deepEqual(rivalProgress(30, t, false), {
      minePct: 50,
      theirsPct: 100,
      diff: -30,
      line: '30 to go to pass u/bob.',
    })
    assert.equal(rivalProgress(60, t, false).line, 'Level with u/bob.')
    assert.equal(rivalProgress(80, t, false).line, 'You are past u/bob by 20.')
    assert.equal(rivalProgress(80, t, false).minePct, 100)
    assert.equal(rivalProgress(80, t, true).line, 'You beat u/bob by 20.')
    assert.equal(rivalProgress(60, t, true).line, 'You tied with u/bob.')
    assert.equal(rivalProgress(10, t, true).line, 'u/bob stays ahead by 50.')
    assert.equal(
      rivalProgress(0, {username: 'z', score: 0}, false).line,
      'u/z scored 0. Any answer puts you ahead.',
    )
    assert.equal(rivalProgress(Number.NaN, t, false).minePct, 0)
  })

  test('parsePick', () => {
    assert.equal(parsePick(null), null)
    assert.equal(parsePick('{x'), null)
    assert.equal(parsePick(JSON.stringify({u: '', n: 'a'})), null)
    assert.deepEqual(parsePick(JSON.stringify({u: 't2_a', n: 'a'})), {
      u: 't2_a',
      n: 'a',
    })
  })
})

describe('rival-target routes', () => {
  test('logged out gets 401 and no extras', async () => {
    as(undefined)
    err(await options(), 401, 'login_required')
    err(await setTarget('name_t2_bob'), 401, 'login_required')
    assert.equal(await extras(), undefined)
  })

  test('options list finished players, friends first and flagged', async () => {
    await finish('t2_bob', 4)
    await finish('t2_carol', 1)
    as('t2_alice')
    mem.set(
      FRIENDS_KEYS.follows('t2_alice'),
      JSON.stringify({
        list: [
          {name: 'name_t2_carol', at: 1},
          {name: 'name_t2_dave', at: 2},
        ],
      }),
    )
    const o = ok(await options())
    assert.deepEqual(
      o.options.map(x => [x.username, x.friend]),
      [
        ['name_t2_carol', true],
        ['name_t2_bob', false],
      ],
    )
    assert.equal(o.target, null)
  })

  test('set, read in state while playing, change, clear', async () => {
    const bob = await finish('t2_bob', 4)
    as('t2_alice')
    assert.deepEqual(await extras(), {target: null})
    const r = ok(await setTarget('u/NAME_T2_BOB'))
    const score = bob.finalScore ?? bob.state.score
    assert.deepEqual(r.target, {username: 'name_t2_bob', score})
    assert.deepEqual((await extras())?.target, {username: 'name_t2_bob', score})
    const stored = parsePick(mem.get(RK.pick(1, 't2_alice')))
    assert.equal(stored?.u, 't2_bob')
    assert.ok((mem.ttls.get(RK.pick(1, 't2_alice')) ?? 0) > 0)
    // State never carries the user id.
    assert.deepEqual(Object.keys((await extras())?.target ?? {}).sort(), [
      'score',
      'username',
    ])
    ok(await guess(SEED[0] ?? ''))
    assert.equal((await extras())?.target?.username, 'name_t2_bob')
    assert.deepEqual(ok(await clearTarget()), {target: null})
    assert.deepEqual(await extras(), {target: null})
  })

  test('validation: bad name, not finished, yourself', async () => {
    await finish('t2_alice', 2)
    as('t2_alice')
    err(await setTarget(''), 400, 'empty')
    err(await setTarget('bad name!'), 400, 'empty')
    err(await setTarget('name_t2_nobody'), 404, 'not_found')
    err(await setTarget('name_t2_alice'), 400, 'blocked')
    assert.ok(
      !ok(await options()).options.some(o => o.username === 'name_t2_alice'),
    )
  })

  test('rate limited', async () => {
    let last = 0
    for (let i = 0; i < 21; i++) last = (await options()).status
    assert.equal(last, 429)
  })
})

// Feature "shout-outs" through the real router: the leaderboard picker, sending (validation,
// one per recipient per day, daily cap, hidden players), the recipient's tally and inbox item.
// Redis/Reddit are stubbed.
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
import '../src/server/features/shout-outs.ts'
import {IK} from '../src/server/features/inbox.ts'
import {findOnBoard, parseTally, SK} from '../src/server/features/shout-outs.ts'
import {onLeaderboardHide} from '../src/server/hooks.ts'
import {
  emptyTally,
  isShoutKind,
  SHOUT_OUTS_ID,
  SHOUTS_PER_DAY,
  type ShoutBoardRsp,
  ShoutOutsEndpoint,
  type ShoutOutsExtras,
  type ShoutSendRsp,
  tallyLine,
} from '../src/shared/features/shout-outs.ts'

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

// Players a moderator banned are hidden from the leaderboard; shout-outs must respect that.
onLeaderboardHide(
  'test-shout-outs',
  async ids => new Set(ids.filter(id => id === 't2_banned')),
)

const board = () => get<ShoutBoardRsp | ErrorRsp>(ShoutOutsEndpoint.Board)
const send = (to: unknown, kind: unknown) =>
  post<ShoutSendRsp | ErrorRsp>(ShoutOutsEndpoint.Send, {to, kind})
const extras = async () =>
  (await state()).extras?.[SHOUT_OUTS_ID] as ShoutOutsExtras | undefined

describe('shout-outs helpers', () => {
  test('tally parsing and wording', () => {
    assert.deepEqual(parseTally(undefined), emptyTally())
    const t = parseTally({
      'big-brain': '2',
      respect: '1',
      'so-close': '-4',
      x: '9',
    })
    assert.equal(t.total, 3)
    assert.equal(t['so-close'], 0)
    assert.equal(tallyLine(t), 'Big brain ×2 · Respect ×1')
    assert.equal(tallyLine(emptyTally()), '')
    assert.ok(isShoutKind('nice-board'))
    assert.ok(!isShoutKind('mean'))
    assert.ok(!isShoutKind(null))
  })
})

describe('shout-outs routes', () => {
  test('logged out gets 401', async () => {
    as(undefined)
    err(await board(), 401, 'login_required')
    err(await send('name_t2_bob', 'respect'), 401, 'login_required')
    assert.equal((await extras())?.loggedIn, false)
  })

  test('send, tally, inbox, and no second shout to the same player', async () => {
    await finish('t2_bob', 3)
    await finish('t2_alice', 1)
    as('t2_alice')
    const b = ok(await board())
    assert.deepEqual(
      b.players.map(p => [p.username, p.you, p.sent]),
      [
        ['name_t2_bob', false, null],
        ['name_t2_alice', true, null],
      ],
    )
    assert.equal(b.limit, SHOUTS_PER_DAY)
    const sent = ok(await send('u/NAME_T2_BOB', 'big-brain'))
    assert.deepEqual(sent, {to: 'name_t2_bob', kind: 'big-brain', sentToday: 1})
    err(await send('name_t2_bob', 'respect'), 409, 'already_answered')
    const after = ok(await board())
    assert.equal(after.players[0]?.sent, 'big-brain')
    assert.equal(after.sentToday, 1)

    as('t2_bob')
    const x = await extras()
    assert.equal(x?.received.total, 1)
    assert.equal(x?.received['big-brain'], 1)
    const inbox = mem.zRange(IK.items('t2_bob'), 0, -1)
    assert.equal(inbox.length, 1)
    const item = JSON.parse(inbox[0]?.member ?? '{}')
    assert.equal(item.kind, 'shout-out')
    assert.equal(item.from, 'name_t2_alice')
    assert.equal(item.text, 'Big brain')
    // Bob's received tally shows in the board too.
    assert.equal(ok(await board()).received.total, 1)
  })

  test('validation: kind, name, self, not on the board, hidden players', async () => {
    await finish('t2_bob', 2)
    await finish('t2_banned', 2)
    await finish('t2_alice', 1)
    as('t2_alice')
    err(await send('name_t2_bob', 'mean'), 400, 'empty')
    err(await send('', 'respect'), 400, 'empty')
    err(await send('not a name!', 'respect'), 400, 'empty')
    err(await send('name_t2_alice', 'respect'), 400, 'blocked')
    err(await send('name_t2_nobody', 'respect'), 404, 'not_found')
    err(await send('name_t2_banned', 'respect'), 404, 'not_found')
    assert.ok(
      !ok(await board()).players.some(p => p.username === 'name_t2_banned'),
    )
    const day = (await state()).currentDay
    assert.equal(
      await findOnBoard(day, 'NAME_T2_BOB').then(f => f?.userId),
      't2_bob',
    )
    assert.equal(await findOnBoard(day, 'name_t2_banned'), null)
  })

  test('daily cap holds', async () => {
    await finish('t2_bob', 2)
    as('t2_alice')
    const day = (await state()).currentDay
    const fill: Record<string, string> = {}
    for (let i = 0; i < SHOUTS_PER_DAY; i++) fill[`p${i}`] = 'respect'
    mem.hSet(SK.sent(day, 't2_alice'), fill)
    err(await send('name_t2_bob', 'respect'), 429, 'rate_limited')
  })

  test('send rate limit', async () => {
    as('t2_alice')
    let last = 0
    for (let i = 0; i < 11; i++)
      last = (await send('name_t2_x', 'respect')).status
    assert.equal(last, 429)
  })
})

// Feature "inbox" through the real router: pushInbox (cap, TTL, never throws), the list and
// read-all routes, unread counts in state extras, and today's incoming duel challenges read from
// the duels feature's records. Redis/Reddit are stubbed.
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
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'
import '../src/server/features/inbox.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {DK} from '../src/server/features/duels.ts'
import {
  IK,
  parseItem,
  pushInbox,
  toEntries,
} from '../src/server/features/inbox.ts'
import {
  ago,
  INBOX_ID,
  INBOX_MAX,
  InboxEndpoint,
  type InboxExtras,
  type InboxItem,
  type InboxListRsp,
  inboxLine,
} from '../src/shared/features/inbox.ts'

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

const list = () => get<InboxListRsp | ErrorRsp>(InboxEndpoint.List)
const readAll = () => post<{unread: 0} | ErrorRsp>(InboxEndpoint.ReadAll)
const extras = async () =>
  (await state()).extras?.[INBOX_ID] as InboxExtras | undefined

const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: 'x',
  kind: 'shout-out',
  at: 1000,
  from: 'bob',
  text: 'Big brain',
  n: null,
  ...over,
})

describe('inbox helpers', () => {
  test('parseItem keeps valid records only', () => {
    assert.equal(parseItem(null), null)
    assert.equal(parseItem('{bad'), null)
    assert.equal(parseItem(JSON.stringify({...item(), kind: 'spam'})), null)
    assert.equal(parseItem(JSON.stringify({...item(), at: 'x'})), null)
    assert.deepEqual(parseItem(JSON.stringify(item())), item())
    const odd = parseItem(
      JSON.stringify({...item(), from: '<b>', text: 'y'.repeat(200), n: 'z'}),
    )
    assert.equal(odd?.from, null)
    assert.equal(odd?.text.length, 60)
    assert.equal(odd?.n, null)
  })

  test('toEntries sorts newest first and flags unread', () => {
    const out = toEntries(
      [item({id: 'a', at: 1}), item({id: 'b', at: 3}), item({id: 'c', at: 2})],
      2,
    )
    assert.deepEqual(
      out.map(i => [i.id, i.unread]),
      [
        ['b', true],
        ['c', false],
        ['a', false],
      ],
    )
  })

  test('inboxLine and ago read plainly', () => {
    assert.equal(inboxLine(item()), 'u/bob sent you a shout-out: Big brain.')
    assert.equal(
      inboxLine(item({kind: 'freeze-gift'})),
      'u/bob gave you a streak freeze.',
    )
    assert.equal(
      inboxLine(item({kind: 'duel'})),
      'u/bob challenged you to a duel on today’s board.',
    )
    assert.equal(
      inboxLine(
        item({kind: 'crowd-favourite', from: null, text: 'Soup', n: 2}),
      ),
      'Your answer “Soup” was crowd favourite #2.',
    )
    assert.equal(
      inboxLine(item({kind: 'crowd-favourite', from: null, text: 'Soup'})),
      'Your answer “Soup” was a crowd favourite.',
    )
    assert.equal(
      inboxLine(item({from: null})),
      'Someone sent you a shout-out: Big brain.',
    )
    for (const k of [
      'shout-out',
      'freeze-gift',
      'duel',
      'crowd-favourite',
    ] as const) {
      assert.ok(!inboxLine(item({kind: k})).includes('—'))
    }
    assert.equal(ago(1000, 1000), 'now')
    assert.equal(ago(0, 5 * 60_000), '5m')
    assert.equal(ago(0, 3 * 3_600_000), '3h')
    assert.equal(ago(0, 2 * 86_400_000), '2d')
  })
})

describe('pushInbox', () => {
  test('caps the list, keeps the newest and sets the TTL', async () => {
    for (let i = 0; i < INBOX_MAX + 5; i++) {
      assert.equal(
        await pushInbox('t2_alice', {
          kind: 'shout-out',
          from: 'bob',
          text: `n${i}`,
          n: null,
          at: 1000 + i,
        }),
        true,
      )
    }
    assert.equal(mem.zCard(IK.items('t2_alice')), INBOX_MAX)
    assert.equal(mem.ttls.get(IK.items('t2_alice')), userDataTtlSeconds)
    const rsp = ok(await list())
    assert.equal(rsp.items.length, INBOX_MAX)
    assert.equal(rsp.items[0]?.text, `n${INBOX_MAX + 4}`)
    assert.equal(rsp.items.at(-1)?.text, 'n5')
  })

  test('never throws and refuses junk', async () => {
    assert.equal(
      await pushInbox('', {kind: 'duel', from: null, text: '', n: null}),
      false,
    )
    assert.equal(
      await pushInbox('t2_a', {
        kind: 'nope' as 'duel',
        from: null,
        text: '',
        n: null,
      }),
      false,
    )
    const r = patch(redis, {
      zAdd: async () => {
        throw Error('down')
      },
    })
    try {
      assert.equal(
        await pushInbox('t2_a', {kind: 'duel', from: null, text: '', n: null}),
        false,
      )
    } finally {
      r()
    }
  })
})

describe('inbox routes', () => {
  test('logged out: 401 and a logged-out extras payload', async () => {
    as(undefined)
    err(await list(), 401, 'login_required')
    err(await readAll(), 401, 'login_required')
    assert.deepEqual(await extras(), {loggedIn: false, unread: 0})
  })

  test('unread count, read-all, then new items count again', async () => {
    assert.deepEqual(await extras(), {loggedIn: true, unread: 0})
    await pushInbox('t2_alice', {
      kind: 'freeze-gift',
      from: 'bob',
      text: '',
      n: null,
    })
    await pushInbox('t2_alice', {
      kind: 'shout-out',
      from: 'carol',
      text: 'Respect',
      n: null,
    })
    await pushInbox('t2_bob', {
      kind: 'shout-out',
      from: 'x',
      text: 'Respect',
      n: null,
    })
    assert.equal((await extras())?.unread, 2)
    const l = ok(await list())
    assert.equal(l.unread, 2)
    assert.ok(l.items.every(i => i.unread))
    // Nobody else's items leak in.
    assert.ok(l.items.every(i => i.from !== 'x'))
    ok(await readAll())
    assert.equal((await extras())?.unread, 0)
    assert.equal(ok(await list()).items.filter(i => i.unread).length, 0)
    await pushInbox('t2_alice', {
      kind: 'crowd-favourite',
      from: null,
      text: 'Soup',
      n: 1,
      at: Date.now() + 5000,
    })
    assert.equal((await extras())?.unread, 1)
  })

  test('today’s open duel challenges to you show up; withdrawn and outgoing do not', async () => {
    const day = (await state()).currentDay
    const me = 'name_t2_alice'
    const duel = (
      id: string,
      from: string,
      to: string,
      withdrawnBy: string | null = null,
    ) => {
      mem.set(
        DK.duel(id),
        JSON.stringify({
          id,
          day,
          from,
          fromId: `t2_${from}`,
          to,
          createdAt: Date.now(),
          withdrawnBy,
        }),
      )
      mem.zAdd(DK.index(me), {member: id, score: Date.now()})
    }
    duel(`${day}-aaaaaaaa1111`, 'Bob', me)
    duel(`${day}-bbbbbbbb2222`, 'Carol', me, 'carol')
    duel(`${day}-cccccccc3333`, me, 'Dave')
    duel(`${day - 1}-dddddddd4444`, 'Eve', me)
    const l = ok(await list())
    assert.deepEqual(
      l.items.map(i => [i.kind, i.from]),
      [['duel', 'Bob']],
    )
    assert.equal((await extras())?.unread, 1)
    ok(await readAll())
    assert.equal((await extras())?.unread, 0)
  })

  test('rate limited', async () => {
    let last = 0
    for (let i = 0; i < 31; i++) last = (await list()).status
    assert.equal(last, 429)
  })
})

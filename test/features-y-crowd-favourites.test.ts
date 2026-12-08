// Feature "crowd-favourites" through the real router: the ballot built at rollover from the
// closed day's rare answers (anonymous, own answers marked), voting rules, mod hiding, live
// standings in state extras, and winners frozen at the next rollover with inbox items for their
// authors. Redis/Reddit are stubbed.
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
import '../src/server/features/crowd-favourites.ts'
import type {Cluster} from '../src/cluster/types.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {
  authorsOf,
  CK,
  finalise,
  hash32,
  parseBallot,
  sampleForDay,
  standingsWithIds,
} from '../src/server/features/crowd-favourites.ts'
import {IK} from '../src/server/features/inbox.ts'
import type {AnswerRsp} from '../src/shared/api.ts'
import {
  CROWD_FAVOURITES_ID,
  type CrowdBallotRsp,
  CrowdFavouritesEndpoint,
  type CrowdFavouritesExtras,
  rankStandings,
  validatePicks,
} from '../src/shared/features/crowd-favourites.ts'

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

const ballot = () =>
  get<CrowdBallotRsp | ErrorRsp>(CrowdFavouritesEndpoint.Ballot)
const vote = (ids: unknown) =>
  post<CrowdBallotRsp | ErrorRsp>(CrowdFavouritesEndpoint.Vote, {ids})
const hide = (id: unknown, hidden = true) =>
  post<CrowdBallotRsp | ErrorRsp>(CrowdFavouritesEndpoint.Hide, {id, hidden})
const extras = async () =>
  (await state()).extras?.[CROWD_FAVOURITES_ID] as
    | CrowdFavouritesExtras
    | undefined
const answer = (a: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: a})

const RARE = ['A talking parrot', 'Moon rock', 'Soup', 'Tax forms']
const POST2 = 't3_post2'
const POST3 = 't3_post3'

/** Day 1 gets a real board (popular answers) plus rare ones by t2_r0..; then day 2 starts. */
async function setup(): Promise<void> {
  const popular = [
    'Keys',
    'Wallet',
    'Glasses',
    'Charger',
    'Headphones',
    'Remote',
  ]
  let n = 0
  for (let i = 0; i < 24; i++) {
    as(`t2_user${n++}`)
    ok(await answer(popular[i % popular.length] ?? 'Phone'))
  }
  for (const [i, r] of RARE.entries()) {
    as(`t2_r${i}`)
    ok(await answer(r))
  }
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  assert.equal(out.toDay, 2)
}

const idOf = (b: CrowdBallotRsp, text: string) => {
  const e = b.entries.find(x => x.text === text)
  assert.ok(e, `${text} on the ballot`)
  return e.id
}

describe('crowd-favourites helpers', () => {
  test('rankStandings: votes first, ties share a rank, zero votes dropped', () => {
    assert.deepEqual(
      rankStandings([
        {text: 'b', votes: 2},
        {text: 'a', votes: 2},
        {text: 'c', votes: 5},
        {text: 'd', votes: 0},
        {text: 'e', votes: 1},
      ]),
      [
        {rank: 1, text: 'c', votes: 5},
        {rank: 2, text: 'a', votes: 2},
        {rank: 2, text: 'b', votes: 2},
      ],
    )
  })

  test('validatePicks', () => {
    const allowed = new Set(['a', 'b', 'c', 'd'])
    const own = new Set(['d'])
    assert.deepEqual(validatePicks(['a', 'b', 'a'], allowed, own), {
      ok: true,
      ids: ['a', 'b'],
    })
    for (const bad of [
      [],
      null,
      'a',
      ['a', 'b', 'c', 'x'],
      ['x'],
      [5],
      ['d'],
    ]) {
      assert.equal(
        validatePicks(bad, allowed, own).ok,
        false,
        JSON.stringify(bad),
      )
    }
    const r = validatePicks(['d'], allowed, own)
    assert.ok(!r.ok && r.reason === 'You cannot vote for your own answer.')
  })

  test('sampleForDay is deterministic per day', () => {
    const list = Array.from({length: 30}, (_, i) => ({id: `k${i}`}))
    const a = sampleForDay(list, 5, 12)
    assert.equal(a.length, 12)
    assert.deepEqual(sampleForDay([...list].reverse(), 5, 12), a)
    assert.notDeepEqual(sampleForDay(list, 6, 12), a)
    assert.equal(hash32('x'), hash32('x'))
  })

  test('authorsOf maps raw answers to entry ids', () => {
    const cl = (key: string, count: number): Cluster => ({
      key,
      label: key,
      count,
      variants: {[key]: count},
    })
    const clusters = [cl('keys', 5), cl('soup', 2), cl('moon rock', 1)]
    const out = authorsOf(new Set(['soup', 'moon rock']), clusters, {
      t2_a: 'Soup',
      t2_b: 'soup',
      t2_c: 'Keys',
      t2_d: 'Moon rock',
    })
    assert.deepEqual(out.get('soup'), ['t2_a', 't2_b'])
    assert.deepEqual(out.get('moon rock'), ['t2_d'])
    assert.equal(out.has('keys'), false)
  })

  test('standingsWithIds skips hidden entries; parseBallot rejects junk', () => {
    const b = {
      day: 2,
      prompt: 'p',
      entries: [
        {id: 'x', text: 'X'},
        {id: 'y', text: 'Y'},
      ],
    }
    assert.deepEqual(standingsWithIds(b, {x: '3', y: '4'}, {y: '1'}), [
      {id: 'x', rank: 1, text: 'X', votes: 3},
    ])
    assert.equal(parseBallot('{bad'), null)
    assert.equal(parseBallot(JSON.stringify({day: 'x'})), null)
    assert.deepEqual(parseBallot(JSON.stringify(b)), b)
  })
})

describe('crowd-favourites routes', () => {
  test('logged out gets 401; first day has no ballot', async () => {
    as(undefined)
    err(await ballot(), 401, 'login_required')
    err(await vote(['a']), 401, 'login_required')
    as('t2_alice')
    const b = ok(await ballot())
    assert.deepEqual(b.entries, [])
    err(await vote(['a']), 404, 'not_found')
    assert.equal((await extras())?.open, false)
  })

  test('full day: anonymous ballot, votes, mod hide, winners and inbox', async () => {
    await setup()
    assert.ok(parseBallot(mem.get(CK.ballot(2))), 'built at rollover')

    as('t2_alice', POST2)
    const b = ok(await ballot())
    assert.deepEqual(b.entries.map(e => e.text).sort(), [...RARE].sort())
    assert.ok(b.entries.every(e => !e.yours && !e.hidden))
    assert.equal(b.voted, null)
    assert.equal(b.isMod, false)
    assert.ok(!JSON.stringify(b).includes('t2_'), 'no user ids or names')
    assert.equal((await extras())?.open, true)

    const parrot = idOf(b, 'A talking parrot')
    const soup = idOf(b, 'Soup')
    const moon = idOf(b, 'Moon rock')
    const tax = idOf(b, 'Tax forms')

    // Authors see their own answer marked and cannot vote for it.
    as('t2_r0', POST2)
    const mine = ok(await ballot())
    assert.equal(mine.entries.find(e => e.id === parrot)?.yours, true)
    err(await vote([parrot]), 400, 'blocked')

    as('t2_alice', POST2)
    err(await vote([]), 400, 'blocked')
    err(await vote([parrot, soup, moon, tax]), 400, 'blocked')
    err(await vote(['nope']), 400, 'blocked')
    const v = ok(await vote([parrot, soup]))
    assert.deepEqual(v.voted, [parrot, soup])
    err(await vote([moon]), 409, 'already_answered')

    as('t2_bob', POST2)
    ok(await vote([parrot, moon]))
    const x = await extras()
    assert.equal(x?.voted, true)
    assert.deepEqual(
      x?.top.map(t => [t.rank, t.text, t.votes]),
      [
        [1, 'A talking parrot', 2],
        [2, 'Moon rock', 1],
        [2, 'Soup', 1],
      ],
    )

    // Moderation: only mods hide; hidden entries leave the ballot and the standings.
    err(await hide(moon), 403, 'blocked')
    as(MOD, POST2)
    err(await hide('missing'), 404, 'not_found')
    const modView = ok(await hide(moon))
    assert.equal(modView.isMod, true)
    assert.equal(modView.entries.find(e => e.id === moon)?.hidden, true)
    assert.ok(!modView.top.some(t => t.text === 'Moon rock'))
    as('t2_bob', POST2)
    assert.ok(!ok(await ballot()).entries.some(e => e.id === moon))
    as('t2_carol', POST2)
    err(await vote([moon]), 400, 'blocked')

    // Next rollover freezes the favourites and tells their authors.
    const out = await rollover(Date.now(), {force: true})
    assert.equal(out.toDay, 3)
    const inbox = (uid: string) =>
      mem.zRange(IK.items(uid), 0, -1).map(m => JSON.parse(m.member))
    assert.deepEqual(
      inbox('t2_r0').map(i => [i.kind, i.text, i.n, i.from]),
      [['crowd-favourite', 'A talking parrot', 1, null]],
    )
    assert.equal(inbox('t2_r2').length, 1, 'soup author')
    assert.equal(inbox('t2_r1').length, 0, 'hidden entry never wins')
    assert.equal(inbox('t2_r3').length, 0, 'no votes, no win')
    await finalise(2)
    assert.equal(inbox('t2_r0').length, 1, 'finalise is idempotent')

    as('t2_alice', POST3)
    const y = (await extras())?.yesterday
    assert.equal(y?.day, 2)
    assert.deepEqual(
      y?.top.map(t => t.text),
      ['A talking parrot', 'Soup'],
    )
    // A mod can still hide a frozen favourite of yesterday.
    as(MOD, POST3)
    ok(await hide(soup))
    as('t2_alice', POST3)
    assert.deepEqual(
      (await extras())?.yesterday?.top.map(t => t.text),
      ['A talking parrot'],
    )
  })

  test('ballot is rebuilt on demand with the same entries', async () => {
    await setup()
    as('t2_alice', POST2)
    const first = ok(await ballot()).entries.map(e => e.id)
    mem.del(CK.ballot(2), CK.authors(2))
    const again = ok(await ballot()).entries.map(e => e.id)
    assert.deepEqual(again, first)
    as('t2_r1', POST2)
    assert.equal(
      ok(await ballot()).entries.find(e => e.text === 'Moon rock')?.yours,
      true,
    )
  })

  test('vote rate limit', async () => {
    as('t2_alice')
    let last = 0
    for (let i = 0; i < 11; i++) last = (await vote(['x'])).status
    assert.equal(last, 429)
  })
})

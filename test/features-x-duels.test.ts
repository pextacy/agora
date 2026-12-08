// Tests for feature "duels": pure helpers plus the routes and hooks end to end through the real
// router (src/server/server.ts) with the in-memory redis / reddit mocks. The feature module is
// imported directly for its side-effect registration (the features index may not include it yet).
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
import {rollover} from '../src/schedule/rollover.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  DK,
  pairKey,
  parseDuel,
  type StoredDuel,
  toView,
} from '../src/server/features/duels.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  DUELS_INCOMING_PER_DAY,
  DUELS_PER_DAY,
  type DuelChallengeRsp,
  DuelsEndpoint,
  type DuelsExtras,
  type DuelsListRsp,
  type DuelView,
  type DuelWithdrawRsp,
  duelRecord,
  normaliseUsername,
  resolveDuel,
} from '../src/shared/features/duels.ts'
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

function as(name: string | undefined, postId = 't3_post1') {
  ctx = {
    postId,
    userId: name ? `t2_${name.toLowerCase()}` : undefined,
    username: name,
  }
}

/** Reddit accounts getUserByUsername knows (lower-case -> canonical). */
const accounts = new Map<string, string>()
let lookupFails = false

function stub<T extends object>(target: T, impl: Record<string, unknown>) {
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const name of Object.keys(impl)) {
    saved.set(name, Object.getOwnPropertyDescriptor(target, name))
    Object.defineProperty(target, name, {
      value: impl[name],
      configurable: true,
      writable: true,
    })
  }
  return () => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(target, name, desc)
      else delete (target as Record<string, unknown>)[name]
    }
  }
}

/** Redis commands the shared mock lacks but other feature modules (run by the router) use. */
function patchMissingRedis(): () => void {
  const all = (key: string) => mem.zRange(key, 0, -1)
  return stub(redis, {
    hKeys: async (key: string) => Object.keys(mem.hGetAll(key)),
    hMGet: async (key: string, fields: string[]) =>
      fields.map(f => mem.hGet(key, f) ?? null),
    zIncrBy: async (key: string, member: string, value: number) => {
      const next = (mem.zScore(key, member) ?? 0) + value
      mem.zAdd(key, {member, score: next})
      return next
    },
    zRemRangeByScore: async (key: string, min: number, max: number) =>
      mem.zRem(
        key,
        all(key)
          .filter(m => m.score >= min && m.score <= max)
          .map(m => m.member),
      ),
    zRemRangeByRank: async (key: string, start: number, stop: number) =>
      mem.zRem(
        key,
        mem.zRange(key, start, stop).map(m => m.member),
      ),
    zRange: async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: {
        by?: 'rank' | 'score' | 'lex'
        reverse?: boolean
        limit?: {offset: number; count: number}
      },
    ) => {
      let out: {member: string; score: number}[]
      if (opts?.by === 'score') {
        const num = (v: number | string) =>
          v === '-inf' ? -Infinity : v === '+inf' ? Infinity : Number(v)
        const [lo, hi] = [num(start), num(stop)].sort((a, b) => a - b) as [
          number,
          number,
        ]
        out = all(key).filter(m => m.score >= lo && m.score <= hi)
        if (opts.reverse) out.reverse()
      } else {
        out = mem.zRange(key, start, stop, {
          by: 'rank',
          reverse: opts?.reverse ?? false,
        })
      }
      if (opts?.limit) {
        out = out.slice(opts.limit.offset, opts.limit.offset + opts.limit.count)
      }
      return out
    },
    hScan: async (key: string, cursor: number) => {
      const entries = Object.entries(mem.hGetAll(key))
      return {
        cursor: 0,
        fieldValues: entries
          .slice(cursor)
          .map(([field, value]) => ({field, value})),
      }
    },
  })
}

before(async () => {
  restore.push(
    patchRedis(mem),
    patchMissingRedis(),
    patchReddit(fake),
    stub(reddit, {
      getUserByUsername: async (name: string) => {
        if (lookupFails) throw Error('reddit is down')
        const canonical = accounts.get(name.toLowerCase())
        return canonical ? {username: canonical, id: `t2_${name}`} : undefined
      },
      getModerators: () => ({all: async () => []}),
      submitComment: async () => ({
        id: 't1_test',
        url: '',
        distinguish: async () => undefined,
      }),
    }),
    stub(realtime, {send: async () => undefined}),
    stub(settings, {
      get: async () => undefined,
      getAll: async () => ({}),
    }),
    stub(scheduler, {runJob: async () => 'job1'}),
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
    server.close(e => (e ? reject(e) : resolve()))
  })
})

beforeEach(async () => {
  mem.reset()
  fake.reset()
  lookupFails = false
  accounts.clear()
  for (const n of ['Alice', 'Bob', 'Carol', 'Dave']) {
    accounts.set(n.toLowerCase(), n)
  }
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('Alice')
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

function ok<T>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const challenge = (opponent: unknown) =>
  post<DuelChallengeRsp | ErrorRsp>(DuelsEndpoint.Challenge, {opponent})
const withdraw = (id: unknown) =>
  post<DuelWithdrawRsp | ErrorRsp>(DuelsEndpoint.Withdraw, {id})
const list = () => get<DuelsListRsp | ErrorRsp>(DuelsEndpoint.List)
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const duelsOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.duels as DuelsExtras | undefined

/** Prologue seed labels (the board played on post 1). */
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Quasar']

/** Finds `hits` labels then misses until the game ends; returns the finishing response. */
async function play(hits: number): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const l of labels.slice(0, hits)) {
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: l}))
    assert.equal(last.result, 'hit', l)
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: j}))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

// ------------------------------------------------------------------ pure helpers

describe('duels helpers', () => {
  test('normaliseUsername strips prefixes and rejects junk', () => {
    assert.equal(normaliseUsername('alice'), 'alice')
    assert.equal(normaliseUsername('  u/Alice_1 '), 'Alice_1')
    assert.equal(normaliseUsername('/u/bob-2'), 'bob-2')
    assert.equal(normaliseUsername('@carol'), 'carol')
    assert.equal(normaliseUsername('user/dave'), 'dave')
    assert.equal(normaliseUsername('https://www.reddit.com/user/eve/'), 'eve')
    assert.equal(normaliseUsername('ab'), null)
    assert.equal(normaliseUsername('a'.repeat(21)), null)
    assert.equal(normaliseUsername('bad name'), null)
    assert.equal(normaliseUsername('<script>'), null)
    assert.equal(normaliseUsername(''), null)
    assert.equal(normaliseUsername(42), null)
    assert.equal(normaliseUsername('x'.repeat(100)), null)
  })

  test('resolveDuel covers open, finished, forfeit, expired, withdrawn', () => {
    const r = (
      myScore: number | null,
      theirScore: number | null,
      dayOver = false,
      withdrawn = false,
    ) => resolveDuel({myScore, theirScore, dayOver, withdrawn})
    assert.deepEqual(r(null, null), {
      status: 'open',
      outcome: null,
      forfeit: false,
    })
    assert.deepEqual(r(10, null), {
      status: 'open',
      outcome: null,
      forfeit: false,
    })
    assert.deepEqual(r(10, 5), {
      status: 'finished',
      outcome: 'won',
      forfeit: false,
    })
    assert.deepEqual(r(5, 10), {
      status: 'finished',
      outcome: 'lost',
      forfeit: false,
    })
    assert.deepEqual(r(7, 7), {
      status: 'finished',
      outcome: 'draw',
      forfeit: false,
    })
    assert.deepEqual(r(0, null, true), {
      status: 'finished',
      outcome: 'won',
      forfeit: true,
    })
    assert.deepEqual(r(null, 3, true), {
      status: 'finished',
      outcome: 'lost',
      forfeit: true,
    })
    assert.deepEqual(r(null, null, true), {
      status: 'expired',
      outcome: null,
      forfeit: false,
    })
    assert.deepEqual(r(10, 5, true, true), {
      status: 'withdrawn',
      outcome: null,
      forfeit: false,
    })
  })

  test('duelRecord counts only finished duels', () => {
    const v = (status: DuelView['status'], outcome: DuelView['outcome']) =>
      ({status, outcome}) as DuelView
    assert.deepEqual(
      duelRecord([
        v('finished', 'won'),
        v('finished', 'won'),
        v('finished', 'lost'),
        v('finished', 'draw'),
        v('open', null),
        v('withdrawn', null),
        v('expired', null),
      ]),
      {wins: 2, losses: 1, draws: 1},
    )
  })

  test('pairKey is order and case insensitive', () => {
    assert.equal(pairKey('Bob', 'alice'), pairKey('ALICE', 'bob'))
    assert.equal(pairKey('Bob', 'alice'), 'alice|bob')
  })

  test('parseDuel rejects malformed JSON', () => {
    assert.equal(parseDuel(null), null)
    assert.equal(parseDuel('{nope'), null)
    assert.equal(parseDuel('{"id":1}'), null)
    const d: StoredDuel = {
      id: '1-abcdefgh1234',
      day: 1,
      from: 'Alice',
      fromId: 't2_alice',
      to: 'Bob',
      createdAt: 5,
      withdrawnBy: null,
    }
    assert.deepEqual(parseDuel(JSON.stringify(d)), d)
  })

  test('toView flips sides and names the winner', () => {
    const d: StoredDuel = {
      id: '3-abcdefgh1234',
      day: 3,
      from: 'Alice',
      fromId: 't2_alice',
      to: 'Bob',
      createdAt: 5,
      withdrawnBy: null,
    }
    const a = toView(d, 'alice', {from: 40, to: 30}, 3)
    assert.equal(a.outgoing, true)
    assert.equal(a.opponent, 'Bob')
    assert.equal(a.outcome, 'won')
    assert.equal(a.winner, 'alice')
    const b = toView(d, 'Bob', {from: 40, to: 30}, 3)
    assert.equal(b.outgoing, false)
    assert.equal(b.opponent, 'Alice')
    assert.equal(b.myScore, 30)
    assert.equal(b.outcome, 'lost')
    assert.equal(b.winner, 'Alice')
    assert.equal(b.canWithdraw, false)
    const open = toView(d, 'Bob', {from: null, to: null}, 3)
    assert.equal(open.status, 'open')
    assert.equal(open.canWithdraw, true)
  })
})

// ------------------------------------------------------------------ routes

describe('duels routes', () => {
  test('logged-out users get 401 and empty state extras', async () => {
    as(undefined)
    err(await list(), 401, 'login_required')
    err(await challenge('Bob'), 401, 'login_required')
    err(await withdraw('1-abcdefgh1234'), 401, 'login_required')
    const s = await state()
    const x = duelsOf(s)
    assert.ok(x)
    assert.equal(x.loggedIn, false)
    assert.deepEqual(x.today, [])
    assert.equal(x.limit, DUELS_PER_DAY)
  })

  test('challenge input validation', async () => {
    err(await challenge(''), 400, 'empty')
    err(await challenge('   '), 400, 'empty')
    err(await challenge(17), 400, 'empty')
    err(await challenge('not a name!'), 400, 'blocked')
    err(await challenge('u/alice'), 400, 'blocked')
    err(await challenge('ALICE'), 400, 'blocked')
    err(await challenge('Nobody_here'), 404, 'not_found')
    assert.equal(mem.get(DK.outgoing(1, 't2_alice')), undefined)
  })

  test('a challenge creates a duel both players see', async () => {
    const r = ok(await challenge('u/bob'))
    assert.equal(r.duel.opponent, 'Bob', 'canonical name from Reddit')
    assert.equal(r.duel.outgoing, true)
    assert.equal(r.duel.status, 'open')
    assert.equal(r.duel.day, 1)
    assert.equal(r.outgoingToday, 1)
    assert.equal(r.limit, DUELS_PER_DAY)

    const mine = ok(await list())
    assert.equal(mine.today.length, 1)
    assert.equal(mine.outgoingToday, 1)
    assert.deepEqual(mine.record, {wins: 0, losses: 0, draws: 0})

    as('Bob')
    const theirs = ok(await list())
    assert.equal(theirs.today.length, 1)
    assert.equal(theirs.today[0]?.opponent, 'Alice')
    assert.equal(theirs.today[0]?.outgoing, false)
    assert.equal(theirs.outgoingToday, 0)
    const x = duelsOf(await state())
    assert.equal(x?.loggedIn, true)
    assert.equal(x?.today.length, 1)
    assert.equal(x?.played, false)

    // TTLs on every per-user / per-day key.
    assert.equal(mem.ttls.get(DK.duel(r.duel.id)), userDataTtlSeconds)
    assert.equal(mem.ttls.get(DK.index('alice')), userDataTtlSeconds)
    assert.equal(mem.ttls.get(DK.index('bob')), userDataTtlSeconds)
    assert.ok(mem.ttls.get(DK.outgoing(1, 't2_alice')))
    assert.ok(mem.ttls.get(DK.incoming(1, 'bob')))
    assert.ok(mem.ttls.get(DK.pairs(1)))
  })

  test('one duel per pair per day, in either direction', async () => {
    ok(await challenge('Bob'))
    err(await challenge('bob'), 409, 'already_answered')
    as('Bob')
    err(await challenge('Alice'), 409, 'already_answered')
    // A rejected duplicate does not use up a challenge.
    assert.equal(ok(await list()).outgoingToday, 0)
  })

  test('at most DUELS_PER_DAY outgoing challenges per day', async () => {
    const names = ['Bob', 'Carol', 'Dave', 'Erin', 'Frank', 'Grace']
    for (const n of names) accounts.set(n.toLowerCase(), n)
    for (const n of names.slice(0, DUELS_PER_DAY)) ok(await challenge(n))
    err(await challenge('Grace'), 429, 'rate_limited')
    assert.equal(mem.get(DK.outgoing(1, 't2_alice')), String(DUELS_PER_DAY))
    assert.equal(mem.hGet(DK.pairs(1), pairKey('alice', 'grace')), undefined)
    assert.equal(ok(await list()).today.length, DUELS_PER_DAY)
  })

  test('incoming challenges per player are capped', async () => {
    for (let i = 0; i < DUELS_INCOMING_PER_DAY; i++) {
      const n = `Fan${i}`
      accounts.set(n.toLowerCase(), n)
      as(n)
      ok(await challenge('Bob'))
    }
    as('Carol')
    err(await challenge('Bob'), 429, 'rate_limited')
    // Rolled back: Carol's count and the pair lock are released.
    assert.equal(mem.get(DK.outgoing(1, 't2_carol')), '0')
    assert.equal(mem.hGet(DK.pairs(1), pairKey('carol', 'bob')), undefined)
    ok(await challenge('Dave'))
  })

  test('a failing Reddit lookup falls back to the typed name', async () => {
    lookupFails = true
    const r = ok(await challenge('u/Zed_9'))
    assert.equal(r.duel.opponent, 'Zed_9')
  })

  test('writes are rate limited per minute', async () => {
    for (let i = 0; i < 10; i++) err(await withdraw('bad'), 400, 'empty')
    err(await withdraw('bad'), 429, 'rate_limited')
    err(await challenge('Bob'), 429, 'rate_limited')
  })

  test('both finish: scores compared, winner and record', async () => {
    const c = ok(await challenge('Bob'))
    const fin = await play(3)
    const after = duelsOf(fin)
    assert.ok(after, 'finish hook returns duel extras')
    assert.equal(after.played, true)
    assert.equal(after.today[0]?.status, 'open')
    assert.notEqual(after.today[0]?.myScore, null)
    const aliceScore = after.today[0]?.myScore ?? -1
    assert.equal(fin.finalScore, aliceScore)
    // Scores live in the duels hash with a TTL.
    assert.equal(mem.ttls.get(DK.scores(1)), userDataTtlSeconds)
    // Too late to withdraw once someone has played.
    err(await withdraw(c.duel.id), 409, 'game_over')

    as('Bob')
    const bobFin = duelsOf(await play(0))
    const d = bobFin?.today[0]
    assert.ok(d)
    assert.equal(d.status, 'finished')
    assert.equal(d.outcome, 'lost')
    assert.equal(d.winner, 'Alice')
    assert.equal(d.theirScore, aliceScore)
    assert.ok((d.myScore ?? 0) < aliceScore)

    const bobList = ok(await list())
    assert.deepEqual(bobList.record, {wins: 0, losses: 1, draws: 0})
    as('Alice')
    const aliceList = ok(await list())
    assert.deepEqual(aliceList.record, {wins: 1, losses: 0, draws: 0})
    assert.equal(aliceList.today[0]?.winner, 'Alice')
  })

  test('scores cannot be forged by the client', async () => {
    ok(await challenge('Bob'))
    // Extra body fields are ignored; the score only comes from the finish hook.
    ok(
      await post<DuelChallengeRsp>(DuelsEndpoint.Challenge, {
        opponent: 'Carol',
        score: 999,
        myScore: 999,
      }),
    )
    assert.equal(mem.hGet(DK.scores(1), 'alice'), undefined)
    assert.deepEqual(mem.hGetAll(DK.scores(1)), {})
  })

  test('withdraw rules', async () => {
    const a = ok(await challenge('Bob'))
    const b = ok(await challenge('Carol'))
    err(await withdraw('nope'), 400, 'empty')
    err(await withdraw('1-zzzzzzzzzzzz'), 404, 'not_found')
    as('Dave')
    err(await withdraw(a.duel.id), 404, 'not_found')
    // The opponent may withdraw too.
    as('Bob')
    const w = ok(await withdraw(a.duel.id))
    assert.equal(w.duel.status, 'withdrawn')
    assert.equal(w.duel.canWithdraw, false)
    // Idempotent.
    assert.equal(ok(await withdraw(a.duel.id)).duel.status, 'withdrawn')
    as('Alice')
    const w2 = ok(await withdraw(b.duel.id))
    assert.equal(w2.duel.status, 'withdrawn')
    const l = ok(await list())
    assert.deepEqual(
      l.today.map(d => d.status),
      ['withdrawn', 'withdrawn'],
    )
    assert.deepEqual(l.record, {wins: 0, losses: 0, draws: 0})
    // Withdrawals do not refund the daily allowance.
    assert.equal(l.outgoingToday, 2)
  })

  test('day rollover settles forfeits and expired duels', async () => {
    ok(await challenge('Bob'))
    ok(await challenge('Carol'))
    await play(2)
    const out = await rollover(Date.now(), {force: true})
    assert.equal(out.rolled, true)

    // Bob plays yesterday's post late: it no longer counts for the duel.
    as('Bob', 't3_post1')
    await play(5)
    assert.equal(mem.hGet(DK.scores(1), 'bob'), undefined)
    // Challenges only from today's post.
    err(await challenge('Dave'), 409, 'closed')

    as('Alice', 't3_post2')
    const l = ok(await list())
    assert.equal(l.day, 2)
    assert.deepEqual(l.today, [])
    assert.equal(l.past.length, 2)
    for (const d of l.past) {
      assert.equal(d.status, 'finished')
      assert.equal(d.outcome, 'won')
      assert.equal(d.forfeit, true)
      assert.equal(d.winner, 'Alice')
    }
    assert.deepEqual(l.record, {wins: 2, losses: 0, draws: 0})
    assert.equal(l.outgoingToday, 0, 'allowance resets on the new day')

    as('Bob', 't3_post2')
    const bob = ok(await list())
    assert.equal(bob.past[0]?.outcome, 'lost')
    assert.deepEqual(bob.record, {wins: 0, losses: 1, draws: 0})
  })

  test('a duel nobody played expires', async () => {
    as('Carol')
    ok(await challenge('Dave'))
    await rollover(Date.now(), {force: true})
    as('Dave', 't3_post2')
    const l = ok(await list())
    assert.equal(l.past[0]?.status, 'expired')
    assert.deepEqual(l.record, {wins: 0, losses: 0, draws: 0})
  })

  test('a draw when both score the same', async () => {
    ok(await challenge('Bob'))
    await play(1)
    as('Bob')
    const d = duelsOf(await play(1))?.today[0]
    assert.equal(d?.outcome, 'draw')
    assert.equal(d?.winner, null)
    assert.deepEqual(ok(await list()).record, {wins: 0, losses: 0, draws: 1})
  })

  test('a player who finished before being challenged still counts', async () => {
    as('Bob')
    await play(4)
    as('Alice')
    const r = ok(await challenge('Bob'))
    assert.notEqual(r.duel.theirScore, null)
    assert.equal(r.duel.myScore, null)
    assert.equal(r.duel.status, 'open')
    assert.equal(r.duel.canWithdraw, false)
  })

  test('corrupt duel records are skipped, not fatal', async () => {
    const r = ok(await challenge('Bob'))
    mem.set(DK.duel(r.duel.id), '{broken')
    const l = ok(await list())
    assert.deepEqual(l.today, [])
    const s = await state()
    assert.deepEqual(duelsOf(s)?.today, [])
  })

  test('the player index is trimmed to its cap', async () => {
    const key = DK.index('alice')
    for (let i = 0; i < 70; i++) {
      mem.zAdd(key, {member: `0-old${String(i).padStart(9, '0')}`, score: i})
    }
    ok(await challenge('Bob'))
    assert.ok(mem.zCard(key) <= 60)
    assert.ok(mem.zScore(key, `0-old${'0'.repeat(9)}`) === undefined)
  })
})

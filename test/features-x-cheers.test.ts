// Feature tests: cheers. Pure helpers are unit-tested; the routes and the state hook are exercised
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration (the registry index does not
// list it yet). Redis/reddit calls the shared mock lacks are patched locally and restored after.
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
import '../src/server/features/cheers.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  CK,
  COUNTS_TTL_SECONDS,
  cheerableDay,
  cooldownLeft,
  parseCounts,
  parseSendBody,
} from '../src/server/features/cheers.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  CHEER_COOLDOWN_SECONDS,
  CHEER_EMOJI,
  CHEER_KINDS,
  CHEER_LABEL,
  CHEERS_PER_DAY_MAX,
  type CheerMsg,
  type CheerSendRsp,
  type CheersCountsRsp,
  CheersEndpoint,
  type CheersState,
  cheersChannel,
  emptyCheerCounts,
  isCheerCounts,
  isCheerKind,
  isCheerMsg,
  isCheerNonce,
  isCheersState,
  mergeCheerCounts,
} from '../src/shared/features/cheers.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'cheers'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
/** Messages captured from realtime.send. */
const sent: {channel: string; msg: unknown}[] = []
let failSend = false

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
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const gone = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return gone.length ? mem.zRem(key, gone) : 0
    },
  )
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
  stub(realtime, 'send', async (channel: string, msg: unknown) => {
    if (failSend && channel.startsWith('agora_cheers_')) {
      throw Error('realtime down')
    }
    sent.push({channel, msg})
  })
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
  sent.length = 0
  failSend = false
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
const xOf = (s: StateRsp) => s.extras?.[ID] as CheersState | undefined
const cheer = (body: unknown) =>
  post<CheerSendRsp | ErrorRsp>(CheersEndpoint.Send, body)
const countsReq = () => get<CheersCountsRsp | ErrorRsp>(CheersEndpoint.Counts)
/** Lets `userId` cheer again right away (expires their cooldown key). */
const clearCooldown = (userId: string) => mem.del(CK.cooldown(userId))
const cheerMsgs = () => sent.filter(s => s.channel.startsWith('agora_cheers_'))

// ------------------------------------------------------------------ pure helpers

test('shared: kinds, emoji, labels and channel names', () => {
  assert.deepEqual([...CHEER_KINDS], ['clap', 'fire', 'temple', 'olive'])
  assert.deepEqual(
    CHEER_KINDS.map(k => CHEER_EMOJI[k]),
    ['👏', '🔥', '🏛️', '🫒'],
  )
  for (const k of CHEER_KINDS) assert.ok(CHEER_LABEL[k].length > 0)
  assert.equal(cheersChannel(7), 'agora_cheers_7')
  assert.equal(cheersChannel(-3), 'agora_cheers_0')
  assert.equal(cheersChannel(2.9), 'agora_cheers_2')
  assert.equal(cheersChannel(Number.NaN), 'agora_cheers_0')
  assert.match(cheersChannel(123456), /^[A-Za-z0-9_]+$/)
  assert.notEqual(cheersChannel(1), 'agora_live_day_1')
})

test('shared: isCheerKind / isCheerNonce', () => {
  for (const k of CHEER_KINDS) assert.ok(isCheerKind(k))
  for (const v of ['CLAP', '👏', '', null, undefined, 1, {}, ['fire']]) {
    assert.ok(!isCheerKind(v), String(v))
  }
  assert.ok(isCheerNonce('abc12345'))
  assert.ok(isCheerNonce('a'.repeat(32)))
  for (const v of ['short', 'a'.repeat(33), 'ABCDEFGH', 'abc-1234', 5, null]) {
    assert.ok(!isCheerNonce(v), String(v))
  }
})

test('shared: counts validation and merge', () => {
  const zero = emptyCheerCounts()
  assert.deepEqual(zero, {clap: 0, fire: 0, temple: 0, olive: 0, total: 0})
  assert.ok(isCheerCounts(zero))
  assert.ok(!isCheerCounts({...zero, fire: -1}))
  assert.ok(!isCheerCounts({...zero, fire: 1.5}))
  assert.ok(!isCheerCounts({clap: 0, fire: 0, temple: 0, total: 0}))
  assert.ok(!isCheerCounts(null))
  const a = {clap: 3, fire: 0, temple: 1, olive: 0, total: 4}
  const b = {clap: 1, fire: 2, temple: 1, olive: 5, total: 9}
  assert.deepEqual(mergeCheerCounts(a, b), {
    clap: 3,
    fire: 2,
    temple: 1,
    olive: 5,
    total: 11,
  })
  assert.deepEqual(mergeCheerCounts(a, zero), a)
})

test('shared: isCheerMsg / isCheersState reject malformed data', () => {
  const msg: CheerMsg = {
    t: 'cheer',
    postDay: 1,
    kind: 'fire',
    from: '',
    counts: emptyCheerCounts(),
    at: 1,
  }
  assert.ok(isCheerMsg(msg))
  assert.ok(!isCheerMsg({...msg, t: 'finish'}))
  assert.ok(!isCheerMsg({...msg, kind: 'boo'}))
  assert.ok(!isCheerMsg({...msg, counts: {}}))
  assert.ok(!isCheerMsg({...msg, from: undefined}))
  assert.ok(!isCheerMsg('cheer'))
  const st: CheersState = {
    channel: 'agora_cheers_1',
    postDay: 1,
    counts: emptyCheerCounts(),
    signedIn: true,
    mine: 0,
    cooldownMs: 0,
  }
  assert.ok(isCheersState(st))
  assert.ok(!isCheersState({...st, channel: 'bad channel!'}))
  assert.ok(!isCheersState({...st, cooldownMs: -1}))
  assert.ok(!isCheersState({...st, mine: 'x'}))
})

test('parseCounts survives garbage', () => {
  assert.deepEqual(parseCounts(null), emptyCheerCounts())
  assert.deepEqual(parseCounts(undefined), emptyCheerCounts())
  assert.deepEqual(
    parseCounts({clap: '2', fire: '-4', temple: 'x', olive: '3', boo: '9'}),
    {clap: 2, fire: 0, temple: 0, olive: 3, total: 5},
  )
})

test('cooldownLeft clamps to the cooldown window', () => {
  const full = CHEER_COOLDOWN_SECONDS * 1000
  assert.equal(cooldownLeft(null, 1000), 0)
  assert.equal(cooldownLeft('', 1000), 0)
  assert.equal(cooldownLeft('1000', 1000), full)
  assert.equal(cooldownLeft('1000', 3000), full - 2000)
  assert.equal(cooldownLeft('1000', 1000 + full + 1), 0)
  assert.equal(cooldownLeft('1000', 0), full, 'clock skew never exceeds max')
  assert.equal(cooldownLeft('garbage', 0), full)
})

test('parseSendBody validates the kind and drops bad nonces', () => {
  assert.deepEqual(parseSendBody({kind: 'clap'}), {kind: 'clap', from: ''})
  assert.deepEqual(parseSendBody({kind: 'olive', from: 'abcd1234'}), {
    kind: 'olive',
    from: 'abcd1234',
  })
  assert.deepEqual(parseSendBody({kind: 'fire', from: '<script>'}), {
    kind: 'fire',
    from: '',
  })
  for (const b of [
    {},
    {kind: 'boo'},
    {kind: 1},
    {kind: ['fire']},
    {kind: null},
  ]) {
    assert.throws(
      () => parseSendBody(b as Record<string, unknown>),
      (e: unknown) => e instanceof FeatureError && e.status === 400,
      JSON.stringify(b),
    )
  }
})

test('cheerableDay accepts only real days up to today', () => {
  assert.ok(cheerableDay(1, 1))
  assert.ok(cheerableDay(3, 5))
  assert.ok(!cheerableDay(0, 5))
  assert.ok(!cheerableDay(6, 5))
  assert.ok(!cheerableDay(1.5, 5))
})

// ------------------------------------------------------------------ routes

test('state extras: channel, empty counts, signed-in flag', async () => {
  const x = xOf(await state())
  assert.ok(x, 'extras present')
  assert.ok(isCheersState(x))
  assert.equal(x.channel, cheersChannel(x.postDay))
  assert.deepEqual(x.counts, emptyCheerCounts())
  assert.equal(x.signedIn, true)
  assert.equal(x.mine, 0)
  assert.equal(x.cooldownMs, 0)
  as(undefined)
  const anon = xOf(await state())
  assert.equal(anon?.signedIn, false)
  assert.equal(anon?.mine, 0)
})

test('send: logged out gets 401 login_required and nothing is stored', async () => {
  as(undefined)
  err(await cheer({kind: 'fire'}), 401, 'login_required')
  assert.equal(cheerMsgs().length, 0)
  assert.deepEqual(mem.hGetAll(CK.counts(1)), {})
})

test('send: bad kind is rejected before the rate limit is spent', async () => {
  err(await cheer({kind: 'boo'}), 400, 'empty')
  err(await cheer({}), 400, 'empty')
  assert.equal(mem.get(CK.cooldown('t2_alice')), undefined)
  ok(await cheer({kind: 'clap'}))
})

test('send: counts, broadcasts on its own channel, never leaks the user', async () => {
  const r = ok(await cheer({kind: 'fire', from: 'tab12345'}))
  assert.equal(r.kind, 'fire')
  assert.equal(r.mine, 1)
  assert.equal(r.delivered, true)
  assert.equal(r.cooldownMs, CHEER_COOLDOWN_SECONDS * 1000)
  assert.deepEqual(r.counts, {clap: 0, fire: 1, temple: 0, olive: 0, total: 1})
  const msgs = cheerMsgs()
  assert.equal(msgs.length, 1)
  assert.equal(msgs[0]?.channel, 'agora_cheers_1')
  const m = msgs[0]?.msg
  assert.ok(isCheerMsg(m))
  assert.equal(m.kind, 'fire')
  assert.equal(m.from, 'tab12345')
  assert.equal(m.postDay, 1)
  assert.deepEqual(m.counts, r.counts)
  const json = JSON.stringify(m)
  assert.ok(!json.includes('t2_alice'))
  assert.ok(!json.includes('name_t2_alice'))
})

test('send: one cheer per user per cooldown; other users unaffected', async () => {
  ok(await cheer({kind: 'clap'}))
  const r = await cheer({kind: 'clap'})
  err(r, 429, 'rate_limited')
  assert.match((r.body as ErrorRsp).error, /\d+s left/)
  as('t2_bob')
  ok(await cheer({kind: 'olive'}))
  as('t2_alice')
  // The cooldown key expires on its own (short TTL)...
  const exp = mem.expiresAt.get(CK.cooldown('t2_alice'))
  assert.ok(exp !== undefined)
  assert.ok(exp - Date.now() <= CHEER_COOLDOWN_SECONDS * 1000)
  // ...after which the user may cheer again.
  mem.now = () => Date.now() + CHEER_COOLDOWN_SECONDS * 1000 + 10
  try {
    ok(await cheer({kind: 'temple'}))
  } finally {
    mem.now = () => Date.now()
  }
  const c = ok(await countsReq())
  assert.deepEqual(c.counts, {clap: 1, fire: 0, temple: 1, olive: 1, total: 3})
})

test('send: parallel bursts only count once', async () => {
  const rs = await Promise.all(
    Array.from({length: 6}, () => cheer({kind: 'fire'})),
  )
  assert.equal(rs.filter(r => r.status === 200).length, 1)
  assert.equal(rs.filter(r => r.status === 429).length, 5)
  assert.equal(parseCounts(mem.hGetAll(CK.counts(1))).total, 1)
})

test('send: daily cap per user', async () => {
  mem.hSet(CK.users(1), {t2_alice: String(CHEERS_PER_DAY_MAX)})
  const r = await cheer({kind: 'clap'})
  err(r, 429, 'rate_limited')
  assert.match((r.body as ErrorRsp).error, /tomorrow/)
  assert.equal(parseCounts(mem.hGetAll(CK.counts(1))).total, 0)
  assert.equal(cheerMsgs().length, 0)
})

test('send: TTLs on day counts and per-user data', async () => {
  ok(await cheer({kind: 'clap'}))
  assert.equal(mem.ttls.get(CK.counts(1)), COUNTS_TTL_SECONDS)
  assert.equal(mem.ttls.get(CK.users(1)), userDataTtlSeconds)
  assert.ok(COUNTS_TTL_SECONDS <= 30 * 24 * 3600)
})

test('send: realtime failure still counts the cheer, delivered=false', async () => {
  failSend = true
  const r = ok(await cheer({kind: 'olive'}))
  assert.equal(r.delivered, false)
  assert.equal(r.counts.olive, 1)
  assert.equal(cheerMsgs().length, 0)
})

test('state reflects counts, my cheers and the remaining cooldown', async () => {
  ok(await cheer({kind: 'clap'}))
  as('t2_bob')
  ok(await cheer({kind: 'clap'}))
  clearCooldown('t2_bob')
  ok(await cheer({kind: 'fire'}))
  const bob = xOf(await state())
  assert.equal(bob?.mine, 2)
  assert.deepEqual(bob?.counts, {
    clap: 2,
    fire: 1,
    temple: 0,
    olive: 0,
    total: 3,
  })
  assert.ok((bob?.cooldownMs ?? 0) > 0)
  assert.ok((bob?.cooldownMs ?? 0) <= CHEER_COOLDOWN_SECONDS * 1000)
  as('t2_carol')
  const carol = xOf(await state())
  assert.equal(carol?.mine, 0)
  assert.equal(carol?.cooldownMs, 0)
  assert.equal(carol?.counts.total, 3)
})

test('counts endpoint works logged out and is read-only', async () => {
  ok(await cheer({kind: 'temple'}))
  as(undefined)
  const versions = mem.version(CK.counts(1))
  const c = ok(await countsReq())
  assert.equal(c.postDay, 1)
  assert.equal(c.counts.temple, 1)
  assert.equal(mem.version(CK.counts(1)), versions)
})

test('a broken counts hash does not break the core state', async () => {
  mem.set(CK.counts(1), 'not a hash')
  const s = await state()
  assert.equal(xOf(s), undefined, 'cheers extras skipped')
  assert.ok(s.day >= 1, 'core state still served')
})

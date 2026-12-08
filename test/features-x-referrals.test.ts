// Feature test: referrals (invite codes, "Citizens you brought"). Exercised end to end through
// the real router with the in-memory Redis/Reddit mocks. The feature registry index does not
// include this module yet, so it is imported here for its side-effect registration.
import '../src/server/features/referrals.ts'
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
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  canRedeemAfter,
  codeBlocked,
  creditOnFinish,
  parseOwner,
  parseRecent,
  parseRef,
  pushRecent,
  RK,
  randomCode,
} from '../src/server/features/referrals.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  isReferralCode,
  normaliseReferralCode,
  REFERRAL_CODE_ALPHABET,
  REFERRAL_CODE_LENGTH,
  REFERRAL_RECENT_MAX,
  REFERRAL_REDEEM_BEFORE_GAMES,
  ReferralsEndpoint,
  type ReferralsExtras,
  type ReferralsFinishExtras,
  type ReferralsMeRsp,
  type ReferralsRedeemRsp,
  referralShareText,
} from '../src/shared/features/referrals.ts'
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
/** Logs in as t2_<id> with username Name_<id>. */
function as(id: string | undefined, postId = 't3_post1') {
  ctx = {
    postId,
    userId: id ? `t2_${id}` : undefined,
    username: id ? `Name_${id}` : undefined,
  }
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

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(reddit, 'submitComment', async () => {
    throw Error('comments are not under test')
  })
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
  as('alice')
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

const me = async () =>
  ok(await get<ReferralsMeRsp | ErrorRsp>(ReferralsEndpoint.Me))
const redeem = (code: unknown) =>
  post<ReferralsRedeemRsp | ErrorRsp>(ReferralsEndpoint.Redeem, {code})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const extrasOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.referrals as ReferralsExtras | undefined

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Zeppelin']
const labels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Finds one label then misses until the game ends; returns the final response. */
async function play(): Promise<GuessRsp> {
  let last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: labels[0]}))
  for (const j of JUNK) {
    if (last.state.status !== 'playing') break
    last = ok(await post<GuessRsp>(Endpoint.Guess, {guess: j}))
  }
  assert.notEqual(last.state.status, 'playing')
  return last
}

/** Alice's invite code (created on demand). */
async function codeOf(id: string): Promise<string> {
  const saved = ctx
  as(id)
  const c = (await me()).code
  ctx = saved
  return c
}

// ================================================================== pure helpers

test('referrals: normaliseReferralCode accepts spacing, case and the AGORA- prefix', () => {
  assert.equal(normaliseReferralCode('bk7q2m'), 'BK7Q2M')
  assert.equal(normaliseReferralCode(' bk7 q2m '), 'BK7Q2M')
  assert.equal(normaliseReferralCode('BK7-Q2M'), 'BK7Q2M')
  assert.equal(normaliseReferralCode('agora-bk7q2m'), 'BK7Q2M')
  assert.equal(normaliseReferralCode('BK7Q2'), null)
  assert.equal(normaliseReferralCode('BK7Q2MM'), null)
  assert.equal(normaliseReferralCode('BKAQ2M'), null) // vowel
  assert.equal(normaliseReferralCode('BK0Q2M'), null) // zero
  assert.equal(normaliseReferralCode(''), null)
  assert.equal(normaliseReferralCode(42), null)
  assert.equal(normaliseReferralCode('x'.repeat(41)), null)
  assert.ok(isReferralCode('BK7Q2M'))
  assert.ok(!isReferralCode('bk7q2m'))
  assert.ok(!isReferralCode(null))
})

test('referrals: randomCode uses the alphabet and length', () => {
  const zeros = randomCode(n => new Uint32Array(n))
  assert.equal(zeros, REFERRAL_CODE_ALPHABET[0]?.repeat(REFERRAL_CODE_LENGTH))
  const seq = randomCode(n => Uint32Array.from({length: n}, (_, i) => i + 28))
  assert.equal(seq, REFERRAL_CODE_ALPHABET.slice(0, REFERRAL_CODE_LENGTH))
  for (let i = 0; i < 50; i++) assert.ok(isReferralCode(randomCode()))
})

test('referrals: codeBlocked uses the core moderation filter', () => {
  assert.equal(codeBlocked('BK7Q2M'), false)
  assert.equal(codeBlocked('KKK'), true)
})

test('referrals: parsers tolerate bad data', () => {
  assert.equal(parseOwner(null), null)
  assert.equal(parseOwner('nope'), null)
  assert.equal(parseOwner('{"u":""}'), null)
  assert.deepEqual(parseOwner('{"u":"t2_a"}'), {u: 't2_a', n: ''})
  assert.equal(parseRef('{}'), null)
  assert.equal(parseRef('[broken'), null)
  assert.deepEqual(parseRef('{"by":"t2_a","at":"x","credited":1}'), {
    by: 't2_a',
    byName: '',
    code: '',
    at: 0,
    credited: false,
  })
  assert.deepEqual(parseRecent('["a",3,"",null,"b"]'), ['a', 'b'])
  assert.deepEqual(parseRecent('{"a":1}'), [])
  assert.deepEqual(parseRecent(undefined), [])
})

test('referrals: pushRecent puts the newest first, dedupes and caps', () => {
  assert.deepEqual(pushRecent(['b', 'A'], 'a'), ['a', 'b'])
  const many = Array.from({length: REFERRAL_RECENT_MAX}, (_, i) => `u${i}`)
  const out = pushRecent(many, 'new')
  assert.equal(out.length, REFERRAL_RECENT_MAX)
  assert.equal(out[0], 'new')
})

test('referrals: share text and redeem window', () => {
  const t = referralShareText('BK7Q2M', 'testsub')
  assert.match(t, /BK7Q2M/)
  assert.match(t, /r\/testsub/)
  assert.match(referralShareText('BK7Q2M', ''), /Reddit/)
  assert.ok(canRedeemAfter(0))
  assert.ok(canRedeemAfter(REFERRAL_REDEEM_BEFORE_GAMES - 1))
  assert.ok(!canRedeemAfter(REFERRAL_REDEEM_BEFORE_GAMES))
})

// ================================================================== routes

test('referrals: logged-out players get login_required and no extras', async () => {
  as(undefined)
  err(await get(ReferralsEndpoint.Me), 401, 'login_required')
  err(await redeem('BK7Q2M'), 401, 'login_required')
  assert.equal(extrasOf(await state()), undefined)
})

test('referrals: me creates one stable code with TTLs', async () => {
  const a = await me()
  assert.ok(isReferralCode(a.code))
  assert.equal(a.brought, 0)
  assert.equal(a.pending, 0)
  assert.deepEqual(a.recent, [])
  assert.equal(a.referredBy, null)
  assert.equal(a.canRedeem, true)
  assert.equal(a.gamesPlayed, 0)
  assert.equal(a.redeemBeforeGames, REFERRAL_REDEEM_BEFORE_GAMES)
  assert.match(a.shareText, new RegExp(a.code))
  assert.match(a.shareText, /r\/testsub/)
  assert.equal((await me()).code, a.code)

  assert.equal(mem.get(RK.mine('t2_alice')), a.code)
  assert.deepEqual(parseOwner(mem.get(RK.code(a.code))), {
    u: 't2_alice',
    n: 'Name_alice',
  })
  assert.ok(mem.ttls.get(RK.mine('t2_alice')) === userDataTtlSeconds)
  assert.ok(mem.expiresAt.has(RK.code(a.code)))

  as('bob')
  assert.notEqual((await me()).code, a.code)
})

test('referrals: an expired code is reclaimed, a stolen one replaced', async () => {
  const code = (await me()).code
  mem.del(RK.code(code))
  assert.equal((await me()).code, code)
  assert.equal(parseOwner(mem.get(RK.code(code)))?.u, 't2_alice')

  // The code key now belongs to someone else (expired and re-drawn).
  mem.set(RK.code(code), JSON.stringify({u: 't2_zed', n: 'zed'}))
  const next = (await me()).code
  assert.notEqual(next, code)
  assert.equal(parseOwner(mem.get(RK.code(next)))?.u, 't2_alice')
  assert.equal(parseOwner(mem.get(RK.code(code)))?.u, 't2_zed')
})

test('referrals: redeem validates input', async () => {
  const code = await codeOf('alice')
  as('bob')
  err(await redeem(''), 400, 'empty')
  err(await redeem(7), 400, 'empty')
  err(await redeem('x'.repeat(41)), 400, 'too_long')
  err(await redeem('NOPE'), 400, 'empty')
  err(await redeem('BBBBBB'.replace(/B/g, 'C')), 404, 'not_found')
  as('alice')
  err(await redeem(code), 400, 'blocked') // self-referral
  err(await redeem(code.toLowerCase()), 400, 'blocked')
  assert.equal(mem.get(RK.ref('t2_alice')), undefined)
})

test('referrals: a newcomer redeems once, the referrer is credited on their first finish', async () => {
  const code = await codeOf('alice')
  as('bob')
  const s0 = extrasOf(await state())
  assert.deepEqual(s0, {brought: 0, canRedeem: true})

  const r = ok(
    await redeem(` ${code.slice(0, 3)}-${code.slice(3).toLowerCase()}`),
  )
  assert.equal(r.referrer, 'Name_alice')
  assert.equal(r.creditedNow, false)
  assert.equal(r.me.referredBy, 'Name_alice')
  assert.equal(r.me.credited, false)
  assert.equal(r.me.canRedeem, false)
  assert.equal(
    mem.ttls.has(RK.ref('t2_bob')) || mem.expiresAt.has(RK.ref('t2_bob')),
    true,
  )
  assert.deepEqual(extrasOf(await state()), {brought: 0, canRedeem: false})

  // Only once, even with another valid code.
  const other = await codeOf('carol')
  err(await redeem(other), 409, 'already_answered')
  err(await redeem(code), 409, 'already_answered')

  as('alice')
  let a = await me()
  assert.equal(a.brought, 0)
  assert.equal(a.pending, 1)

  as('bob')
  const fin = await play()
  assert.deepEqual(fin.extras?.referrals as ReferralsFinishExtras, {
    credited: 'Name_alice',
  })
  const b = await me()
  assert.equal(b.credited, true)
  assert.equal(b.gamesPlayed, 1)

  as('alice')
  a = await me()
  assert.equal(a.brought, 1)
  assert.equal(a.pending, 0)
  assert.deepEqual(a.recent, ['Name_bob'])
  assert.deepEqual(extrasOf(await state()), {brought: 1, canRedeem: true})
  assert.equal(mem.ttls.get(RK.brought('t2_alice')), userDataTtlSeconds)
})

test('referrals: credit is never counted twice', async () => {
  const code = await codeOf('alice')
  as('bob')
  ok(await redeem(code))
  await play()
  // Simulate a lost "credited" flag: the next finish must not add a second credit.
  const ref = parseRef(mem.get(RK.ref('t2_bob')))
  assert.ok(ref?.credited)
  mem.set(RK.ref('t2_bob'), JSON.stringify({...ref, credited: false}))
  assert.equal(await creditOnFinish('t2_bob', 'Name_bob', Date.now()), null)
  assert.equal(parseRef(mem.get(RK.ref('t2_bob')))?.credited, true)
  // Already credited: nothing happens at all.
  assert.equal(await creditOnFinish('t2_bob', 'Name_bob', Date.now()), null)
  assert.equal(mem.get(RK.games('t2_bob')), '3')
  as('alice')
  const a = await me()
  assert.equal(a.brought, 1)
  assert.deepEqual(a.recent, ['Name_bob'])
  assert.equal(mem.hLen(RK.brought('t2_alice')), 1)
})

test('referrals: redeeming after a finished game credits right away', async () => {
  const code = await codeOf('alice')
  as('bob')
  const fin = await play()
  assert.equal(fin.extras?.referrals, undefined)
  const r = ok(await redeem(code))
  assert.equal(r.creditedNow, true)
  assert.equal(r.me.credited, true)
  assert.equal(r.me.gamesPlayed, 1)
  as('alice')
  const a = await me()
  assert.equal(a.brought, 1)
  assert.equal(a.pending, 0)
})

test('referrals: veterans cannot redeem (counter, streak or leaderboards)', async () => {
  const code = await codeOf('alice')

  as('bob')
  mem.set(RK.games('t2_bob'), String(REFERRAL_REDEEM_BEFORE_GAMES))
  err(await redeem(code), 409, 'closed')
  assert.deepEqual(extrasOf(await state()), {brought: 0, canRedeem: false})

  as('carol')
  mem.hSet(K.streak('t2_carol'), {current: '0', best: '5', lastDay: '0'})
  err(await redeem(code), 409, 'closed')

  // Games played before this feature existed are found on recent leaderboards.
  as('dave')
  mem.set(K.currentDay, '10')
  for (const d of [10, 8, 3]) {
    mem.zAdd(K.leaderboard(d), {member: 't2_dave', score: 10})
  }
  const d = await me()
  assert.equal(d.canRedeem, false)
  assert.equal(d.gamesPlayed, 3)
  // The scan result is written back so the cheap state check agrees.
  assert.equal(mem.get(RK.games('t2_dave')), '3')
  err(await redeem(code), 409, 'closed')

  // Two games on the leaderboards: still a newcomer.
  as('erin')
  for (const d of [9, 7]) {
    mem.zAdd(K.leaderboard(d), {member: 't2_erin', score: 10})
  }
  const e = await me()
  assert.equal(e.gamesPlayed, 2)
  assert.equal(e.canRedeem, true)
})

test('referrals: circular referrals are refused', async () => {
  const aliceCode = await codeOf('alice')
  const bobCode = await codeOf('bob')
  as('bob')
  ok(await redeem(aliceCode))
  as('alice')
  err(await redeem(bobCode), 400, 'blocked')
  // A third player may still use bob's code.
  as('carol')
  ok(await redeem(bobCode))
  as('bob')
  assert.equal((await me()).pending, 1)
})

test('referrals: redeem is rate limited and wrong codes are capped per day', async () => {
  as('bob')
  let limited = false
  for (let i = 0; i < 12; i++) {
    const r = await redeem('CCCCCC')
    if (r.status === 429) {
      err(r, 429, 'rate_limited')
      limited = true
      break
    }
    err(r, 404, 'not_found')
  }
  assert.ok(limited, 'expected a per-minute limit')

  // Daily cap on wrong codes, independent of the minute bucket.
  as('carol')
  const code = await codeOf('alice')
  const day = Math.floor(Date.now() / 86_400_000)
  mem.set(RK.fails('t2_carol', day), '10')
  err(await redeem(code), 429, 'rate_limited')
})

test('referrals: state extras are cheap and per user', async () => {
  as('bob')
  assert.deepEqual(extrasOf(await state()), {brought: 0, canRedeem: true})
  await play()
  // One finished game: still a newcomer.
  assert.deepEqual(extrasOf(await state()), {brought: 0, canRedeem: true})
  assert.equal(mem.get(RK.games('t2_bob')), '1')
  assert.equal(mem.ttls.get(RK.games('t2_bob')), userDataTtlSeconds)
})

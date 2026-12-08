// Feature test: account-gate. Pure helpers (setting parsing/validation, the verdict and its
// message, profile parsing), then the answer gate, state extras, the mod-only status route and the
// settings validation endpoints end to end through the real router with the in-memory
// Redis/Reddit mocks. settings.get, reddit.getUserById / getModerators and the Redis commands the
// shared mock lacks are stubbed locally.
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
import {userDataTtlSeconds} from '../src/server/config.ts'
import '../src/server/features/account-gate.ts'
import {
  AGK,
  configFromSettings,
  evaluateGate,
  GATE_OFF,
  PROFILE_TTL_SECONDS,
  parseProfile,
  resetAccountGateCache,
  STATUS_PER_MINUTE,
} from '../src/server/features/account-gate.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  ACCOUNT_GATE_ID,
  AccountGateEndpoint,
  type AccountGateExtras,
  AccountGateSetting,
  type AccountGateStatusRsp,
  describeGate,
  gateEnabled,
  gateRuleError,
  isAccountGateExtras,
  isAccountGateStatusRsp,
  parseGateRule,
} from '../src/shared/features/account-gate.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = ACCOUNT_GATE_ID
const DAY = 86_400_000
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

/** Subreddit settings served by the stubbed settings.get / getAll. */
const settingValues = new Map<string, unknown>()
/** Moderators (lowercase usernames) for the stubbed reddit.getModerators. */
const mods = new Set<string>()
type FakeUser = {createdAt: Date; linkKarma: number; commentKarma: number}
/** Accounts served by the stubbed reddit.getUserById. */
const users = new Map<string, FakeUser>()
/** User ids passed to reddit.getUserById. */
const lookups: string[] = []
/** When true, reddit.getUserById throws. */
let lookupFails = false
let settingsFail = false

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

const devvitCtx = () =>
  ({
    appName: 'agora',
    subredditName: 'testsub',
    subredditId: 't5_test',
    postId: ctx.postId,
    userId: ctx.userId,
    username: ctx.username,
  }) as unknown as Context

function quietError(msg: string): Error {
  const e = Error(msg)
  e.stack = msg
  return e
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hScan', async (key: string) => ({
    cursor: 0,
    fieldValues: Object.entries(mem.hGetAll(key)).map(([field, value]) => ({
      field,
      value,
    })),
  }))
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const drop = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return drop.length > 0 ? mem.zRem(key, drop) : 0
    },
  )
  stub(reddit, 'getUserById', async (id: string) => {
    lookups.push(id)
    if (lookupFails) throw quietError('reddit is down')
    return users.get(id)
  })
  stub(reddit, 'getModerators', (o: {username?: string}) => ({
    all: async () =>
      o.username && mods.has(o.username.toLowerCase())
        ? [{username: o.username}]
        : [],
  }))
  stub(reddit, 'submitComment', async () => {
    throw quietError('comments are not under test')
  })
  stub(reddit, 'sendPrivateMessage', async () => undefined)
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => {
    if (settingsFail) throw quietError('settings down')
    return Object.fromEntries(settingValues)
  })
  stub(settings, 'get', async (name: string) => {
    if (settingsFail) throw quietError('settings down')
    return settingValues.get(name)
  })
  stub(scheduler, 'runJob', async () => 'job1')
  server = createServer(async (req, rsp) => {
    await runWithContext(devvitCtx(), () => onReq(req, rsp))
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
  mem.now = () => Date.now()
  fake.reset()
  settingValues.clear()
  mods.clear()
  users.clear()
  lookups.length = 0
  lookupFails = false
  settingsFail = false
  resetAccountGateCache()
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

const answer = (text = 'pizza') =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: text})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const extrasOf = (s: StateRsp) =>
  s.extras?.[ID] as AccountGateExtras | undefined
const status = () =>
  get<AccountGateStatusRsp | ErrorRsp>(AccountGateEndpoint.Status)

function account(userId: string, ageDays: number, karma: number): void {
  users.set(userId, {
    createdAt: new Date(Date.now() - ageDays * DAY),
    linkKarma: Math.floor(karma / 2),
    commentKarma: karma - Math.floor(karma / 2),
  })
}

function gate(minAgeDays: number, minKarma: number): void {
  settingValues.set(AccountGateSetting.minAgeDays, minAgeDays)
  settingValues.set(AccountGateSetting.minKarma, minKarma)
  resetAccountGateCache()
}

// ================================================================== pure helpers

test('parseGateRule / gateRuleError accept whole numbers in range', () => {
  assert.equal(parseGateRule('minAgeDays', 0), 0)
  assert.equal(parseGateRule('minAgeDays', 30), 30)
  assert.equal(parseGateRule('minAgeDays', '7'), 7)
  assert.equal(parseGateRule('minAgeDays', ' 7.0 '), 7)
  assert.equal(parseGateRule('minAgeDays', [14]), 14)
  assert.equal(parseGateRule('minAgeDays', 3650), 3650)
  assert.equal(parseGateRule('minAgeDays', 3651), null)
  assert.equal(parseGateRule('minAgeDays', -1), null)
  assert.equal(parseGateRule('minAgeDays', 1.5), null)
  assert.equal(parseGateRule('minAgeDays', 'abc'), null)
  assert.equal(parseGateRule('minAgeDays', Number.NaN), null)
  assert.equal(parseGateRule('minKarma', 1_000_000), 1_000_000)
  assert.equal(parseGateRule('minKarma', 1_000_001), null)
  assert.equal(parseGateRule('minKarma', true), null)

  assert.equal(gateRuleError('minKarma', undefined), null)
  assert.equal(gateRuleError('minKarma', ''), null)
  assert.equal(gateRuleError('minKarma', 50), null)
  assert.match(gateRuleError('minKarma', -5) ?? '', /0 to 1,000,000/)
  assert.match(gateRuleError('minAgeDays', 'x') ?? '', /account age/)
})

test('configFromSettings ignores invalid values; describeGate / gateEnabled', () => {
  assert.deepEqual(configFromSettings({}), GATE_OFF)
  const origWarn = console.warn
  console.warn = () => {}
  try {
    assert.deepEqual(
      configFromSettings({
        [AccountGateSetting.minAgeDays]: '10',
        [AccountGateSetting.minKarma]: -3,
      }),
      {minAgeDays: 10, minKarma: 0},
    )
  } finally {
    console.warn = origWarn
  }
  assert.equal(gateEnabled(GATE_OFF), false)
  assert.equal(gateEnabled({minAgeDays: 0, minKarma: 1}), true)
  assert.match(describeGate(GATE_OFF), /^Off/)
  assert.equal(
    describeGate({minAgeDays: 1, minKarma: 1500}),
    'On: answers need accounts at least 1 day old with at least 1,500 karma.',
  )
  assert.equal(
    describeGate({minAgeDays: 7, minKarma: 0}),
    'On: answers need accounts at least 7 days old.',
  )
})

test('evaluateGate explains every unmet requirement', () => {
  const now = Date.UTC(2026, 0, 30)
  const cfg = {minAgeDays: 7, minKarma: 50}
  assert.deepEqual(
    evaluateGate({createdAt: now - 8 * DAY, karma: 50}, cfg, now),
    {ok: true},
  )
  assert.deepEqual(evaluateGate({createdAt: now, karma: 0}, GATE_OFF, now), {
    ok: true,
  })

  const young = evaluateGate({createdAt: now - 4 * DAY, karma: 500}, cfg, now)
  assert.equal(young.ok, false)
  if (young.ok) return
  assert.match(young.message, /at least 7 days old/)
  assert.match(young.message, /in 3 days/)
  assert.doesNotMatch(young.message, /karma/)
  assert.match(young.message, /still play today's board/)

  const almost = evaluateGate(
    {createdAt: now - 7 * DAY + 3_600_000, karma: 500},
    cfg,
    now,
  )
  assert.equal(almost.ok, false)
  if (!almost.ok) assert.match(almost.message, /within a day/)

  const poor = evaluateGate({createdAt: now - 30 * DAY, karma: 12}, cfg, now)
  assert.equal(poor.ok, false)
  if (!poor.ok) {
    assert.match(poor.message, /at least 50 karma/)
    assert.match(poor.message, /You have 12 karma/)
    assert.doesNotMatch(poor.message, /days old/)
  }

  const both = evaluateGate({createdAt: now - DAY, karma: -4}, cfg, now)
  assert.equal(both.ok, false)
  if (!both.ok) {
    assert.match(both.message, /7 days old and at least 50 karma/)
    assert.match(both.message, /You have 0 karma/)
  }

  // A creation date in the future (clock skew) counts as a brand-new account.
  const future = evaluateGate({createdAt: now + DAY, karma: 99}, cfg, now)
  assert.equal(future.ok, false)
})

test('parseProfile and the shared guards reject malformed data', () => {
  assert.equal(parseProfile(null), null)
  assert.equal(parseProfile('{bad'), null)
  assert.equal(parseProfile('null'), null)
  assert.equal(parseProfile(JSON.stringify({createdAt: 1})), null)
  assert.equal(parseProfile(JSON.stringify({createdAt: 'x', karma: 1})), null)
  assert.deepEqual(parseProfile(JSON.stringify({createdAt: 5, karma: 9})), {
    createdAt: 5,
    karma: 9,
  })

  assert.equal(isAccountGateExtras(null), false)
  assert.equal(isAccountGateExtras({isMod: true}), false)
  assert.equal(
    isAccountGateExtras({isMod: true, config: GATE_OFF, enabled: false}),
    true,
  )
  assert.equal(
    isAccountGateExtras({isMod: false, eligible: false, message: 'x'}),
    true,
  )
  assert.equal(isAccountGateExtras({isMod: false, eligible: 'no'}), false)
  assert.equal(isAccountGateStatusRsp({config: GATE_OFF}), false)
})

// ================================================================== answer gate

test('gate off (default): answers go through without any account lookup', async () => {
  const r = ok(await answer())
  assert.equal(r.answerCount, 1)
  assert.deepEqual(lookups, [])
  assert.equal(extrasOf(await state()), undefined)
  assert.deepEqual(lookups, [])
})

test('account age gate refuses young accounts with a friendly message', async () => {
  gate(7, 0)
  account('t2_alice', 2, 10_000)
  const r = await answer()
  err(r, 400, 'blocked')
  assert.match((r.body as ErrorRsp).error, /at least 7 days old/)
  assert.match((r.body as ErrorRsp).error, /in 5 days/)

  account('t2_bob', 30, 0)
  as('t2_bob')
  assert.equal(ok(await answer('tacos')).answerCount, 1)
})

test('karma gate counts link + comment karma', async () => {
  gate(0, 100)
  account('t2_alice', 400, 99)
  err(await answer(), 400, 'blocked')
  account('t2_bob', 1, 100)
  as('t2_bob')
  assert.equal(ok(await answer()).answerCount, 1)
})

test('account facts are cached for an hour, verdicts are not', async () => {
  gate(0, 100)
  account('t2_alice', 400, 10)
  err(await answer(), 400, 'blocked')
  const key = AGK.profile('t2_alice')
  assert.equal(mem.ttls.get(key), PROFILE_TTL_SECONDS)
  // State and further attempts reuse the cached lookup.
  await state()
  err(await answer(), 400, 'blocked')
  assert.deepEqual(lookups, ['t2_alice'])

  // Karma rose on Reddit, but the cache still says 10 ...
  account('t2_alice', 400, 500)
  err(await answer(), 400, 'blocked')
  // ... while a lowered threshold applies at once (only facts are cached).
  gate(0, 5)
  assert.equal(ok(await answer()).answerCount, 1)
  assert.deepEqual(lookups, ['t2_alice'])
})

test('the cache expires after an hour and Reddit is asked again', async () => {
  gate(0, 100)
  account('t2_alice', 400, 10)
  err(await answer(), 400, 'blocked')
  account('t2_alice', 400, 500)
  const start = Date.now()
  mem.now = () => start + (PROFILE_TTL_SECONDS + 1) * 1000
  assert.equal(ok(await answer()).answerCount, 1)
  assert.deepEqual(lookups, ['t2_alice', 't2_alice'])
})

test('a failed lookup refuses with a retryable error and caches nothing', async () => {
  gate(7, 0)
  account('t2_alice', 30, 0)
  lookupFails = true
  const origError = console.error
  console.error = () => {}
  try {
    const r = await answer()
    err(r, 500, 'server')
    assert.match((r.body as ErrorRsp).error, /try again/i)
    assert.equal(mem.get(AGK.profile('t2_alice')), undefined)
    // Unknown account (deleted / suspended) fails the same way.
    lookupFails = false
    users.delete('t2_alice')
    err(await answer(), 500, 'server')
  } finally {
    console.error = origError
  }
  account('t2_alice', 30, 0)
  assert.equal(ok(await answer()).answerCount, 1)
})

test('moderators are never gated, even when the lookup fails', async () => {
  gate(30, 1000)
  mods.add('name_t2_mod')
  account('t2_mod', 1, 0)
  as('t2_mod')
  assert.equal(ok(await answer()).answerCount, 1)
  // Mod refusals are not counted.
  assert.equal(mem.hLen(AGK.blocked(1)), 0)

  mods.add('name_t2_mod2')
  as('t2_mod2')
  lookupFails = true
  const origError = console.error
  console.error = () => {}
  try {
    assert.equal(ok(await answer('tacos')).answerCount, 2)
  } finally {
    console.error = origError
  }
})

test('settings outage keeps enforcing the last known gate', async () => {
  gate(7, 0)
  account('t2_alice', 1, 0)
  err(await answer(), 400, 'blocked')
  settingsFail = true
  const origError = console.error
  console.error = () => {}
  try {
    // Drop only the memo so the next answer re-reads (and fails to read) the settings.
    resetAccountGateCache(false)
    err(await answer(), 400, 'blocked')
  } finally {
    console.error = origError
  }
})

test('settings outage before any read fails open (the default is off)', async () => {
  settingsFail = true
  const origError = console.error
  console.error = () => {}
  try {
    assert.equal(ok(await answer()).answerCount, 1)
  } finally {
    console.error = origError
  }
})

// ================================================================== state extras

test('state: logged out and gate off carry nothing; gated players see their eligibility', async () => {
  as(undefined)
  assert.equal(extrasOf(await state()), undefined)
  as('t2_alice')
  assert.equal(extrasOf(await state()), undefined)

  gate(7, 50)
  account('t2_alice', 1, 0)
  const x = extrasOf(await state())
  assert.ok(x && isAccountGateExtras(x))
  assert.equal(x.isMod, false)
  if (x.isMod) return
  assert.equal(x.eligible, false)
  assert.match(x.message ?? '', /7 days old and at least 50 karma/)

  account('t2_bob', 100, 100)
  as('t2_bob')
  assert.deepEqual(extrasOf(await state()), {
    isMod: false,
    eligible: true,
    message: null,
  })
})

test('state: a failing lookup omits the extras instead of breaking the state', async () => {
  gate(7, 0)
  lookupFails = true
  const origError = console.error
  console.error = () => {}
  try {
    const s = await state()
    assert.equal(extrasOf(s), undefined)
  } finally {
    console.error = origError
  }
})

test('state: mods get the gate values (even when off)', async () => {
  mods.add('name_t2_mod')
  as('t2_mod')
  assert.deepEqual(extrasOf(await state()), {
    isMod: true,
    config: {minAgeDays: 0, minKarma: 0},
    enabled: false,
  })
  gate(3, 25)
  assert.deepEqual(extrasOf(await state()), {
    isMod: true,
    config: {minAgeDays: 3, minKarma: 25},
    enabled: true,
  })
  assert.deepEqual(lookups, [])
})

// ================================================================== status route

test('status: login required, moderators only', async () => {
  as(undefined)
  err(await status(), 401, 'login_required')
  as('t2_alice')
  err(await status(), 403, 'not_found')
})

test('status: shows the gate and counts distinct refused players today', async () => {
  gate(10, 0)
  account('t2_alice', 1, 0)
  account('t2_bob', 2, 0)
  err(await answer(), 400, 'blocked')
  err(await answer('again'), 400, 'blocked')
  as('t2_bob')
  err(await answer(), 400, 'blocked')
  const hash = AGK.blocked(1)
  assert.equal(mem.hLen(hash), 2)
  assert.equal(mem.ttls.get(hash), userDataTtlSeconds)

  mods.add('name_t2_mod')
  as('t2_mod')
  const r = ok(await status()) as AccountGateStatusRsp
  assert.ok(isAccountGateStatusRsp(r))
  assert.deepEqual(r.config, {minAgeDays: 10, minKarma: 0})
  assert.equal(r.enabled, true)
  assert.equal(r.blockedToday, 2)
  assert.equal(r.day, 1)
  assert.equal(r.cacheSeconds, PROFILE_TTL_SECONDS)
  assert.equal(r.modsExempt, true)
})

test('status: reads settings fresh and is rate limited', async () => {
  mods.add('name_t2_mod')
  as('t2_mod')
  const first = ok(await status()) as AccountGateStatusRsp
  assert.equal(first.enabled, false)
  settingValues.set(AccountGateSetting.minKarma, 42)
  const second = ok(await status()) as AccountGateStatusRsp
  assert.deepEqual(second.config, {minAgeDays: 0, minKarma: 42})
  for (let i = 2; i < STATUS_PER_MINUTE; i++) ok(await status())
  err(await status(), 429, 'rate_limited')
})

// ================================================================== settings validation

test('validation endpoints accept 0..max whole numbers', async () => {
  as(undefined)
  const v = (name: 'minAgeDays' | 'minKarma', value: unknown) =>
    post<{success: boolean; error?: string}>(
      AccountGateEndpoint.validate(name),
      {value},
    )
  assert.deepEqual((await v('minAgeDays', 7)).body, {success: true})
  assert.deepEqual((await v('minAgeDays', 0)).body, {success: true})
  assert.deepEqual((await v('minKarma', undefined)).body, {success: true})
  const bad = (await v('minAgeDays', 9999)).body
  assert.equal(bad.success, false)
  assert.match(bad.error ?? '', /0 to 3,650/)
  assert.equal((await v('minKarma', 2.5)).body.success, false)
})

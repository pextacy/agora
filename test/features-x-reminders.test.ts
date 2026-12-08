// Feature test: reminders. Pure message/recipient helpers, then the status/set routes and the
// state extras end to end through the real router, and the rollover sender (cap, batching,
// retries, failures, opt-out) with the in-memory Redis/Reddit mocks. reddit.sendPrivateMessage
// and the Redis commands the shared mock lacks are stubbed locally.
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
import {rollover} from '../src/schedule/rollover.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {getCurrentDay, getDayMeta} from '../src/server/days.ts'
import '../src/server/features/reminders.ts'
import {
  attempted,
  buildMessage,
  escapeMarkdown,
  isUsername,
  MAX_FAILS,
  parseSub,
  pickRecipients,
  RK,
  type StoredSub,
  sendReminders,
  TOGGLES_PER_MINUTE,
} from '../src/server/features/reminders.ts'
import {postUrl} from '../src/server/features/util.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  isRemindersView,
  REMINDERS_MAX_PER_ROLLOVER,
  RemindersEndpoint,
  type RemindersSetRsp,
  type RemindersView,
} from '../src/shared/features/reminders.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'reminders'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

type Msg = {to: string; subject: string; text: string}
/** Messages passed to the stubbed reddit.sendPrivateMessage. */
const sent: Msg[] = []
/** Recipients whose message the stub rejects. */
const failFor = new Set<string>()
/** Subreddit settings served by the stubbed settings.get. */
const settingValues = new Map<string, unknown>()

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

/** Runs `fn` inside a Devvit request context (rollover hooks read the subreddit name). */
const inCtx = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext(devvitCtx(), fn)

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
  stub(reddit, 'sendPrivateMessage', async (o: Msg) => {
    if (failFor.has(o.to)) {
      const e = Error(`cannot message ${o.to}`)
      e.stack = e.message
      throw e
    }
    sent.push(o)
  })
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => Object.fromEntries(settingValues))
  stub(settings, 'get', async (name: string) => settingValues.get(name))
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
  fake.reset()
  sent.length = 0
  failFor.clear()
  settingValues.clear()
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

const setReminder = (enabled: unknown) =>
  post<RemindersSetRsp | ErrorRsp>(RemindersEndpoint.Set, {enabled})
const status = () => get<RemindersView | ErrorRsp>(RemindersEndpoint.Status)
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const extrasOf = (s: StateRsp) => s.extras?.[ID] as RemindersView | undefined

async function optIn(userId: string): Promise<void> {
  as(userId)
  const r = ok(await setReminder(true))
  assert.equal(r.view.enabled, true)
}

/** Writes a subscription straight to Redis (for large or aged fixtures). */
function seedSub(userId: string, sub: Partial<StoredSub> = {}, score = 0) {
  const now = Date.now()
  const full: StoredSub = {
    u: `name_${userId}`,
    at: now,
    seen: now,
    fails: 0,
    ...sub,
  }
  mem.set(RK.sub(userId), JSON.stringify(full))
  mem.expire(RK.sub(userId), userDataTtlSeconds)
  mem.zAdd(RK.index, {member: userId, score: score || full.seen})
}

const forceRollover = () => inCtx(() => rollover(Date.now(), {force: true}))

// ================================================================== pure helpers

test('isUsername / parseSub', () => {
  assert.equal(isUsername('spez'), true)
  assert.equal(isUsername('a_b-c9'), true)
  assert.equal(isUsername('ab'), false)
  assert.equal(isUsername('x'.repeat(21)), false)
  assert.equal(isUsername('bad name'), false)
  assert.equal(isUsername('evil](http://x)'), false)

  assert.equal(parseSub(null), null)
  assert.equal(parseSub(''), null)
  assert.equal(parseSub('{nope'), null)
  assert.equal(parseSub('"str"'), null)
  assert.equal(parseSub(JSON.stringify({u: 'no spaces allowed'})), null)
  assert.deepEqual(parseSub(JSON.stringify({u: 'spez', at: 5})), {
    u: 'spez',
    at: 5,
    seen: 5,
    fails: 0,
  })
  assert.deepEqual(
    parseSub(JSON.stringify({u: 'spez', at: 5, seen: 9, fails: -2})),
    {u: 'spez', at: 5, seen: 9, fails: 0},
  )
})

test('escapeMarkdown neutralises links, formatting and newlines', () => {
  assert.equal(escapeMarkdown('Hello world'), 'Hello world')
  assert.equal(
    escapeMarkdown('[click](http://evil)'),
    '\\[click\\]\\(http://evil\\)',
  )
  assert.equal(escapeMarkdown('*bold*\n\n# head'), '\\*bold\\* \\# head')
  assert.equal(escapeMarkdown('a < b & c'), 'a &lt; b &amp; c')
  const long = escapeMarkdown('word '.repeat(80))
  assert.ok(Array.from(long).length <= 200)
  assert.ok(long.endsWith('…'))
})

test('postUrl / buildMessage', () => {
  assert.equal(
    postUrl('testsub', 't3_abc'),
    'https://www.reddit.com/r/testsub/comments/abc/',
  )
  const m = buildMessage({
    subreddit: 'testsub',
    postId: 't3_abc',
    prompt: 'Name a [thing](http://x) in a *bag*',
  })
  assert.equal(m.subject, 'New Agora question in r/testsub')
  assert.ok(m.subject.length <= 100)
  assert.ok(
    m.text.includes(
      "[Play today's Agora](https://www.reddit.com/r/testsub/comments/abc/)",
    ),
  )
  assert.ok(m.text.includes('\\[thing\\]\\(http://x\\)'))
  assert.ok(m.text.includes('Reminders'))
  const noPrompt = buildMessage({
    subreddit: 'testsub',
    postId: 't3_abc',
    prompt: null,
  })
  assert.ok(noPrompt.text.startsWith('A new Agora question is live'))
})

test('pickRecipients / attempted', () => {
  const sub = (u: string): StoredSub => ({u, at: 1, seen: 1, fails: 0})
  const subs = new Map<string, StoredSub | null>([
    ['a', sub('aaa')],
    ['b', null],
    ['c', sub('ccc')],
    ['d', sub('ddd')],
    ['e', sub('eee')],
  ])
  const order = ['a', 'b', 'c', 'd', 'e', 'unknown']
  assert.deepEqual(
    pickRecipients(order, subs, {}, 10).map(r => r.userId),
    ['a', 'c', 'd', 'e'],
  )
  assert.deepEqual(
    pickRecipients(order, subs, {c: 'ok'}, 2).map(r => r.userId),
    ['a', 'd'],
  )
  assert.deepEqual(pickRecipients(order, subs, {}, 0), [])
  assert.deepEqual(
    pickRecipients(['_', 'a'], new Map([['_', sub('xxx')]]), {}, 5),
    [],
  )
  assert.equal(attempted({}), 0)
  assert.equal(attempted({_: '1', a: 'ok', b: 'fail', c: 'pending'}), 3)
})

// ================================================================== routes

test('logged out: status and state show the toggle as logged out; set needs login', async () => {
  as(undefined)
  const v = ok(await status()) as RemindersView
  assert.deepEqual(v, {
    enabled: false,
    available: true,
    loggedIn: false,
    hourUtc: v.hourUtc,
  })
  assert.ok(isRemindersView(v))
  const x = extrasOf(await state())
  assert.equal(x?.loggedIn, false)
  assert.equal(x?.enabled, false)
  err(await setReminder(true), 401, 'login_required')
})

test('opt in, see it in state and status, opt out immediately', async () => {
  assert.equal(extrasOf(await state())?.enabled, false)
  const on = ok(await setReminder(true)) as RemindersSetRsp
  assert.equal(on.view.enabled, true)
  assert.equal(on.changed, true)
  // A second opt-in is a no-op change and keeps the original opt-in time.
  const firstAt = parseSub(mem.get(RK.sub('t2_alice')))?.at
  const again = ok(await setReminder(true)) as RemindersSetRsp
  assert.equal(again.changed, false)
  assert.equal(parseSub(mem.get(RK.sub('t2_alice')))?.at, firstAt)

  const stored = parseSub(mem.get(RK.sub('t2_alice')))
  assert.equal(stored?.u, 'name_t2_alice')
  assert.ok(mem.expiresAt.get(RK.sub('t2_alice')))
  const ttlMs = (mem.expiresAt.get(RK.sub('t2_alice')) ?? 0) - Date.now()
  assert.ok(ttlMs > (userDataTtlSeconds - 60) * 1000)
  assert.ok(ttlMs <= userDataTtlSeconds * 1000)
  assert.notEqual(mem.zScore(RK.index, 't2_alice'), undefined)

  assert.equal(extrasOf(await state())?.enabled, true)
  assert.equal((ok(await status()) as RemindersView).enabled, true)

  const off = ok(await setReminder(false)) as RemindersSetRsp
  assert.equal(off.view.enabled, false)
  assert.equal(off.changed, true)
  assert.equal(mem.get(RK.sub('t2_alice')), undefined)
  assert.equal(mem.zScore(RK.index, 't2_alice'), undefined)
  assert.equal(extrasOf(await state())?.enabled, false)
  const offAgain = ok(await setReminder(false)) as RemindersSetRsp
  assert.equal(offAgain.changed, false)
})

test('set validates the body', async () => {
  err(await setReminder('yes'), 400, 'empty')
  err(await setReminder(1), 400, 'empty')
  err(await post(RemindersEndpoint.Set, {}), 400, 'empty')
  err(await setReminder(null), 400, 'empty')
  assert.equal(mem.get(RK.sub('t2_alice')), undefined)
})

test('a GET on the set route is not found', async () => {
  const g = await get<ErrorRsp>(RemindersEndpoint.Set)
  assert.equal(g.status, 404)
})

test('toggles are rate limited per user', async () => {
  for (let i = 0; i < TOGGLES_PER_MINUTE; i++) {
    ok(await setReminder(i % 2 === 0))
  }
  err(await setReminder(true), 429, 'rate_limited')
  as('t2_bob')
  ok(await setReminder(true))
})

test('mods can turn reminders off: opt-in refused, opt-out still works', async () => {
  await optIn('t2_alice')
  settingValues.set('remindersEnabled', false)
  as('t2_bob')
  err(await setReminder(true), 409, 'closed')
  const v = ok(await status()) as RemindersView
  assert.equal(v.available, false)
  as('t2_alice')
  assert.equal(extrasOf(await state())?.available, false)
  const off = ok(await setReminder(false)) as RemindersSetRsp
  assert.equal(off.view.enabled, false)
  assert.equal(mem.get(RK.sub('t2_alice')), undefined)
})

test('state refreshes an old subscription and follows a username change', async () => {
  const old = Date.now() - 2 * 24 * 60 * 60 * 1000
  seedSub('t2_alice', {u: 'oldname', at: old, seen: old}, old)
  await state()
  const s = parseSub(mem.get(RK.sub('t2_alice')))
  assert.equal(s?.u, 'name_t2_alice')
  assert.equal(s?.at, old)
  assert.ok((s?.seen ?? 0) > old)
  assert.ok((mem.zScore(RK.index, 't2_alice') ?? 0) > old)
})

// ================================================================== rollover sending

test('rollover messages opted-in players with a link to the new post', async () => {
  await optIn('t2_alice')
  await optIn('t2_bob')
  await optIn('t2_carol')
  // Carol changes her mind before the question drops.
  as('t2_carol')
  ok(await setReminder(false))
  const out = await forceRollover()
  assert.equal(out.rolled, true)
  const day = await getCurrentDay()
  const meta = await getDayMeta(day)
  assert.ok(meta?.postId)
  assert.deepEqual(sent.map(m => m.to).sort(), ['name_t2_alice', 'name_t2_bob'])
  for (const m of sent) {
    assert.equal(m.subject, 'New Agora question in r/testsub')
    assert.ok(m.text.includes(postUrl('testsub', meta.postId)))
  }
  const ledger = mem.hGetAll(RK.ledger(day))
  assert.equal(ledger.t2_alice, 'ok')
  assert.equal(ledger.t2_bob, 'ok')
  assert.equal(ledger.t2_carol, undefined)
  assert.ok(mem.ttls.get(RK.ledger(day)))

  // A retry of the hook for the same day sends nothing new.
  const again = await inCtx(() =>
    sendReminders({toDay: day, newPostId: meta.postId}),
  )
  assert.equal(again.sent, 0)
  assert.equal(sent.length, 2)
})

test('at most REMINDERS_MAX_PER_ROLLOVER messages, most recently active first', async () => {
  const day = await getCurrentDay()
  const base = Date.now() - 60_000
  const total = REMINDERS_MAX_PER_ROLLOVER + 5
  for (let i = 0; i < total; i++) {
    seedSub(`t2_u${i}`, {}, base + i)
  }
  const out = await inCtx(() =>
    sendReminders({toDay: day, newPostId: 't3_post1'}),
  )
  assert.equal(out.sent, REMINDERS_MAX_PER_ROLLOVER)
  assert.equal(sent.length, REMINDERS_MAX_PER_ROLLOVER)
  const to = new Set(sent.map(m => m.to))
  // The 5 least recently active are left out.
  for (let i = 0; i < 5; i++) assert.equal(to.has(`name_t2_u${i}`), false)
  assert.equal(to.has(`name_t2_u${total - 1}`), true)
  assert.equal(
    attempted(mem.hGetAll(RK.ledger(day))),
    REMINDERS_MAX_PER_ROLLOVER,
  )

  const again = await inCtx(() =>
    sendReminders({toDay: day, newPostId: 't3_post1'}),
  )
  assert.equal(again.reason, 'cap reached')
  assert.equal(sent.length, REMINDERS_MAX_PER_ROLLOVER)
})

test('failed messages are logged, counted and drop the subscription after MAX_FAILS', async () => {
  const day = await getCurrentDay()
  seedSub('t2_alice')
  seedSub('t2_ghost')
  failFor.add('name_t2_ghost')
  const out = await inCtx(() =>
    sendReminders({toDay: day, newPostId: 't3_post1'}),
  )
  assert.equal(out.sent, 1)
  assert.equal(out.failed, 1)
  assert.equal(mem.hGetAll(RK.ledger(day)).t2_ghost, 'fail')
  assert.equal(parseSub(mem.get(RK.sub('t2_ghost')))?.fails, 1)

  // Two more failing days remove it; a later success would have reset the counter.
  mem.set(
    RK.sub('t2_ghost'),
    JSON.stringify({
      u: 'name_t2_ghost',
      at: 1,
      seen: Date.now(),
      fails: MAX_FAILS - 1,
    }),
  )
  mem.del(RK.ledger(day))
  await inCtx(() => sendReminders({toDay: day, newPostId: 't3_post1'}))
  assert.equal(mem.get(RK.sub('t2_ghost')), undefined)
  assert.equal(mem.zScore(RK.index, 't2_ghost'), undefined)

  // Success resets a non-zero failure count.
  mem.set(
    RK.sub('t2_alice'),
    JSON.stringify({u: 'name_t2_alice', at: 1, seen: Date.now(), fails: 2}),
  )
  mem.del(RK.ledger(day))
  await inCtx(() => sendReminders({toDay: day, newPostId: 't3_post1'}))
  assert.equal(parseSub(mem.get(RK.sub('t2_alice')))?.fails, 0)
})

test('missing sender, missing post, stale day and disabled setting', async () => {
  const day = await getCurrentDay()
  seedSub('t2_alice')
  const noSender = await inCtx(() =>
    sendReminders({toDay: day, newPostId: 't3_post1'}, {send: null}),
  )
  assert.equal(noSender.reason, 'no sender')
  assert.equal(sent.length, 0)

  await assert.rejects(
    inCtx(() => sendReminders({toDay: day, newPostId: null})),
    /no post/,
  )
  const stale = await inCtx(() =>
    sendReminders({toDay: day + 5, newPostId: 't3_post1'}),
  )
  assert.equal(stale.reason, 'stale')

  settingValues.set('remindersEnabled', false)
  const disabled = await inCtx(() =>
    sendReminders({toDay: day, newPostId: 't3_post1'}),
  )
  assert.equal(disabled.reason, 'disabled')
  assert.equal(sent.length, 0)
})

test('nobody subscribed: nothing to do, even without a post', async () => {
  const day = await getCurrentDay()
  const out = await inCtx(() => sendReminders({toDay: day, newPostId: null}))
  assert.equal(out.reason, 'no subscribers')
})

test('an exhausted time budget throws for a retry that sends the rest', async () => {
  const day = await getCurrentDay()
  seedSub('t2_alice')
  seedSub('t2_bob')
  await assert.rejects(
    inCtx(() =>
      sendReminders({toDay: day, newPostId: 't3_post1'}, {budgetMs: -1}),
    ),
    /time budget/,
  )
  assert.equal(sent.length, 0)
  const out = await inCtx(() =>
    sendReminders({toDay: day, newPostId: 't3_post1'}),
  )
  assert.equal(out.sent, 2)
})

test('lapsed and expired subscriptions are pruned, never messaged', async () => {
  const day = await getCurrentDay()
  const ancient = Date.now() - (userDataTtlSeconds + 3600) * 1000
  seedSub('t2_old', {seen: ancient}, ancient)
  // Index entry whose record already expired.
  mem.zAdd(RK.index, {member: 't2_gone', score: Date.now()})
  seedSub('t2_alice')
  const out = await inCtx(() =>
    sendReminders({toDay: day, newPostId: 't3_post1'}),
  )
  assert.equal(out.sent, 1)
  assert.deepEqual(
    sent.map(m => m.to),
    ['name_t2_alice'],
  )
  assert.equal(mem.zScore(RK.index, 't2_old'), undefined)
  assert.equal(mem.zScore(RK.index, 't2_gone'), undefined)
})

test('opting out between selection and sending is respected', async () => {
  const day = await getCurrentDay()
  seedSub('t2_alice')
  seedSub('t2_bob')
  const staleBob = mem.get(RK.sub('t2_bob'))
  // Bob opts out after the sender read the candidates (simulated by a stale mGet).
  as('t2_bob')
  ok(await setReminder(false))
  const realMGet = redis.mGet
  redis.mGet = (async (keys: string[]) =>
    keys.map(k =>
      k === RK.sub('t2_bob') ? (staleBob ?? null) : (mem.get(k) ?? null),
    )) as typeof redis.mGet
  // zRem from the opt-out removed the index entry; put it back as a stale read would see it.
  mem.zAdd(RK.index, {member: 't2_bob', score: Date.now()})
  try {
    const out = await inCtx(() =>
      sendReminders({toDay: day, newPostId: 't3_post1'}),
    )
    assert.equal(out.sent, 1)
    assert.equal(out.skipped, 1)
  } finally {
    redis.mGet = realMGet
  }
  assert.deepEqual(
    sent.map(m => m.to),
    ['name_t2_alice'],
  )
  assert.equal(mem.hGetAll(RK.ledger(day)).t2_bob, undefined)
})

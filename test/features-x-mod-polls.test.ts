// Feature tests: mod-polls. Pure helpers are unit-tested; the routes, state extras and the
// rollover hook are exercised end to end through the real router (src/server/server.ts) with the
// in-memory Redis/Reddit mocks. The feature module is imported for its side-effect registration
// (the registry index does not list it yet). Calls the shared mock lacks are patched locally and
// restored after.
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
import '../src/server/features/mod-polls.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getDayMeta} from '../src/server/days.ts'
import {
  countsOf,
  isActive,
  MOD_ACTIONS_PER_MINUTE,
  newPollId,
  PK,
  parseCreateBody,
  parsePoll,
  parseVote,
  parseVoteBody,
  resultsOf,
  type StoredPoll,
  VOTES_PER_MINUTE,
} from '../src/server/features/mod-polls.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  isModPollsExtras,
  type ModPollCreateRsp,
  ModPollsEndpoint,
  type ModPollsExtras,
  type ModPollVoteRsp,
  POLL_OPTION_MAX,
  POLL_QUESTION_MAX,
  pollPercents,
} from '../src/shared/features/mod-polls.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'mod-polls'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string
/** Moderators (lowercase usernames) for the stubbed reddit.getModerators. */
const mods = new Set<string>()

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}
const MOD = 't2_mod'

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
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
  )
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const gone = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', (opts: {username?: string}) => ({
    all: async () =>
      opts.username && mods.has(opts.username.toLowerCase())
        ? [{username: opts.username}]
        : [],
  }))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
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
  mods.clear()
  mods.add(`name_${MOD}`)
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
const xOf = (s: StateRsp) => s.extras?.[ID] as ModPollsExtras | undefined
const current = () => get<ModPollsExtras | ErrorRsp>(ModPollsEndpoint.Current)
const create = (body: unknown) =>
  post<ModPollCreateRsp | ErrorRsp>(ModPollsEndpoint.Create, body)
const vote = (body: unknown) =>
  post<ModPollVoteRsp | ErrorRsp>(ModPollsEndpoint.Vote, body)
const close = (body: unknown) =>
  post<{closed: true} | ErrorRsp>(ModPollsEndpoint.Close, body)

const SAMPLE = {
  question: 'Which theme should next week have?',
  options: ['Food', 'Travel', 'School'],
}

/** Creates SAMPLE as the moderator, then switches back to `back`. */
async function openPoll(
  body: unknown = SAMPLE,
  back = 't2_alice',
): Promise<ModPollCreateRsp> {
  as(MOD)
  const out = ok(await create(body))
  as(back)
  return out
}

function poll(over: Partial<StoredPoll> = {}): StoredPoll {
  return {
    id: '1-abc-0000',
    day: 1,
    question: 'Q?',
    options: ['A', 'B'],
    createdBy: 'm',
    createdAt: 1,
    closesAt: 2,
    closedAt: null,
    ...over,
  }
}

// ------------------------------------------------------------------ pure helpers

test('pollPercents sums to 100 with largest remainders', () => {
  assert.deepEqual(pollPercents([0, 0, 0]), [0, 0, 0])
  assert.deepEqual(pollPercents([1, 1, 1]), [34, 33, 33])
  assert.deepEqual(pollPercents([1, 2]), [33, 67])
  assert.deepEqual(pollPercents([5, 0]), [100, 0])
  assert.deepEqual(pollPercents([-2, Number.NaN, 3]), [0, 0, 100])
  for (const c of [
    [1, 1, 1, 1],
    [7, 3, 2],
    [1, 6, 1, 99],
  ]) {
    assert.equal(
      pollPercents(c).reduce((a, b) => a + b, 0),
      100,
    )
  }
})

test('isModPollsExtras checks shape', () => {
  assert.ok(isModPollsExtras({poll: null, isMod: false}))
  assert.ok(
    isModPollsExtras({
      isMod: true,
      poll: {
        id: 'x',
        question: 'q',
        options: ['a', 'b'],
        closesAt: 1,
        myVote: null,
        results: null,
      },
    }),
  )
  for (const bad of [
    null,
    1,
    {},
    {poll: null},
    {isMod: true, poll: {id: 1}},
    {isMod: true, poll: {id: 'x', question: 'q', options: [1], closesAt: 1}},
  ]) {
    assert.ok(!isModPollsExtras(bad), JSON.stringify(bad))
  }
})

test('parsePoll survives garbage and fills defaults', () => {
  assert.equal(parsePoll(null), null)
  assert.equal(parsePoll('not json'), null)
  assert.equal(parsePoll('{}'), null)
  assert.equal(parsePoll(JSON.stringify(poll({options: ['only']}))), null)
  assert.equal(parsePoll(JSON.stringify(poll({id: 'BAD ID'}))), null)
  const p = parsePoll(JSON.stringify({...poll(), createdBy: 3, closedAt: 'x'}))
  assert.ok(p)
  assert.equal(p.createdBy, '')
  assert.equal(p.closedAt, null)
})

test('isActive requires the same day and no early close', () => {
  assert.ok(isActive(poll(), 1))
  assert.ok(!isActive(poll(), 2))
  assert.ok(!isActive(poll({closedAt: 5}), 1))
  assert.ok(!isActive(null, 1))
})

test('countsOf / resultsOf / parseVote', () => {
  assert.deepEqual(
    countsOf({o0: '2', o1: 'x', o2: '-3', o9: '5'}, 3),
    [2, 0, 0],
  )
  assert.deepEqual(countsOf(null, 2), [0, 0])
  assert.deepEqual(resultsOf([1, 3]), {
    counts: [1, 3],
    percents: [25, 75],
    total: 4,
  })
  assert.equal(parseVote('1', 2), 1)
  for (const v of [null, undefined, '', '2', '-1', '1.0', 'a', '10']) {
    assert.equal(parseVote(v, 2), null, String(v))
  }
})

test('parseCreateBody validates and moderates', () => {
  const out = parseCreateBody({
    question: '  which   snack wins? ',
    options: ['chips', 'Fruit', '', ''],
  })
  assert.equal(out.question, 'Which snack wins?')
  assert.deepEqual(out.options, ['Chips', 'Fruit'])
  const bad: Record<string, unknown>[] = [
    {},
    {question: 'Hm?', options: ['a', 'b']},
    {question: 'x'.repeat(POLL_QUESTION_MAX + 1), options: ['a', 'b']},
    {question: 'Valid question?', options: 'a,b'},
    {question: 'Valid question?', options: ['a']},
    {question: 'Valid question?', options: ['a', 'b', 'c', 'd', 'e']},
    {question: 'Valid question?', options: ['a', '', 'b']},
    {question: 'Valid question?', options: ['a', 3]},
    {question: 'Valid question?', options: ['Same', 'same']},
    {
      question: 'Valid question?',
      options: ['a', 'x'.repeat(POLL_OPTION_MAX + 1)],
    },
    {question: 'Is this shit good?', options: ['a', 'b']},
    {question: 'Valid question?', options: ['ok', 'mail me a@b.com']},
    {question: 42, options: ['a', 'b']},
    {question: 'y'.repeat(5000), options: ['a', 'b']},
  ]
  for (const b of bad) {
    assert.throws(() => parseCreateBody(b), FeatureError, JSON.stringify(b))
  }
  try {
    parseCreateBody({question: 'Is this shit good?', options: ['a', 'b']})
  } catch (e) {
    assert.ok(e instanceof FeatureError)
    assert.equal(e.code, 'blocked')
    assert.match(e.message, /^The question/)
  }
})

test('parseVoteBody accepts only an in-range integer', () => {
  assert.equal(parseVoteBody({option: 1}, poll()), 1)
  for (const option of [-1, 2, 0.5, '0', null, undefined, true]) {
    assert.throws(() => parseVoteBody({option}, poll()), FeatureError)
  }
})

test('newPollId is a valid, day-prefixed id', () => {
  const id = newPollId(7, 1_700_000_000_000)
  assert.match(id, /^7-[a-z0-9]+-[a-z0-9]{4}$/)
  assert.ok(parsePoll(JSON.stringify(poll({id}))))
})

// ------------------------------------------------------------------ routes

test('state extras: no poll, isMod hint per user', async () => {
  let x = xOf(await state())
  assert.deepEqual(x, {poll: null, isMod: false})
  as(MOD)
  x = xOf(await state())
  assert.deepEqual(x, {poll: null, isMod: true})
  as(undefined)
  x = xOf(await state())
  assert.deepEqual(x, {poll: null, isMod: false})
})

test('create: login, moderator and validation checks', async () => {
  as(undefined)
  err(await create(SAMPLE), 401, 'login_required')
  as('t2_alice')
  err(await create(SAMPLE), 403, 'blocked')
  as(MOD)
  err(await create({question: 'Hi?', options: ['a', 'b']}), 400, 'empty')
  err(
    await create({question: 'Who is the biggest retard?', options: ['a', 'b']}),
    400,
    'blocked',
  )
  err(
    await create({question: 'Valid question?', options: ['ok', 'fuck']}),
    400,
    'blocked',
  )
  assert.equal(mem.get(PK.poll), undefined)
})

test('create stores the poll with TTL and closes at the day rollover', async () => {
  const before = Date.now()
  const out = await openPoll()
  assert.equal(out.poll.question, SAMPLE.question)
  assert.deepEqual(out.poll.options, SAMPLE.options)
  assert.deepEqual(out.poll.results?.counts, [0, 0, 0])
  const meta = await getDayMeta(1)
  assert.ok(meta)
  if (meta.closesAt > before) assert.equal(out.poll.closesAt, meta.closesAt)
  assert.ok(out.poll.closesAt > before)
  const stored = parsePoll(mem.get(PK.poll))
  assert.ok(stored)
  assert.equal(stored.createdBy, `name_${MOD}`)
  assert.equal(stored.day, 1)
  assert.ok((mem.ttls.get(PK.poll) ?? 0) > 0)

  // A second poll is refused while the first runs.
  as(MOD)
  err(await create(SAMPLE), 409, 'already_answered')
})

test('players see the poll without results until they vote', async () => {
  const {poll: p} = await openPoll()
  let x = xOf(await state())
  assert.ok(x?.poll)
  assert.equal(x.poll.id, p.id)
  assert.equal(x.poll.myVote, null)
  assert.equal(x.poll.results, null)

  // Logged-out players see it too but cannot vote.
  as(undefined)
  x = xOf(await state())
  assert.equal(x?.poll?.results, null)
  err(await vote({pollId: p.id, option: 0}), 401, 'login_required')

  as('t2_alice')
  const v = ok(await vote({pollId: p.id, option: 1}))
  assert.equal(v.poll.myVote, 1)
  assert.deepEqual(v.poll.results, {
    counts: [0, 1, 0],
    percents: [0, 100, 0],
    total: 1,
  })
  assert.ok((mem.ttls.get(PK.votes(p.id)) ?? 0) > 0)
  assert.ok((mem.ttls.get(PK.tally(p.id)) ?? 0) > 0)

  // Vote once only.
  err(await vote({pollId: p.id, option: 0}), 409, 'already_answered')

  as('t2_bob')
  ok(await vote({pollId: p.id, option: 0}))
  as('t2_carol')
  ok(await vote({pollId: p.id, option: 1}))

  as('t2_alice')
  x = xOf(await state())
  assert.equal(x?.poll?.myVote, 1)
  assert.deepEqual(x?.poll?.results?.counts, [1, 2, 0])
  assert.deepEqual(x?.poll?.results?.percents, [33, 67, 0])

  // Mods always see the results.
  as(MOD)
  x = xOf(await state())
  assert.equal(x?.poll?.myVote, null)
  assert.equal(x?.poll?.results?.total, 3)

  const c = ok(await current())
  assert.ok(isModPollsExtras(c))
  assert.equal(c.isMod, true)
  assert.equal(c.poll?.results?.total, 3)
})

test('vote validates the poll id and option', async () => {
  const {poll: p} = await openPoll()
  err(await vote({option: 0}), 400, 'empty')
  err(await vote({pollId: 'Bad Id!', option: 0}), 400, 'empty')
  err(await vote({pollId: 'x-1-0000', option: 0}), 409, 'closed')
  err(await vote({pollId: p.id, option: 3}), 400, 'empty')
  err(await vote({pollId: p.id, option: '1'}), 400, 'empty')
  err(await vote({pollId: p.id, option: 1.5}), 400, 'empty')
  assert.equal(mem.hLen(PK.votes(p.id)), 0)
})

test('vote is refused when there is no poll', async () => {
  err(await vote({pollId: '1-abc-0000', option: 0}), 409, 'closed')
})

const minute = () => Math.floor(Date.now() / 60_000)

test('vote rate limit', async () => {
  const {poll: p} = await openPoll()
  const m = minute()
  for (let i = 0; i < VOTES_PER_MINUTE; i++) {
    const r = await vote({pollId: p.id, option: 0})
    assert.ok(r.status === 200 || r.status === 409, JSON.stringify(r.body))
  }
  const r = await vote({pollId: p.id, option: 0})
  // The bucket is per minute: a minute boundary mid-test resets it.
  if (minute() === m) err(r, 429, 'rate_limited')
})

test('mod action rate limit counts rejected attempts too', async () => {
  as(MOD)
  const m = minute()
  for (let i = 0; i < MOD_ACTIONS_PER_MINUTE; i++) {
    err(await create({question: 'Hi?', options: ['a', 'b']}), 400, 'empty')
  }
  const r = await create(SAMPLE)
  if (minute() === m) err(r, 429, 'rate_limited')
})

test('close: moderator only, then the poll disappears and a new one may start', async () => {
  const {poll: p} = await openPoll()
  ok(await vote({pollId: p.id, option: 0}))
  err(await close({pollId: p.id}), 403, 'blocked')
  as(undefined)
  err(await close({pollId: p.id}), 401, 'login_required')
  as(MOD)
  err(await close({}), 400, 'empty')
  err(await close({pollId: '1-zzz-0000'}), 409, 'closed')
  ok(await close({pollId: p.id}))
  err(await close({pollId: p.id}), 409, 'closed')
  assert.equal(xOf(await state())?.poll, null)
  as('t2_bob')
  err(await vote({pollId: p.id, option: 0}), 409, 'closed')

  const again = await openPoll()
  assert.notEqual(again.poll.id, p.id)
  // Fresh poll, fresh votes.
  assert.equal(xOf(await state())?.poll?.myVote, null)
})

test('rollover closes the poll and keeps it only for a while', async () => {
  const {poll: p} = await openPoll()
  ok(await vote({pollId: p.id, option: 2}))
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  const stored = parsePoll(mem.get(PK.poll))
  assert.ok(stored)
  assert.ok(stored.closedAt !== null)
  assert.ok((mem.ttls.get(PK.poll) ?? 0) > 0)
  // The day moved on: no active poll, votes refused, a new poll can start.
  assert.equal(xOf(await state())?.poll, null)
  err(await vote({pollId: p.id, option: 0}), 409, 'closed')
  const next = await openPoll()
  assert.match(next.poll.id, /^2-/)
})

test('a stale poll from an earlier day is not shown even before the hook runs', async () => {
  mem.set(PK.poll, JSON.stringify(poll({id: '0-old-0000', day: 0})))
  assert.equal(xOf(await state())?.poll, null)
  const c = ok(await current())
  assert.ok(isModPollsExtras(c))
  assert.equal(c.poll, null)
})

test('corrupt poll data never breaks the state route', async () => {
  mem.set(PK.poll, '{nope')
  const s = await state()
  assert.deepEqual(xOf(s), {poll: null, isMod: false})
  // And a mod can replace it.
  await openPoll()
  assert.ok(xOf(await state())?.poll)
})

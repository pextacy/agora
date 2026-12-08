// Feature tests: mod-announcements. Pure helpers are unit-tested; the routes and the state
// extras are exercised end to end through the real router (src/server/server.ts) with the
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
import '../src/server/features/mod-announcements.ts'
import {
  AK,
  isLive,
  MOD_ACTIONS_PER_MINUTE,
  newAnnouncementId,
  parseAnnouncement,
  parsePostBody,
  type StoredAnnouncement,
  TOMBSTONE_SECONDS,
  toView,
} from '../src/server/features/mod-announcements.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  ANNOUNCEMENT_ID_RE,
  ANNOUNCEMENT_TEXT_MAX,
  addDismissed,
  DISMISSED_KEEP,
  isModAnnouncementsExtras,
  isRedditHost,
  type ModAnnouncementPostRsp,
  ModAnnouncementsEndpoint,
  type ModAnnouncementsExtras,
  normaliseRedditLink,
} from '../src/shared/features/mod-announcements.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'mod-announcements'
const DAY_MS = 24 * 60 * 60 * 1000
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
  mem.now = () => Date.now()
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
const xOf = (s: StateRsp) =>
  s.extras?.[ID] as ModAnnouncementsExtras | undefined
const current = () =>
  get<ModAnnouncementsExtras | ErrorRsp>(ModAnnouncementsEndpoint.Current)
const postA = (body: unknown) =>
  post<ModAnnouncementPostRsp | ErrorRsp>(ModAnnouncementsEndpoint.Post, body)
const clearA = (body: unknown) =>
  post<{cleared: true} | ErrorRsp>(ModAnnouncementsEndpoint.Clear, body)

const SAMPLE = {
  text: 'Theme week starts Monday: food!',
  link: 'https://www.reddit.com/r/testsub/comments/abc/theme_week/',
  days: 2,
}

async function announceAsMod(
  body: unknown = SAMPLE,
  back = 't2_alice',
): Promise<ModAnnouncementPostRsp> {
  as(MOD)
  const out = ok(await postA(body))
  as(back)
  return out
}

function stored(over: Partial<StoredAnnouncement> = {}): StoredAnnouncement {
  return {
    id: 'abcd-0000',
    text: 'Hello',
    link: null,
    createdBy: 'm',
    createdAt: 1,
    expiresAt: 10_000,
    clearedAt: null,
    ...over,
  }
}

// ------------------------------------------------------------------ pure helpers

test('isRedditHost accepts reddit.com and subdomains only', () => {
  for (const h of [
    'reddit.com',
    'www.reddit.com',
    'old.reddit.com',
    'REDDIT.COM',
    'reddit.com.',
  ]) {
    assert.ok(isRedditHost(h), h)
  }
  for (const h of [
    'evilreddit.com',
    'reddit.com.evil.io',
    'redd.it',
    'reddit.co',
    '',
  ]) {
    assert.ok(!isRedditHost(h), h)
  }
})

test('normaliseRedditLink canonicalises reddit links and rejects others', () => {
  assert.equal(normaliseRedditLink(undefined), null)
  assert.equal(normaliseRedditLink(null), null)
  assert.equal(normaliseRedditLink('   '), null)
  assert.equal(
    normaliseRedditLink('www.reddit.com/r/testsub'),
    'https://www.reddit.com/r/testsub',
  )
  assert.equal(
    normaliseRedditLink('http://reddit.com/r/x?a=1#c'),
    'https://reddit.com/r/x?a=1#c',
  )
  assert.equal(
    normaliseRedditLink(' https://old.reddit.com/ '),
    'https://old.reddit.com/',
  )
  for (const bad of [
    3,
    {},
    'javascript:alert(1)',
    'https://example.com/r/x',
    'https://reddit.com.evil.io/',
    'https://user:pw@reddit.com/',
    'https://reddit.com:8443/',
    'ftp://reddit.com/x',
    'data:text/html,hi',
    'https://reddit.com/a b',
    `https://reddit.com/${'x'.repeat(400)}`,
    'https://',
  ]) {
    assert.equal(normaliseRedditLink(bad), 'invalid', String(bad))
  }
})

test('isModAnnouncementsExtras checks shape', () => {
  assert.ok(isModAnnouncementsExtras({announcement: null, isMod: false}))
  const view = {
    id: 'abcd-0000',
    text: 'hi',
    link: 'https://www.reddit.com/',
    createdAt: 1,
    expiresAt: 2,
  }
  assert.ok(isModAnnouncementsExtras({announcement: view, isMod: true}))
  for (const bad of [
    null,
    1,
    {},
    {announcement: null},
    {isMod: true, announcement: {id: 1}},
    {isMod: true, announcement: {...view, link: 'https://evil.com/'}},
    {isMod: true, announcement: {...view, expiresAt: '2'}},
  ]) {
    assert.ok(!isModAnnouncementsExtras(bad), JSON.stringify(bad))
  }
})

test('addDismissed dedupes, keeps order and caps the list', () => {
  assert.deepEqual(addDismissed(undefined, 'a'), ['a'])
  assert.deepEqual(addDismissed(['a', 3, 'b'], 'a'), ['b', 'a'])
  const many = Array.from({length: DISMISSED_KEEP + 5}, (_, i) => `id${i}`)
  const out = addDismissed(many, 'new')
  assert.equal(out.length, DISMISSED_KEEP)
  assert.equal(out[out.length - 1], 'new')
})

test('parseAnnouncement survives garbage and fills defaults', () => {
  assert.equal(parseAnnouncement(null), null)
  assert.equal(parseAnnouncement('nope'), null)
  assert.equal(parseAnnouncement('{}'), null)
  assert.equal(parseAnnouncement(JSON.stringify(stored({id: 'BAD'}))), null)
  const a = parseAnnouncement(
    JSON.stringify({
      ...stored(),
      link: 'https://evil.com/',
      createdBy: 4,
      clearedAt: 'x',
    }),
  )
  assert.ok(a)
  assert.equal(a.link, null)
  assert.equal(a.createdBy, '')
  assert.equal(a.clearedAt, null)
})

test('isLive / toView / newAnnouncementId', () => {
  assert.ok(isLive(stored(), 5))
  assert.ok(!isLive(stored(), 10_000))
  assert.ok(!isLive(stored({clearedAt: 3}), 5))
  assert.ok(!isLive(null, 5))
  const v = toView(stored({createdBy: 'secret_mod'}))
  assert.ok(!('createdBy' in v))
  for (const now of [0, 1, Date.now(), 4e12]) {
    assert.match(newAnnouncementId(now), ANNOUNCEMENT_ID_RE)
  }
})

test('parsePostBody validates, cleans and moderates', () => {
  const out = parsePostBody({text: '  theme   week!  ', days: 1, link: ''})
  assert.deepEqual(out, {text: 'Theme week!', link: null, days: 1})
  const withLink = parsePostBody({...SAMPLE})
  assert.equal(withLink.link, SAMPLE.link)
  const cases: [Record<string, unknown>, string][] = [
    [{days: 1}, 'empty'],
    [{text: '   ', days: 1}, 'empty'],
    [{text: 'Hi', days: 1}, 'empty'],
    [{text: 'x'.repeat(ANNOUNCEMENT_TEXT_MAX + 1), days: 1}, 'too_long'],
    [{text: 'x'.repeat(5000), days: 1}, 'too_long'],
    [{text: 'Visit https://evil.com now', days: 1}, 'blocked'],
    [{text: 'You are all retards', days: 1}, 'blocked'],
    [{text: 'Hello there all', days: 1, link: 'https://evil.com'}, 'blocked'],
    [{text: 'Hello there all', days: 0}, 'empty'],
    [{text: 'Hello there all', days: 8}, 'empty'],
    [{text: 'Hello there all', days: 1.5}, 'empty'],
    [{text: 'Hello there all', days: '2'}, 'empty'],
  ]
  for (const [body, code] of cases) {
    assert.throws(
      () => parsePostBody(body),
      (e: unknown) => e instanceof FeatureError && e.code === code,
      JSON.stringify(body).slice(0, 80),
    )
  }
})

// ------------------------------------------------------------------ routes

test('state extras: nothing announced yet', async () => {
  const x = xOf(await state())
  assert.deepEqual(x, {announcement: null, isMod: false})
  as(undefined)
  assert.deepEqual(xOf(await state()), {announcement: null, isMod: false})
  as(MOD)
  assert.deepEqual(xOf(await state()), {announcement: null, isMod: true})
})

test('mod posts an announcement; everyone sees it until it expires', async () => {
  const before = Date.now()
  const {announcement: a} = await announceAsMod()
  assert.equal(a.text, SAMPLE.text)
  assert.equal(a.link, SAMPLE.link)
  assert.match(a.id, ANNOUNCEMENT_ID_RE)
  assert.ok(a.expiresAt >= before + 2 * DAY_MS)
  assert.ok(a.expiresAt <= Date.now() + 2 * DAY_MS)
  // The redis key expires with the announcement.
  assert.equal(mem.expiresAt.get(AK.current), a.expiresAt)

  const x = xOf(await state())
  assert.ok(x && isModAnnouncementsExtras(x))
  assert.deepEqual(x.announcement, a)
  assert.equal(x.isMod, false)

  as(undefined)
  assert.deepEqual(xOf(await state())?.announcement, a)
  const cur = ok(await current()) as ModAnnouncementsExtras
  assert.deepEqual(cur, {announcement: a, isMod: false})

  // Past expiry it disappears (both via redis expiry and the expiresAt check).
  mem.now = () => a.expiresAt + 1
  assert.equal(xOf(await state())?.announcement, null)
})

test('stored announcement past expiresAt is hidden even if the key lingers', async () => {
  await redis.set(AK.current, JSON.stringify(stored({expiresAt: 5})))
  assert.equal(xOf(await state())?.announcement, null)
  const cur = ok(await current()) as ModAnnouncementsExtras
  assert.equal(cur.announcement, null)
})

test('a new announcement replaces the old one', async () => {
  const first = await announceAsMod()
  const second = await announceAsMod({text: 'Second notice here', days: 7})
  assert.notEqual(first.announcement.id, second.announcement.id)
  assert.equal(second.announcement.link, null)
  assert.deepEqual(xOf(await state())?.announcement, second.announcement)
})

test('non-mods and logged-out users cannot post or clear', async () => {
  err(await postA(SAMPLE), 403, 'blocked')
  err(await clearA({id: 'abcd-0000'}), 403, 'blocked')
  as(undefined)
  err(await postA(SAMPLE), 401, 'login_required')
  err(await clearA({id: 'abcd-0000'}), 401, 'login_required')
  assert.equal(await redis.get(AK.current), undefined)
})

test('post rejects bad input end to end', async () => {
  as(MOD)
  err(await postA({}), 400, 'empty')
  err(await postA({...SAMPLE, link: 'https://evil.example/'}), 400, 'blocked')
  err(await postA({...SAMPLE, text: 'call me 555-123-4567'}), 400, 'blocked')
  err(await postA({...SAMPLE, days: 30}), 400, 'empty')
  err(
    await postA({...SAMPLE, text: 'y'.repeat(ANNOUNCEMENT_TEXT_MAX + 1)}),
    400,
    'too_long',
  )
  assert.equal(await redis.get(AK.current), undefined)
})

test('mod clears the announcement; stale and unknown ids are rejected', async () => {
  const {announcement: a} = await announceAsMod()
  as(MOD)
  err(await clearA({}), 400, 'empty')
  err(await clearA({id: 'NOT VALID'}), 400, 'empty')
  err(await clearA({id: 'zzzz-0000'}), 409, 'closed')
  assert.deepEqual(ok(await clearA({id: a.id})), {cleared: true})
  // Tombstone, short-lived.
  const tomb = parseAnnouncement(await redis.get(AK.current))
  assert.ok(tomb?.clearedAt)
  assert.ok(
    (mem.expiresAt.get(AK.current) ?? 0) <=
      Date.now() + TOMBSTONE_SECONDS * 1000,
  )
  err(await clearA({id: a.id}), 409, 'closed')
  as('t2_alice')
  assert.equal(xOf(await state())?.announcement, null)

  // Clearing an old id never removes a newer announcement.
  const next = await announceAsMod({text: 'Fresh news everyone', days: 1})
  as(MOD)
  err(await clearA({id: a.id}), 409, 'closed')
  assert.deepEqual(xOf(await state())?.announcement, next.announcement)
})

test('mod actions are rate limited per minute', async () => {
  as(MOD)
  for (let i = 0; i < MOD_ACTIONS_PER_MINUTE; i++) {
    ok(await postA({...SAMPLE, text: `Notice number ${i + 1}`}))
  }
  err(await postA(SAMPLE), 429, 'rate_limited')
  err(await clearA({id: 'abcd-0000'}), 429, 'rate_limited')
})

test('corrupt redis data never breaks state', async () => {
  await redis.set(AK.current, '{not json')
  const s = await state()
  assert.deepEqual(xOf(s), {announcement: null, isMod: false})
  as(MOD)
  err(await clearA({id: 'abcd-0000'}), 409, 'closed')
  // Posting overwrites the garbage.
  ok(await postA(SAMPLE))
})

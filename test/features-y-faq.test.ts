// Feature tests: faq. Pure validation and cleaning helpers, then the list / save / reset routes
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration.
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
import '../src/server/features/faq.ts'
import {
  FAQ_EDITS_PER_MINUTE,
  parseStoredFaq,
  QK,
  toRsp,
} from '../src/server/features/faq.ts'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp} from '../src/shared/api.ts'
import {
  cleanFaqText,
  DEFAULT_FAQ,
  FAQ_A_MAX,
  FAQ_A_MAX_LINES,
  FAQ_MAX_ENTRIES,
  FAQ_Q_MAX,
  FaqEndpoint,
  type FaqRsp,
  validateFaq,
} from '../src/shared/features/faq.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
/** Moderators (lowercase usernames) for the stubbed reddit.getModerators. */
const mods = new Set<string>()
let server: Server
let serverURL: string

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
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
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
  mods.add('name_t2_mod')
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

const list = () => get<FaqRsp | ErrorRsp>(FaqEndpoint.List)
const save = (entries: unknown) =>
  post<FaqRsp | ErrorRsp>(FaqEndpoint.Save, {entries})
const reset = () => post<FaqRsp | ErrorRsp>(FaqEndpoint.Reset, {})

// ------------------------------------------------------------------ pure helpers

test('default entries cover the topics and fit the limits', () => {
  const text = DEFAULT_FAQ.map(e => `${e.q} ${e.a}`)
    .join(' ')
    .toLowerCase()
  for (const topic of ['board', 'group', 'strike', 'score', 'seeded']) {
    assert.ok(text.includes(topic), topic)
  }
  assert.ok(DEFAULT_FAQ.length <= FAQ_MAX_ENTRIES)
  for (const e of DEFAULT_FAQ) {
    assert.ok(e.q.length <= FAQ_Q_MAX && e.a.length <= FAQ_A_MAX)
    assert.ok(!/[—!]/.test(`${e.q}${e.a}`), 'no em dashes or exclamations')
  }
  assert.equal(validateFaq(DEFAULT_FAQ).ok, true)
})

test('cleanFaqText strips control and bidi characters and collapses space', () => {
  assert.equal(cleanFaqText('  a\u0000b \t c‮ ', 50, false), 'ab c')
  assert.equal(cleanFaqText('one\ntwo', 50, false), 'one two')
  assert.equal(cleanFaqText('one\r\n\n\n\ntwo', 50, true), 'one\n\ntwo')
  assert.equal(cleanFaqText(42, 50, true), '')
  assert.equal(cleanFaqText('x'.repeat(80), 10, false), 'x'.repeat(10))
  const many = Array.from({length: FAQ_A_MAX_LINES + 4}, (_, i) => `l${i}`)
  const out = cleanFaqText(many.join('\n'), 600, true).split('\n')
  assert.equal(out.length, FAQ_A_MAX_LINES + 1)
  assert.ok(out.at(-1)?.includes(`l${FAQ_A_MAX_LINES + 3}`))
})

test('validateFaq rejects bad lists with a plain message', () => {
  assert.equal(validateFaq('nope').ok, false)
  assert.equal(validateFaq([]).ok, false)
  const tooMany = Array.from({length: FAQ_MAX_ENTRIES + 1}, () => ({
    q: 'q',
    a: 'a',
  }))
  assert.equal(validateFaq(tooMany).ok, false)
  const r1 = validateFaq([{q: 'q', a: 'a'}, {q: 'only q'}])
  assert.equal(r1.ok, false)
  if (!r1.ok) assert.match(r1.error, /Entry 2/)
  assert.equal(validateFaq([{q: 'x'.repeat(FAQ_Q_MAX + 1), a: 'a'}]).ok, false)
  assert.equal(validateFaq([{q: 'q', a: 'x'.repeat(FAQ_A_MAX + 1)}]).ok, false)
  assert.equal(validateFaq([{q: '\u0000 ', a: 'a'}]).ok, false)
  const good = validateFaq([{q: ' Can I <b>? ', a: 'Yes.\nTwo lines.'}])
  assert.deepEqual(good, {
    ok: true,
    entries: [{q: 'Can I <b>?', a: 'Yes.\nTwo lines.'}],
  })
})

test('parseStoredFaq / toRsp', () => {
  assert.equal(parseStoredFaq(null), null)
  assert.equal(parseStoredFaq('{bad'), null)
  assert.equal(parseStoredFaq(JSON.stringify({v: 2, entries: []})), null)
  assert.equal(parseStoredFaq(JSON.stringify({v: 1, entries: []})), null)
  const s = parseStoredFaq(
    JSON.stringify({v: 1, entries: [{q: 'Q', a: 'A'}], by: 'm', at: 5}),
  )
  assert.deepEqual(s, {v: 1, entries: [{q: 'Q', a: 'A'}], by: 'm', at: 5})
  assert.deepEqual(toRsp(s, false), {
    entries: [{q: 'Q', a: 'A'}],
    custom: true,
    isMod: false,
    updatedAt: 5,
  })
  const d = toRsp(null, true)
  assert.equal(d.custom, false)
  assert.equal(d.isMod, true)
  assert.deepEqual(d.entries, DEFAULT_FAQ)
})

// ------------------------------------------------------------------ routes

test('anyone can read the defaults; isMod reflects the viewer', async () => {
  as(undefined)
  const anon = ok(await list())
  assert.equal(anon.custom, false)
  assert.equal(anon.isMod, false)
  assert.equal(anon.entries.length, DEFAULT_FAQ.length)
  as('t2_alice')
  assert.equal(ok(await list()).isMod, false)
  as('t2_mod')
  assert.equal(ok(await list()).isMod, true)
})

test('a moderator saves a cleaned list that players then see; reset restores defaults', async () => {
  as('t2_mod')
  const saved = ok(
    await save([
      {q: '  No spoilers ', a: 'Do not post answers‮ in comments.'},
      {q: 'Theme weeks', a: 'Line one\nLine two'},
    ]),
  )
  assert.equal(saved.custom, true)
  assert.deepEqual(saved.entries[0], {
    q: 'No spoilers',
    a: 'Do not post answers in comments.',
  })
  assert.ok(saved.updatedAt && saved.updatedAt > 0)
  const stored = parseStoredFaq(mem.get(QK.entries) as string | null)
  assert.equal(stored?.by, 'name_t2_mod')
  assert.equal(
    mem.expiresAt.has(QK.entries),
    false,
    'community config has no TTL',
  )

  as('t2_alice')
  const seen = ok(await list())
  assert.equal(seen.custom, true)
  assert.equal(seen.entries[1]?.a, 'Line one\nLine two')

  as('t2_mod')
  const back = ok(await reset())
  assert.equal(back.custom, false)
  as('t2_alice')
  assert.equal(ok(await list()).custom, false)
})

test('save rejects invalid lists and oversized bodies', async () => {
  as('t2_mod')
  err(await save([]), 400, 'empty')
  err(await save('x'), 400, 'empty')
  err(await save([{q: 'q', a: 'x'.repeat(FAQ_A_MAX + 1)}]), 400, 'empty')
  err(
    await post(FaqEndpoint.Save, {
      entries: [{q: 'q', a: 'a'}],
      pad: 'x'.repeat(13_000),
    }),
    400,
    'too_long',
  )
  assert.equal(mem.get(QK.entries) ?? null, null)
})

test('non-moderators and logged-out users cannot edit', async () => {
  as('t2_alice')
  err(await save([{q: 'q', a: 'a'}]), 403, 'blocked')
  err(await reset(), 403, 'blocked')
  as(undefined)
  err(await save([{q: 'q', a: 'a'}]), 401, 'login_required')
  err(await reset(), 401, 'login_required')
  assert.equal(mem.get(QK.entries) ?? null, null)
})

test('moderator edits are rate limited per minute', async () => {
  as('t2_mod')
  for (let i = 0; i < FAQ_EDITS_PER_MINUTE; i++) {
    ok(await save([{q: `q${i}`, a: 'a'}]))
  }
  err(await save([{q: 'late', a: 'a'}]), 429, 'rate_limited')
})

test('a corrupt stored list falls back to the defaults', async () => {
  mem.set(QK.entries, '{"v":1,"entries":"nope"}')
  const r = ok(await list())
  assert.equal(r.custom, false)
  assert.equal(r.entries.length, DEFAULT_FAQ.length)
})

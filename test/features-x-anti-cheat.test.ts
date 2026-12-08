// Feature tests: anti-cheat. Pure helpers are unit-tested; the hooks and mod routes are exercised
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration (the registry index does not
// list it yet). Date.now is replaced by a controllable clock so guess timing is deterministic.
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
import '../src/server/features/anti-cheat.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  ACK,
  ACTIONS_PER_MINUTE,
  assessBurst,
  assessFinish,
  cleanNote,
  isLeaderboardBanned,
  leaderboardBannedIds,
  MIN_TILES_FOR_FAST_FLAG,
  memberOf,
  parseMember,
  recordFlag,
  toFlagView,
} from '../src/server/features/anti-cheat.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type LeaderboardRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  ANTI_CHEAT_NOTE_MAX,
  type AntiCheatActionRsp,
  AntiCheatEndpoint,
  type AntiCheatExtras,
  type AntiCheatPanelRsp,
  FAST_FINISH_MS,
  formatSeconds,
  isAntiCheatExtras,
  MAX_GUESSES_PER_SECOND,
} from '../src/shared/features/anti-cheat.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'anti-cheat'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
const mods = new Set<string>(['name_t2_mod'])
let server: Server
let serverURL: string

/** Controllable clock (Date.now) so guess timing is deterministic. */
const realNow = Date.now.bind(Date)
let clock = realNow()
const tick = (ms: number) => {
  clock += ms
}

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

/** Redis commands this feature (or other registered features) uses that the shared mock lacks. */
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
  stub(
    redis,
    'zRemRangeByRank',
    async (key: string, start: number, stop: number) => {
      const gone = mem.zRange(key, start, stop).map(m => m.member)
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
  stub(Date, 'now', () => clock)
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
  clock = realNow()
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

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const panel = () => get<AntiCheatPanelRsp | ErrorRsp>(AntiCheatEndpoint.Panel)
const decide = (b: unknown) =>
  post<AntiCheatActionRsp | ErrorRsp>(AntiCheatEndpoint.Decide, b)
const unban = (b: unknown) =>
  post<AntiCheatActionRsp | ErrorRsp>(AntiCheatEndpoint.Unban, b)

/** Labels of every visible tile of today's board, in rank order. */
async function boardLabels(): Promise<string[]> {
  const s = await state()
  assert.ok(s.guess, 'a board to play')
  const n = s.guess.tiles.length
  return prompts.prologue.seed.slice(0, n).map(([l]) => l)
}

/** Plays a perfect game with `gapMs` between guesses; returns the last response. */
async function playPerfect(gapMs: number): Promise<GuessRsp> {
  const labels = await boardLabels()
  let last: GuessRsp | undefined
  for (const [i, l] of labels.entries()) {
    if (i > 0) tick(gapMs)
    last = ok(await guess(l))
    assert.equal(last.result, 'hit', l)
  }
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  return last
}

async function modPanel(): Promise<AntiCheatPanelRsp> {
  const prev = ctx
  as('t2_mod')
  const p = ok(await panel())
  ctx = prev
  return p
}

// ------------------------------------------------------------------ pure helpers

test('assessFinish flags only fast, won, judged games', () => {
  const base = {status: 'won', foundCount: 8, firstGuessAt: 1000, now: 4000}
  const r = assessFinish(base)
  assert.equal(r?.code, 'fast_finish')
  assert.match(r?.detail ?? '', /8 answers.*3\.0s/)
  assert.equal(r?.at, 4000)
  assert.equal(assessFinish({...base, status: 'lost'}), null)
  assert.equal(assessFinish({...base, firstGuessAt: null}), null)
  assert.equal(assessFinish({...base, firstGuessAt: Number.NaN}), null)
  assert.equal(
    assessFinish({...base, foundCount: MIN_TILES_FOR_FAST_FLAG - 1}),
    null,
  )
  assert.equal(assessFinish({...base, now: 1000 + FAST_FINISH_MS}), null)
  assert.ok(assessFinish({...base, now: 1000 + FAST_FINISH_MS - 1}))
  assert.equal(assessFinish({...base, now: 500}), null, 'clock skew')
})

test('assessBurst fires once, on the first excess guess', () => {
  for (let n = 1; n <= MAX_GUESSES_PER_SECOND; n++)
    assert.equal(assessBurst(n, 1), null)
  assert.equal(assessBurst(MAX_GUESSES_PER_SECOND + 1, 7)?.code, 'guess_burst')
  assert.equal(assessBurst(MAX_GUESSES_PER_SECOND + 2, 7), null)
})

test('parseMember / memberOf round-trip and reject junk', () => {
  assert.deepEqual(parseMember(memberOf(3, 't2_abc')), {
    postDay: 3,
    userId: 't2_abc',
  })
  assert.equal(parseMember(''), null)
  assert.equal(parseMember(':t2_a'), null)
  assert.equal(parseMember('x:t2_a'), null)
  assert.equal(parseMember('-1:t2_a'), null)
  assert.equal(parseMember('1:bob'), null)
  assert.equal(parseMember('1.5:t2_a'), null)
})

test('toFlagView keeps valid reasons, defaults status, sorts by time', () => {
  assert.equal(toFlagView(1, 't2_a', {}, false), null)
  assert.equal(toFlagView(1, 't2_a', {'r:fast_finish': '{bad'}, false), null)
  const v = toFlagView(
    2,
    't2_a',
    {
      'r:guess_burst': JSON.stringify({
        code: 'guess_burst',
        detail: 'b',
        at: 5,
      }),
      'r:fast_finish': JSON.stringify({
        code: 'fast_finish',
        detail: 'f',
        at: 9,
      }),
      'r:other': JSON.stringify({detail: 'x', at: 1}),
      status: 'weird',
      score: '87',
      guesses: 'NaN',
      username: 'alice',
    },
    true,
  )
  assert.ok(v)
  assert.deepEqual(
    v.reasons.map(r => r.code),
    ['guess_burst', 'fast_finish'],
  )
  assert.equal(v.status, 'pending')
  assert.equal(v.score, 87)
  assert.equal(v.guesses, 0)
  assert.equal(v.elapsedMs, null)
  assert.equal(v.flaggedAt, 5)
  assert.equal(v.banned, true)
  assert.equal(v.decidedBy, null)
})

test('cleanNote strips control chars, collapses space, caps length', () => {
  assert.equal(cleanNote(undefined), '')
  assert.equal(cleanNote(5), '')
  assert.equal(cleanNote('  a\n\tb\u0000c  '), 'a b c')
  assert.equal(cleanNote('x'.repeat(500)).length, ANTI_CHEAT_NOTE_MAX)
})

test('shared helpers: formatSeconds and isAntiCheatExtras', () => {
  assert.equal(formatSeconds(null), 'unknown')
  assert.equal(formatSeconds(-1), 'unknown')
  assert.equal(formatSeconds(3240), '3.2s')
  assert.equal(formatSeconds(42_400), '42s')
  assert.equal(isAntiCheatExtras({isMod: true, pending: 0}), true)
  assert.equal(isAntiCheatExtras({isMod: false, pending: 0}), false)
  assert.equal(isAntiCheatExtras(null), false)
})

test('keys are namespaced', () => {
  for (const k of [
    ACK.timing(1, 'u'),
    ACK.burst(1, 'u', 2),
    ACK.flag(1, 'u'),
    ACK.queue,
    ACK.decided,
    ACK.ban('u'),
    ACK.bans,
    ACK.rate('u', 1),
  ]) {
    assert.ok(k.startsWith('agora:f:anti-cheat:'), k)
  }
})

test('recordFlag dedupes reasons and keeps a ban', async () => {
  const r = {code: 'guess_burst' as const, detail: 'd', at: 100}
  assert.equal(await recordFlag(1, 't2_x', 'x', r), true)
  assert.equal(await recordFlag(1, 't2_x', 'x', r), false)
  assert.equal(mem.zCard(ACK.queue), 1)
  assert.equal(mem.ttls.get(ACK.flag(1, 't2_x')), userDataTtlSeconds)
  mem.hSet(ACK.flag(1, 't2_x'), {status: 'banned'})
  mem.zRem(ACK.queue, [memberOf(1, 't2_x')])
  await recordFlag(1, 't2_x', 'x', {...r, code: 'fast_finish'})
  assert.equal(mem.hGet(ACK.flag(1, 't2_x'), 'status'), 'banned')
  assert.equal(mem.zCard(ACK.queue), 0)
})

// ------------------------------------------------------------------ routes + hooks

test('a normally paced perfect game is not flagged', async () => {
  const last = await playPerfect(4000)
  assert.equal(
    last.extras?.[ID],
    undefined,
    'players never see anti-cheat data',
  )
  const p = await modPanel()
  assert.equal(p.pending.length, 0)
  assert.equal(mem.ttls.get(ACK.timing(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(mem.exists(ACK.flag(1, 't2_alice')), 0)
})

test('a lost game is never flagged as a fast finish', async () => {
  for (const j of ['Volcano', 'Dinosaur', 'Spaceship']) {
    tick(100)
    tick(400)
    ok(await guess(j))
  }
  const p = await modPanel()
  assert.equal(p.pending.length, 0)
})

test('fast perfect game is flagged for mods only, never punished', async () => {
  const last = await playPerfect(500) // 2 guesses per second: no burst
  assert.equal(last.extras?.[ID], undefined)
  const score = last.finalScore
  assert.equal(typeof score, 'number')

  // Player state carries nothing; the leaderboard keeps the score.
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
  assert.equal(mem.zScore(K.leaderboard(1), 't2_alice'), score)

  // Access control.
  err(await panel(), 403, 'blocked')
  as(undefined)
  err(await panel(), 401, 'login_required')
  const anon = await state()
  assert.equal(anon.extras?.[ID], undefined)

  as('t2_mod')
  const ms = await state()
  assert.deepEqual(ms.extras?.[ID] as AntiCheatExtras, {
    isMod: true,
    pending: 1,
  })
  const p = ok(await panel())
  assert.equal(p.pending.length, 1)
  const f = p.pending[0]
  assert.ok(f)
  assert.equal(f.userId, 't2_alice')
  assert.equal(f.username, 'name_t2_alice')
  assert.equal(f.postDay, 1)
  assert.equal(f.status, 'pending')
  assert.deepEqual(
    f.reasons.map(r => r.code),
    ['fast_finish'],
  )
  assert.equal(f.score, score)
  assert.equal(f.guesses, (await boardLabels()).length)
  assert.ok(f.elapsedMs !== null && f.elapsedMs < FAST_FINISH_MS)
  assert.equal(f.banned, false)
  assert.deepEqual(p.thresholds, {
    fastFinishMs: FAST_FINISH_MS,
    maxGuessesPerSecond: MAX_GUESSES_PER_SECOND,
  })
  assert.equal(await isLeaderboardBanned('t2_alice'), false)
})

test('a guess burst is flagged once, then the finish adds its numbers', async () => {
  const labels = await boardLabels()
  // MAX+1 guesses inside one second.
  for (let i = 0; i <= MAX_GUESSES_PER_SECOND; i++)
    ok(await guess(labels[i] ?? ''))
  let p = await modPanel()
  assert.equal(p.pending.length, 1)
  assert.deepEqual(
    p.pending[0]?.reasons.map(r => r.code),
    ['guess_burst'],
  )
  assert.equal(p.pending[0]?.score, null)
  // More guesses in the same second do not add duplicate reasons; finish slowly (lost game).
  for (const j of ['Volcano', 'Dinosaur', 'Spaceship']) {
    tick(5000)
    ok(await guess(j))
  }
  p = await modPanel()
  const f = p.pending[0]
  assert.ok(f)
  assert.equal(f.reasons.length, 1)
  assert.equal(typeof f.score, 'number', 'finish attached the score')
  assert.ok(f.elapsedMs !== null && f.elapsedMs >= 15_000)
})

test('approve clears the queue and records who and why', async () => {
  await playPerfect(300)
  as('t2_mod')
  const r = ok(
    await decide({
      postDay: 1,
      userId: 't2_alice',
      action: 'approve',
      note: '  fast typist \n',
    }),
  )
  assert.equal(r.panel.pending.length, 0)
  const d = r.panel.decided[0]
  assert.ok(d)
  assert.equal(d.status, 'approved')
  assert.equal(d.decidedBy, 'name_t2_mod')
  assert.equal(d.note, 'fast typist')
  assert.equal(d.decidedAt, clock)
  assert.equal(r.panel.bans.length, 0)
  const s = await state()
  assert.deepEqual(s.extras?.[ID], {isMod: true, pending: 0})
})

test('ban hides the player from the leaderboard; unban restores them', async () => {
  const last = await playPerfect(300)
  as('t2_mod')
  const r = ok(await decide({postDay: 1, userId: 't2_alice', action: 'ban'}))
  assert.equal(r.panel.pending.length, 0)
  assert.equal(r.panel.decided[0]?.status, 'banned')
  assert.equal(r.panel.decided[0]?.banned, true)
  const b = r.panel.bans[0]
  assert.ok(b)
  assert.equal(b.userId, 't2_alice')
  assert.equal(b.username, 'name_t2_alice')
  assert.equal(b.by, 'name_t2_mod')
  assert.equal(b.postDay, 1)
  assert.match(b.reason, /Perfect board/)
  assert.equal(b.until, clock + userDataTtlSeconds * 1000)
  assert.equal(mem.ttls.get(ACK.ban('t2_alice')), userDataTtlSeconds)
  assert.equal(await isLeaderboardBanned('t2_alice'), true)
  assert.equal(await isLeaderboardBanned('t2_bob'), false)
  assert.equal(await isLeaderboardBanned(null), false)
  assert.deepEqual(
    [...(await leaderboardBannedIds(['t2_alice', 't2_bob', 't2_alice']))],
    ['t2_alice'],
  )
  assert.equal((await leaderboardBannedIds([])).size, 0)
  // The stored score is untouched; the public leaderboard skips the banned player.
  assert.equal(mem.zScore(K.leaderboard(1), 't2_alice'), last.finalScore)
  mem.zAdd(K.leaderboard(1), {member: 't2_bob', score: 10})
  const lb = ok(await get<LeaderboardRsp>(Endpoint.Leaderboard))
  assert.deepEqual(
    lb.entries.map(e => e.score),
    [10],
  )
  assert.equal(lb.players, 1)
  as('t2_alice')
  const own = ok(await get<LeaderboardRsp>(Endpoint.Leaderboard))
  assert.equal(own.me?.score, last.finalScore)
  as('t2_mod')

  const u = ok(await unban({userId: 't2_alice', note: 'appeal ok'}))
  assert.equal(u.panel.bans.length, 0)
  assert.equal(u.panel.decided[0]?.status, 'approved')
  assert.equal(u.panel.decided[0]?.note, 'appeal ok')
  assert.equal(await isLeaderboardBanned('t2_alice'), false)
  const back = ok(await get<LeaderboardRsp>(Endpoint.Leaderboard))
  assert.equal(back.entries.length, 2)
  assert.equal(back.entries[0]?.score, last.finalScore)
  err(await unban({userId: 't2_alice'}), 404, 'not_found')
})

test('a new reason after approval re-opens the flag', async () => {
  const labels = await boardLabels()
  ok(await guess(labels[0] ?? ''))
  await recordFlag(1, 't2_alice', 'name_t2_alice', {
    code: 'guess_burst',
    detail: 'x',
    at: clock,
  })
  as('t2_mod')
  ok(await decide({postDay: 1, userId: 't2_alice', action: 'approve'}))
  as('t2_alice')
  for (const [i, l] of labels.slice(1).entries()) {
    tick(i % 2 === 0 ? 400 : 300)
    ok(await guess(l))
  }
  const p = await modPanel()
  assert.equal(p.pending.length, 1)
  assert.equal(p.pending[0]?.reasons.length, 2)
  assert.equal(p.decided.length, 0)
})

test('decide validates input and needs an existing flag', async () => {
  as('t2_alice')
  err(
    await decide({postDay: 1, userId: 't2_alice', action: 'approve'}),
    403,
    'blocked',
  )
  as(undefined)
  err(
    await decide({postDay: 1, userId: 't2_alice', action: 'approve'}),
    401,
    'login_required',
  )
  as('t2_mod')
  err(
    await decide({postDay: '1', userId: 't2_alice', action: 'approve'}),
    400,
    'empty',
  )
  err(
    await decide({postDay: -1, userId: 't2_alice', action: 'approve'}),
    400,
    'empty',
  )
  err(
    await decide({postDay: 1, userId: 'alice', action: 'approve'}),
    400,
    'empty',
  )
  err(
    await decide({postDay: 1, userId: 't2_alice', action: 'delete'}),
    400,
    'empty',
  )
  err(
    await decide({postDay: 1, userId: 't2_alice', action: 'approve', note: 7}),
    400,
    'empty',
  )
  err(
    await decide({
      postDay: 1,
      userId: 't2_alice',
      action: 'approve',
      note: 'x'.repeat(2000),
    }),
    400,
    'too_long',
  )
  err(
    await decide({postDay: 1, userId: 't2_alice', action: 'approve'}),
    404,
    'not_found',
  )
  err(await unban({userId: 'nope'}), 400, 'empty')
})

test('mod notes go through the moderation filter', async () => {
  await playPerfect(300)
  as('t2_mod')
  err(
    await decide({
      postDay: 1,
      userId: 't2_alice',
      action: 'ban',
      note: 'email me at a@b.com',
    }),
    400,
    'blocked',
  )
  assert.equal(await isLeaderboardBanned('t2_alice'), false)
})

test('mod actions are rate limited', async () => {
  as('t2_mod')
  for (let i = 0; i < ACTIONS_PER_MINUTE; i++) {
    err(await unban({userId: 't2_alice'}), 404, 'not_found')
  }
  err(await unban({userId: 't2_alice'}), 429, 'rate_limited')
})

test('expired flags drop out of the panel indexes', async () => {
  await playPerfect(300)
  mem.del(ACK.flag(1, 't2_alice'))
  const p = await modPanel()
  assert.equal(p.pending.length, 0)
  assert.equal(mem.zCard(ACK.queue), 0)
})

test('a failing timing hook never breaks the guess', async () => {
  const labels = await boardLabels()
  stub(redis, 'hIncrBy', async () => {
    throw Error('redis down')
  })
  const quiet = console.error
  console.error = () => {}
  try {
    const r = ok(await guess(labels[0] ?? ''))
    assert.equal(r.result, 'hit')
  } finally {
    console.error = quiet
    restore.pop()?.()
  }
})

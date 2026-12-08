// Feature tests (final build phase, "board" group): near-miss, insights, predict, archive,
// leaderboards. Exercised end to end through the real router (src/server/server.ts imports every
// feature module) with the in-memory Redis/Reddit mocks; Redis commands the shared mock lacks
// (zIncrBy, zRange by score, hScan) and the reddit/realtime/settings/scheduler calls are patched
// locally here and restored afterwards.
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
import type {Cluster} from '../src/cluster/types.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, type StoredBoard} from '../src/server/board.ts'
import {prompts} from '../src/server/config.ts'
import {buildTail} from '../src/server/features/near-miss.ts'
import {scorePrediction} from '../src/server/features/predict.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import type {
  ArchiveListRsp,
  PracticeRsp,
} from '../src/shared/features/archive.ts'
import {
  type InsightsPayload,
  insightsConsensusOf,
} from '../src/shared/features/insights.ts'
import {
  isCreditablePostDay,
  isoWeekId,
  isoWeekLabel,
  isoWeekStart,
  type LbBoardRsp,
  type LbFinishExtras,
} from '../src/shared/features/leaderboards.ts'
import type {
  NearMissGuessExtras,
  NearMissListRsp,
  NearMissState,
} from '../src/shared/features/near-miss.ts'
import type {
  PredictExtras,
  PredictSubmitRsp,
} from '../src/shared/features/predict.ts'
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

/** Moderators (lowercase usernames) for the stubbed reddit.getModerators. */
const mods = new Set<string>()
/** Jobs passed to the stubbed scheduler.runJob. */
const jobs: {name: string; data: unknown}[] = []
/** Page size forced on the local hScan (small, to exercise cursor paging). */
let hScanPage = 2

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}

/** Replaces `target[name]` (own or inherited) and records how to undo it. */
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

type ZMember = {member: string; score: number}

/** Score bound as Redis parses it: '-inf', '+inf', '(n' (exclusive) or n. */
function bound(v: number | string): {n: number; excl: boolean} {
  if (typeof v === 'number') return {n: v, excl: false}
  if (v === '-inf') return {n: Number.NEGATIVE_INFINITY, excl: false}
  if (v === '+inf' || v === 'inf')
    return {n: Number.POSITIVE_INFINITY, excl: false}
  if (v.startsWith('(')) return {n: Number(v.slice(1)), excl: true}
  return {n: Number(v), excl: false}
}

function patchMissingRedis(): void {
  const rankRange = redis.zRange.bind(redis)
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(
    redis,
    'zRange',
    async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: {
        by: 'score' | 'lex' | 'rank'
        reverse?: boolean
        limit?: {offset: number; count: number}
      },
    ): Promise<ZMember[]> => {
      if (opts?.by !== 'score') return rankRange(key, start, stop, opts)
      const lo = bound(start)
      const hi = bound(stop)
      let all = mem
        .zRange(key, 0, -1)
        .filter(
          m =>
            (lo.excl ? m.score > lo.n : m.score >= lo.n) &&
            (hi.excl ? m.score < hi.n : m.score <= hi.n),
        )
      if (opts.reverse) all = all.reverse()
      if (opts.limit)
        all = all.slice(opts.limit.offset, opts.limit.offset + opts.limit.count)
      return all
    },
  )
  stub(
    redis,
    'hScan',
    async (key: string, cursor: number, _pattern?: string, count = 10) => {
      const entries = Object.entries(mem.hGetAll(key)).sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      )
      const size = Math.max(1, Math.min(count, hScanPage))
      const page = entries.slice(cursor, cursor + size)
      const next = cursor + size >= entries.length ? 0 : cursor + size
      return {
        cursor: next,
        fieldValues: page.map(([field, value]) => ({field, value})),
      }
    },
  )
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
  stub(scheduler, 'runJob', async (job: {name: string; data?: unknown}) => {
    jobs.push({name: job.name, data: job.data})
    return `job${jobs.length}`
  })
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
  jobs.length = 0
  hScanPage = 2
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
const answer = (a: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: a})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const extras = <T>(r: {extras?: {[id: string]: unknown}}, id: string) =>
  r.extras?.[id] as T | undefined

/** Distinct words that never cluster with the boards under test. */
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship']

/** Plays `hits` (labels) then misses until the game ends; returns the last response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
  }
  for (const j of JUNK) {
    if (last?.state.status && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

/** Top 8 labels of the prologue seed (the board played on post 1). */
const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/**
 * Day-1 answers for a real board: 11 clusters with >= 2 answers (8 make the board, 3 form
 * the long tail, ranks 9-11) plus one singleton. 30 answers in total.
 */
const TAIL_ANSWERS: [string, number][] = [
  ['Phone', 5],
  ['Keys', 4],
  ['Wallet', 3],
  ['Sunglasses', 3],
  ['Umbrella', 2],
  ['Gum', 2],
  ['Lipstick', 2],
  ['Headphones', 2],
  ['Tissues', 2],
  ['Snacks', 2],
  ['Charger', 2],
  ['Pizza', 1],
]
const PAIRS = TAIL_ANSWERS.filter(([, n]) => n === 2).map(([w]) => w)

/**
 * Users t2_u0.. answer on post 1 (`beforeRollover` runs while day 1 is open), then a forced
 * rollover builds board 1, played on post 2.
 */
async function realBoard(
  beforeRollover?: () => Promise<void>,
): Promise<StoredBoard> {
  let i = 0
  for (const [word, n] of TAIL_ANSWERS) {
    for (let k = 0; k < n; k++) {
      as(`t2_u${i++}`)
      ok(await answer(word))
    }
  }
  await beforeRollover?.()
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  assert.equal(out.seeded, false)
  const board = await getBoard(1)
  assert.ok(board)
  assert.equal(board.total, 30)
  assert.equal(board.tiles.length, 8)
  return board
}

/** The labels of the long tail (count-2 clusters that missed the board). */
function tailLabels(board: StoredBoard): string[] {
  const on = new Set(board.tiles.map(t => t.label))
  return PAIRS.filter(w => !on.has(w))
}

// ================================================================== near-miss

test('near-miss: a miss that matches the long tail reports its rank and share', async () => {
  const board = await realBoard()
  const tail = tailLabels(board)
  assert.equal(tail.length, 3)
  assert.equal(board.tiles[0]?.label, 'Phone')

  as('t2_player', 't3_post2')
  const s = await state()
  const st = extras<NearMissState>(s, 'near-miss')
  assert.deepEqual(st, {boardDay: 1, seeded: false, count: 3, fromRank: 9})

  // A hit is never "close".
  const hit = ok(await guess('phone'))
  assert.equal(hit.result, 'hit')
  assert.equal(extras<NearMissGuessExtras>(hit, 'near-miss')?.close, null)

  // A long-tail miss (case/plural variants match like guesses do).
  const target = tail[0] ?? ''
  const miss = ok(await guess(target.toLowerCase()))
  assert.equal(miss.result, 'miss')
  const close = extras<NearMissGuessExtras>(miss, 'near-miss')?.close
  assert.ok(close, 'close match expected')
  assert.equal(close.label, target)
  assert.ok(close.rank >= 9 && close.rank <= 11)
  assert.equal(close.count, 2)
  assert.equal(close.share, 7) // 2 of 30

  // Singletons (count 1) and unknown answers are not near misses.
  const single = ok(await guess('Pizza'))
  assert.equal(single.result, 'miss')
  assert.equal(extras<NearMissGuessExtras>(single, 'near-miss')?.close, null)
})

test('near-miss: the long tail list is locked until the game is over', async () => {
  const board = await realBoard()
  const tail = tailLabels(board)

  as(undefined, 't3_post2')
  err(await get('api/f/near-miss/list'), 401, 'login_required')
  as('t2_player', 't3_post2')
  err(await get('api/f/near-miss/list'), 403, 'game_over')

  ok(await guess(tail[1] ?? ''))
  ok(await guess('Volcano'))
  const end = ok(await guess('Dinosaur'))
  assert.equal(end.state.status, 'lost')

  const list = ok(await get<NearMissListRsp>('api/f/near-miss/list'))
  assert.equal(list.boardDay, 1)
  assert.equal(list.seeded, false)
  assert.equal(list.total, 30)
  assert.equal(list.boardTiles, 8)
  assert.equal(list.isMod, false)
  assert.equal(list.removed, 0)
  assert.deepEqual(
    list.entries.map(e => e.rank),
    [9, 10, 11],
  )
  assert.deepEqual(new Set(list.entries.map(e => e.label)), new Set(tail))
  for (const e of list.entries) {
    assert.equal(e.count, 2)
    assert.equal(e.share, 7)
    assert.equal(e.guessed, e.label === tail[1], e.label)
  }
  // Pizza (count 1) never makes the long tail.
  assert.ok(!list.entries.some(e => e.label === 'Pizza'))
})

test('near-miss: moderators see the list any time and can hide an entry', async () => {
  const board = await realBoard()
  const tail = tailLabels(board)

  as('t2_player', 't3_post2')
  err(await post('api/f/near-miss/remove', {key: 'anything'}), 403, 'blocked')

  mods.add('name_t2_mod')
  as('t2_mod', 't3_post2')
  const list = ok(await get<NearMissListRsp>('api/f/near-miss/list'))
  assert.equal(list.isMod, true)
  assert.equal(list.entries.length, 3)
  const victim = list.entries.find(e => e.label === tail[0])
  assert.ok(victim)

  err(await post('api/f/near-miss/remove', {key: ''}), 400, 'empty')
  err(
    await post('api/f/near-miss/remove', {key: 'not-in-tail'}),
    404,
    'not_found',
  )
  const removed = ok(
    await post<{ok: true; removed: number; count: number}>(
      'api/f/near-miss/remove',
      {key: victim.key},
    ),
  )
  assert.deepEqual(removed, {ok: true, removed: 1, count: 2})
  // Removing twice is idempotent.
  assert.equal(
    ok(
      await post<{removed: number}>('api/f/near-miss/remove', {
        key: victim.key,
      }),
    ).removed,
    1,
  )

  const after = ok(await get<NearMissListRsp>('api/f/near-miss/list'))
  assert.equal(after.removed, 1)
  assert.ok(!after.entries.some(e => e.key === victim.key))

  // A hidden entry is no longer a near miss for players.
  as('t2_player', 't3_post2')
  const miss = ok(await guess(victim.label))
  assert.equal(miss.result, 'miss')
  const nm = extras<NearMissGuessExtras>(miss, 'near-miss')
  assert.equal(nm?.close, null)
  assert.equal(nm?.count, 2)
})

test('near-miss: seeded boards have no long tail', async () => {
  // Post 1 plays the seeded prologue board.
  const s = await state()
  assert.equal(extras<NearMissState>(s, 'near-miss')?.seeded, true)
  assert.equal(extras<NearMissState>(s, 'near-miss')?.count, 0)
  const miss = ok(await guess('Volcano'))
  assert.equal(extras<NearMissGuessExtras>(miss, 'near-miss')?.close, null)

  // A day with too few answers falls back to a seed: nothing stored.
  ok(await answer('Phone'))
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.seeded, true)
  as('t2_alice', 't3_post2')
  const s2 = await state()
  assert.deepEqual(extras<NearMissState>(s2, 'near-miss'), {
    boardDay: 1,
    seeded: true,
    count: 0,
    fromRank: null,
  })
})

test('near-miss: buildTail keeps ranks 9-40 with count >= 2 and drops unsafe labels', () => {
  const c = (key: string, count: number, label = key): Cluster => ({
    key,
    label,
    count,
    variants: {[key]: count},
  })
  const ranked: Cluster[] = [
    ...Array.from({length: 8}, (_, i) => c(`top${i}`, 50)),
    c('ninth', 5, 'Ninth'),
    c('mail', 4, 'mail me at someone@example.com'),
    c('ontheboard', 4),
    c('single', 1),
    ...Array.from({length: 40}, (_, i) => c(`deep${i}`, 2)),
  ]
  const tail = buildTail({
    boardDay: 3,
    seeded: false,
    total: 500,
    boardTiles: 8,
    boardKeys: [...ranked.slice(0, 8).map(x => x.key), 'ontheboard'],
    ranked,
  })
  assert.equal(tail.entries[0]?.label, 'Ninth')
  assert.equal(tail.entries[0]?.rank, 9)
  assert.equal(tail.entries[0]?.share, 1)
  assert.ok(!tail.entries.some(e => e.key === 'mail'))
  assert.ok(!tail.entries.some(e => e.key === 'ontheboard'))
  assert.ok(!tail.entries.some(e => e.key === 'single'))
  assert.ok(tail.entries.every(e => e.rank >= 9 && e.rank <= 40))
  assert.equal(tail.entries.at(-1)?.rank, 40)
  assert.deepEqual(tail.removed, [])

  const seeded = buildTail({
    boardDay: 3,
    seeded: true,
    total: 500,
    boardTiles: 8,
    boardKeys: [],
    ranked,
  })
  assert.deepEqual(seeded.entries, [])
})

// ================================================================== insights

test('insights: comparison, average, median and hardest tile after finishing', async () => {
  const board = await realBoard()
  const labels = board.tiles.map(t => t.label)
  const shareOf = (l: string) => board.tiles.find(t => t.label === l)?.share

  // Not over yet: no insights (they would spoil the board).
  as('t2_p1', 't3_post2')
  assert.equal(extras<InsightsPayload>(await state(), 'insights'), undefined)

  const p1 = await play(labels.slice(0, 1))
  as('t2_p2', 't3_post2')
  const p2 = await play(labels.slice(0, 2))
  as('t2_p3', 't3_post2')
  const p3 = await play(labels.slice(0, 3))
  const scores = [p1, p2, p3].map(r => r.finalScore ?? r.state.score)
  assert.equal(scores[0], shareOf(labels[0] ?? ''))
  assert.ok((scores[0] ?? 0) < (scores[1] ?? 0))
  assert.ok((scores[1] ?? 0) < (scores[2] ?? 0))

  const ins = extras<InsightsPayload>(p3, 'insights')
  assert.ok(ins?.comparison && ins.board)
  assert.deepEqual(
    {...ins.comparison},
    {
      players: 3,
      score: scores[2],
      rank: 1,
      below: 2,
      above: 0,
      tied: 0,
      beatPct: 100,
      average:
        Math.round(
          (((scores[0] ?? 0) + (scores[1] ?? 0) + (scores[2] ?? 0)) / 3) * 10,
        ) / 10,
      median: scores[1],
    },
  )
  assert.equal(ins.board.finishers, 3)
  assert.equal(ins.board.totalAnswers, 30)
  assert.equal(ins.board.topLabel, 'Phone')
  assert.equal(ins.board.seeded, false)
  // Everyone found #1; nobody found #4..#8: hardest = the lowest-ranked never-found tile.
  assert.equal(ins.board.easiest?.label, 'Phone')
  assert.equal(ins.board.easiest?.foundPct, 100)
  assert.equal(ins.board.hardest?.rank, 8)
  assert.equal(ins.board.hardest?.found, 0)

  // The first finisher, seen from state: beat nobody, rank 3.
  as('t2_p1', 't3_post2')
  const s = extras<InsightsPayload>(await state(), 'insights')
  assert.equal(s?.comparison?.rank, 3)
  assert.equal(s?.comparison?.below, 0)
  assert.equal(s?.comparison?.above, 2)
  assert.equal(s?.comparison?.beatPct, 0)
})

test('insights: ties and leaderboard entries the feature never counted', async () => {
  // Prologue board on post 1. Three earlier finishers exist only on the core leaderboard.
  mem.zAdd(
    K.leaderboard(1),
    {member: 't2_x1', score: 10},
    {member: 't2_x2', score: 100},
    {member: 't2_x3', score: 0},
  )
  const r = await play([])
  assert.equal(r.finalScore, 0)
  const ins = extras<InsightsPayload>(r, 'insights')
  assert.ok(ins?.comparison)
  assert.equal(ins.comparison.players, 4)
  assert.equal(ins.comparison.score, 0)
  assert.equal(ins.comparison.tied, 1)
  assert.equal(ins.comparison.below, 0)
  assert.equal(ins.comparison.above, 2)
  assert.equal(ins.comparison.rank, 3)
  assert.equal(ins.comparison.beatPct, 0)
  // Exact average recomputed from the leaderboard (counters cover only 1 of 4).
  assert.equal(ins.comparison.average, 27.5)
  assert.equal(ins.comparison.median, 5)
  // Fewer than 3 counted finishers: no hardest/easiest tile yet.
  assert.equal(ins.board?.hardest, null)
  assert.equal(ins.board?.seeded, true)
})

test('insights: summary endpoint is empty when logged out and rate limited', async () => {
  as(undefined)
  const anon = ok(await get<InsightsPayload>('api/f/insights/summary'))
  assert.equal(anon.comparison, null)
  assert.equal(anon.board, null)

  as('t2_alice')
  await play([prologueLabels[0] ?? ''])
  let last: {status: number; body: unknown} | undefined
  for (let i = 0; i < 20; i++) {
    last = await get<InsightsPayload>('api/f/insights/summary')
    assert.equal(last.status, 200)
  }
  const body = last?.body as InsightsPayload
  assert.equal(body.comparison?.players, 1)
  assert.equal(body.comparison?.beatPct, null)
  err(await get('api/f/insights/summary'), 429, 'rate_limited')
})

test('insights: consensus classification', () => {
  assert.equal(insightsConsensusOf(40, 20, 70), 'unanimous')
  assert.equal(insightsConsensusOf(40, 21, 70), 'split')
  assert.equal(insightsConsensusOf(39, 5, 50), 'split')
  assert.equal(insightsConsensusOf(20, 15, 44), 'chaotic')
})

// ================================================================== predict

const predict = (p: unknown) =>
  post<PredictSubmitRsp | ErrorRsp>('api/f/predict/submit', {prediction: p})

test('predict: submit validation, one per user per day', async () => {
  as(undefined)
  err(await predict('Phone'), 401, 'login_required')
  as('t2_alice')
  err(await predict('Phone'), 409, 'not_found') // must answer first
  ok(await answer('Keys'))
  err(await predict(42), 400, 'empty')
  err(await predict('   '), 400, 'empty')
  err(await predict('x'.repeat(31)), 400, 'too_long')
  err(await predict('mail me at someone@example.com'), 400, 'blocked')
  const first = ok(await predict('  Phone '))
  assert.deepEqual(first, {prediction: 'Phone', predictors: 1})
  err(await predict('Keys'), 409, 'already_answered')

  const open = extras<PredictExtras>(await state(), 'predict')?.open
  assert.deepEqual(open, {
    day: 1,
    accepting: true,
    answered: true,
    mine: 'Phone',
    predictors: 1,
    resolved: false,
  })
  // Another player never sees Alice's prediction.
  as('t2_bob')
  const bob = extras<PredictExtras>(await state(), 'predict')?.open
  assert.equal(bob?.mine, null)
  assert.equal(bob?.predictors, 1)
})

test('predict: resolved at rollover by a batched job; results respect spoilers', async () => {
  const preds: [string, string][] = [
    ['t2_u0', 'cellphone'], // #1 -> oracle
    ['t2_u5', 'keys'], // #2 -> top
    ['t2_u29', 'pizza'], // answered once -> off the board
    ['t2_u6', 'spaceship'], // nobody said it -> miss
  ]
  const board = await realBoard(async () => {
    for (const [u, p] of preds) {
      as(u)
      ok(await predict(p))
    }
  })
  assert.equal(board.tiles[1]?.label, 'Keys')

  // Old post: predictions for the closed day are refused.
  as('t2_u1', 't3_post1')
  err(await predict('Phone'), 409, 'closed')

  const job = jobs.find(j => j.name === 'predict-resolve')
  assert.deepEqual(job?.data, {day: 1})

  // Before the job ran: pending, only the player's own text.
  as('t2_u0', 't3_post2')
  const pending = extras<PredictExtras>(await state(), 'predict')?.result
  assert.equal(pending?.pending, true)
  assert.equal(pending?.predictors, 4)
  assert.deepEqual(pending?.mine, {
    text: 'Cellphone',
    outcome: null,
    rank: null,
  })

  // Run the job (hScan pages of 2 -> several batches), twice: idempotent.
  ok(await post('internal/f/predict/resolve', {data: {day: 1}}))
  ok(await post('internal/f/predict/resolve', {data: {day: 1}}))

  // Still playing the board: outcome and most-predicted are hidden.
  const hidden = extras<PredictExtras>(await state(), 'predict')?.result
  assert.equal(hidden?.pending, false)
  assert.equal(hidden?.spoilerHidden, true)
  assert.deepEqual(hidden?.mine, {text: 'Cellphone', outcome: null, rank: null})
  assert.equal(hidden?.mostPredicted, null)

  await play(['Phone'])
  const res = extras<PredictExtras>(await state(), 'predict')?.result
  assert.ok(res)
  assert.equal(res.spoilerHidden, false)
  assert.deepEqual(res.mine, {text: 'Cellphone', outcome: 'oracle', rank: 1})
  assert.equal(res.predictors, 4)
  assert.equal(res.oracles, 1)
  assert.equal(res.oraclePct, 25)
  assert.equal(res.onBoard, 2)
  assert.equal(res.onBoardPct, 50)
  // Phone and Keys tie at 1 prediction each: the higher-ranked tile wins.
  assert.deepEqual(res.mostPredicted, {label: 'Phone', rank: 1, pct: 25})
  assert.deepEqual(res.lifetime, {made: 1, oracles: 1, onBoard: 1})

  const outcomeOf = async (u: string) => {
    as(u, 't3_post2')
    await play([])
    return extras<PredictExtras>(await state(), 'predict')?.result?.mine
  }
  assert.deepEqual(await outcomeOf('t2_u5'), {
    text: 'Keys',
    outcome: 'top',
    rank: 2,
  })
  const off = await outcomeOf('t2_u29')
  assert.equal(off?.outcome, 'off')
  assert.ok((off?.rank ?? 0) > 8)
  assert.deepEqual(await outcomeOf('t2_u6'), {
    text: 'Spaceship',
    outcome: 'miss',
    rank: null,
  })
})

test('predict: seeded days void every prediction', async () => {
  ok(await answer('Phone'))
  ok(await predict('Phone'))
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.seeded, true)
  ok(await post('internal/f/predict/resolve', {data: {day: 1}}))
  as('t2_alice', 't3_post2')
  const res = extras<PredictExtras>(await state(), 'predict')?.result
  assert.equal(res?.seeded, true)
  assert.equal(res?.mine?.outcome, 'void')
  assert.equal(res?.oracles, 0)
  assert.equal(res?.mostPredicted, null)
  assert.equal(res?.lifetime, null) // void predictions do not count
})

test('predict: scorePrediction matches like guesses', () => {
  const plan = {
    seeded: false,
    tiles: [
      {key: 'phone', aliases: ['phone', 'cellphone']},
      {key: 'key', aliases: ['key']},
    ],
  }
  const ranked: Cluster[] = [
    {key: 'phone', label: 'Phone', count: 5, variants: {phone: 5}},
    {key: 'key', label: 'Keys', count: 4, variants: {key: 4}},
    {key: 'pizza', label: 'Pizza', count: 1, variants: {pizza: 1}},
  ]
  assert.deepEqual(scorePrediction('Phones', plan, ranked), {
    outcome: 'oracle',
    rank: 1,
    tileKey: 'phone',
  })
  assert.equal(scorePrediction('KEYS', plan, ranked).outcome, 'top')
  assert.deepEqual(scorePrediction('pizza', plan, ranked), {
    outcome: 'off',
    rank: 3,
    tileKey: null,
  })
  assert.equal(scorePrediction('volcano', plan, ranked).outcome, 'miss')
  assert.equal(scorePrediction('!!!', plan, ranked).outcome, 'miss')
  assert.equal(
    scorePrediction('phone', {...plan, seeded: true}, ranked).outcome,
    'void',
  )
})

// ================================================================== archive

async function rollDays(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    const out = await rollover(Date.now(), {force: true})
    assert.equal(out.rolled, true)
  }
}

const archive = (before?: number | string) =>
  get<ArchiveListRsp | ErrorRsp>(
    `api/f/archive/list${before === undefined ? '' : `?before=${before}`}`,
  )

test('archive: lists past boards newest first, paginated', async () => {
  // Day 1: nothing archived yet (board 0 is being played today).
  assert.deepEqual(ok(await archive()), {
    signedIn: true,
    currentDay: 1,
    days: [],
    nextBefore: null,
  })

  // Alice finishes the prologue board on post 1, then 13 rollovers (current day 14).
  const fin = await play([prologueLabels[0] ?? ''])
  await rollDays(13)
  const page1 = ok(await archive()) as ArchiveListRsp
  assert.equal(page1.currentDay, 14)
  assert.deepEqual(
    page1.days.map(d => d.day),
    [12, 11, 10, 9, 8, 7, 6, 5, 4, 3],
  )
  assert.equal(page1.nextBefore, 3)
  for (const d of page1.days) {
    assert.equal(d.postDay, d.day + 1)
    assert.equal(d.seeded, true)
    assert.equal(typeof d.prompt, 'string')
    assert.ok(
      d.postUrl?.startsWith('https://www.reddit.com/r/testsub/comments/'),
    )
  }
  // Day 12's post (13) is yesterday's: still creditable, so practice is closed.
  assert.equal(page1.days[0]?.practiceOpen, false)
  assert.equal(page1.days[1]?.practiceOpen, true)

  const page2 = ok(await archive(page1.nextBefore ?? 0)) as ArchiveListRsp
  assert.deepEqual(
    page2.days.map(d => d.day),
    [2, 1, 0],
  )
  assert.equal(page2.nextBefore, null)
  const day0 = page2.days.find(d => d.day === 0)
  assert.equal(day0?.prompt, prompts.prologue.prompt)
  assert.equal(day0?.players, 1)
  assert.equal(day0?.realStatus, 'finished')
  assert.equal(day0?.myScore, fin.finalScore)
  assert.equal(page2.days.find(d => d.day === 1)?.realStatus, 'none')

  err(await archive('abc'), 400, 'not_found')
  as(undefined)
  const anon = ok(await archive(1)) as ArchiveListRsp
  assert.equal(anon.signedIn, false)
  assert.equal(anon.days[0]?.myScore, null)
})

const practice = (body: unknown) =>
  post<PracticeRsp | ErrorRsp>('api/f/archive/practice', body)

test('archive: practice replays a past board with no leaderboard or streak effect', async () => {
  await rollDays(2) // current day 3: board 0 (post 1) is practicable
  const lbBefore = mem.zCard(K.leaderboard(1))
  const start = ok(await practice({day: 0})) as PracticeRsp
  assert.equal(start.result, null)
  assert.equal(start.view.status, 'playing')
  assert.equal(start.view.tiles.length, 8)
  assert.ok(start.view.tiles.every(t => t.label === null))

  const l0 = prologueLabels[0] ?? ''
  const hit = ok(await practice({day: 0, state: start.state, guess: l0}))
  assert.ok('result' in hit)
  assert.equal(hit.result, 'hit')
  assert.equal(hit.tileIndex, 0)
  assert.equal(hit.view.tiles[0]?.label, l0)
  const rep = ok(await practice({day: 0, state: hit.state, guess: l0}))
  assert.equal((rep as PracticeRsp).result, 'repeat')

  let st = (hit as PracticeRsp).state
  let last: PracticeRsp | undefined
  for (const j of JUNK) {
    last = ok(await practice({day: 0, state: st, guess: j})) as PracticeRsp
    st = last.state
  }
  assert.equal(last?.view.status, 'lost')
  assert.deepEqual(
    last?.view.tiles.map(t => t.label),
    prologueLabels,
  )

  // Nothing real was recorded.
  assert.equal(mem.zCard(K.leaderboard(1)), lbBefore)
  assert.equal(mem.get(K.guess(1, 't2_alice')), undefined)
  assert.deepEqual(mem.hGetAll(K.streak('t2_alice')), {})
  assert.equal(last?.realStatus, 'none')
  assert.equal(last?.myScore, null)
  as('t2_alice', 't3_post3')
  assert.deepEqual((await state()).streak, {
    current: 0,
    best: 0,
    playedToday: false,
  })
  const lbAll = ok(await get<LbBoardRsp>('api/f/leaderboards/board?scope=all'))
  assert.equal(lbAll.players, 0)
})

test('archive: practice state from the client is re-validated; locked days refused', async () => {
  await rollDays(2)
  // Forged state: unknown keys dropped, too many misses capped, hits must be real tiles.
  const forged = ok(
    await practice({
      day: 0,
      state: {
        found: ['not-a-tile', 'not-a-tile'],
        misses: ['Volcano', 'volcano', 'Dinosaur'],
        history: ['hit', 'hit', 'hit'],
        gaveUp: false,
      },
    }),
  ) as PracticeRsp
  assert.deepEqual(forged.state.found, [])
  assert.deepEqual(forged.state.misses, ['Volcano', 'Dinosaur'])
  assert.deepEqual(forged.state.history, ['miss', 'miss'])
  assert.equal(forged.view.status, 'playing')

  const gaveUp = ok(
    await practice({day: 0, state: forged.state, giveUp: true}),
  ) as PracticeRsp
  assert.equal(gaveUp.view.status, 'lost')
  assert.equal(gaveUp.state.gaveUp, true)
  assert.ok(gaveUp.view.tiles.every(t => t.label !== null))

  err(await practice({day: 1}), 403, 'closed') // yesterday's board, still creditable
  err(await practice({day: 2}), 403, 'closed') // today's board
  err(await practice({day: -1}), 400, 'not_found')
  err(await practice({day: 'x'}), 400, 'not_found')
  err(await practice({day: 0, guess: 5}), 400, 'empty')
  err(await practice({day: 0, guess: 'y'.repeat(201)}), 400, 'too_long')
})

// ================================================================== leaderboards

const lb = (scope: string) =>
  get<LbBoardRsp | ErrorRsp>(`api/f/leaderboards/board?scope=${scope}`)

test('leaderboards: finishes credit week + all-time; rivalry around the player', async () => {
  const fin: Record<string, number> = {}
  for (const [u, n] of [
    ['t2_a', 1],
    ['t2_b', 2],
    ['t2_c', 3],
  ] as const) {
    as(u)
    const r = await play(prologueLabels.slice(0, n))
    const credit = extras<LbFinishExtras>(r, 'leaderboards')
    assert.equal(credit?.credited, true)
    assert.equal(credit?.weekScore, r.finalScore)
    assert.equal(credit?.allScore, r.finalScore)
    fin[u] = r.finalScore ?? -1
  }
  const [a, b, c] = [fin.t2_a ?? 0, fin.t2_b ?? 0, fin.t2_c ?? 0]
  assert.ok(a < b && b < c)

  as('t2_b')
  for (const scope of ['today', 'week', 'all']) {
    const r = ok(await lb(scope)) as LbBoardRsp
    assert.equal(r.scope, scope)
    assert.equal(r.players, 3)
    assert.deepEqual(
      r.entries.map(e => [e.rank, e.username, e.score, e.games]),
      [
        [1, 'name_t2_c', c, 1],
        [2, 'name_t2_b', b, 1],
        [3, 'name_t2_a', a, 1],
      ],
    )
    assert.deepEqual(r.me, {rank: 2, score: b, games: 1})
    assert.deepEqual(r.rivals, {
      above: {rank: 1, username: 'name_t2_c', score: c, gap: c - b},
      below: {rank: 3, username: 'name_t2_a', score: a, gap: b - a},
    })
    assert.equal(r.loggedIn, true)
  }
  const week = ok(await lb('week')) as LbBoardRsp
  assert.equal(week.period, isoWeekId(Date.now()))
  assert.equal(week.resetsAt, isoWeekStart(Date.now()) + 7 * 86_400_000)
  assert.equal(week.label, isoWeekLabel(Date.now()))

  // Edges of the ranking: the leader has nobody above, the last nobody below.
  as('t2_c')
  assert.equal((ok(await lb('all')) as LbBoardRsp).rivals.above, null)
  as('t2_a')
  assert.equal((ok(await lb('all')) as LbBoardRsp).rivals.below, null)

  // Unranked and logged-out viewers: zero state.
  as('t2_zed')
  const zed = ok(await lb('week')) as LbBoardRsp
  assert.equal(zed.me, null)
  assert.deepEqual(zed.rivals, {above: null, below: null})
  as(undefined)
  const anon = ok(await lb('all')) as LbBoardRsp
  assert.equal(anon.loggedIn, false)
  assert.equal(anon.me, null)
  assert.equal(anon.entries.length, 3)

  err(await lb('month'), 400, 'not_found')
  err(await lb('weekweekweek'), 400, 'not_found')
})

test('leaderboards: games add up across days; old posts earn no credit', async () => {
  const s1 = (await play([prologueLabels[0] ?? ''])).finalScore ?? 0
  await rollDays(1) // day 2: post 2 plays seeded board 1
  const board1 = await getBoard(1)
  assert.ok(board1)
  as('t2_alice', 't3_post2')
  const r2 = await play([board1.tiles[0]?.label ?? ''])
  const s2 = r2.finalScore ?? 0
  assert.equal(extras<LbFinishExtras>(r2, 'leaderboards')?.allScore, s1 + s2)

  const all = ok(await lb('all')) as LbBoardRsp
  assert.deepEqual(all.me, {rank: 1, score: s1 + s2, games: 2})
  assert.deepEqual(all.entries[0], {
    rank: 1,
    username: 'name_t2_alice',
    score: s1 + s2,
    games: 2,
  })

  // Two rollovers later, post 1 is no longer creditable (but still playable).
  await rollDays(1)
  as('t2_bob', 't3_post1')
  const old = await play([prologueLabels[0] ?? ''])
  assert.equal(extras<LbFinishExtras>(old, 'leaderboards')?.credited, false)
  assert.equal(mem.zScore(K.leaderboard(1), 't2_bob'), old.finalScore)
  assert.equal((ok(await lb('all')) as LbBoardRsp).players, 1)

  // Today scope reads the viewed post's core leaderboard.
  const today = ok(await lb('today')) as LbBoardRsp
  assert.equal(today.label, 'Day 1')
  assert.equal(today.players, 2)
})

test('leaderboards: ISO week helpers and credit window', () => {
  assert.equal(isoWeekId(Date.UTC(2026, 11, 4, 12)), '2026-W49')
  assert.equal(isoWeekId(Date.UTC(2027, 0, 1)), '2026-W53')
  assert.equal(isoWeekId(Date.UTC(2024, 11, 30)), '2025-W01')
  assert.equal(isoWeekStart(Date.UTC(2026, 11, 6, 23)), Date.UTC(2026, 10, 30))
  assert.equal(isoWeekLabel(Date.UTC(2026, 11, 4)), 'Nov 30 to Dec 6')
  assert.equal(isCreditablePostDay(5, 5), true)
  assert.equal(isCreditablePostDay(4, 5), true)
  assert.equal(isCreditablePostDay(3, 5), false)
})

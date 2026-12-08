// Feature tests: share-image. The pure model/layout code (src/shared/features/share-image.ts)
// is unit-tested with a stub text measure; the server side (finish + state extras with the
// trusted final score and rank, GET api/f/share-image/card) is exercised end to end through the
// real router (src/server/server.ts) with the in-memory Redis/Reddit mocks. The feature module is
// imported for its side-effect registration (the registry index does not list it yet). Calls the
// shared mock lacks are patched locally and restored after.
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
import '../src/server/features/share-image.ts'
import {prompts} from '../src/server/config.ts'
import {
  CARD_READS_PER_MINUTE,
  readSummary,
  SK,
} from '../src/server/features/share-image.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  buildShareImageModel,
  cleanSubreddit,
  type DrawOp,
  type FontSpec,
  layoutShareImage,
  perRow,
  SHARE_IMAGE_HISTORY_MAX,
  SHARE_IMAGE_ID,
  SHARE_IMAGE_PROMPT_MAX,
  SHARE_IMAGE_TILES_MAX,
  SHARE_IMAGE_WIDTH,
  type ShareImageCardRsp,
  ShareImageEndpoint,
  type ShareImageExtras,
  type ShareImageInput,
  shareImageAltText,
  shareImageFileName,
  shareImagePalette,
  wrapText,
} from '../src/shared/features/share-image.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = SHARE_IMAGE_ID
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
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
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hMGet', async (key: string, fields: string[]) =>
    fields.map(f => mem.hGet(key, f) ?? null),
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
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', () => ({all: async () => []}))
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
const card = () => get<ShareImageCardRsp | ErrorRsp>(ShareImageEndpoint.Card)
const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as ShareImageExtras | undefined

const JUNK = [
  'Volcano',
  'Dinosaur',
  'Spaceship',
  'Glacier',
  'Narwhal',
  'Zeppelin',
  'Quasar',
  'Tundra',
  'Xylophone',
  'Obelisk',
  'Kraken',
]

/** Plays the prologue board on post 1: `hits` seed answers first, then misses until it ends. */
async function play(hits: number): Promise<GuessRsp> {
  const seed = prompts.prologue.seed.map(([label]) => label)
  let last: GuessRsp | undefined
  for (const label of seed.slice(0, hits)) {
    last = ok(await guess(label))
    assert.equal(last.result, 'hit', label)
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

// ------------------------------------------------------------------ pure helpers

/** Stub measure: every character is 0.5em wide. */
const measure = (text: string, font: FontSpec) =>
  Array.from(text).length * font.size * 0.5

const BASE: ShareImageInput = {
  subreddit: 'testsub',
  day: 3,
  prompt: 'Name something you always forget at home',
  tiles: Array.from({length: 8}, (_, i) => ({rank: i + 1, found: i % 3 === 0})),
  history: ['hit', 'miss', 'hit', 'miss', 'hit', 'miss'],
  status: 'lost',
  score: 41,
  boardScore: 46,
  seeded: false,
  streak: 4,
  rank: 2,
  players: 17,
}

test('cleanSubreddit strips prefixes and junk', () => {
  assert.equal(cleanSubreddit('r/AskReddit'), 'AskReddit')
  assert.equal(cleanSubreddit('/r/foo_bar'), 'foo_bar')
  assert.equal(cleanSubreddit('a b<script>'), 'abscript')
  assert.equal(cleanSubreddit('x'.repeat(40)).length, 21)
  assert.equal(cleanSubreddit(7 as unknown as string), '')
})

test('shareImageFileName is safe and stable', () => {
  assert.equal(shareImageFileName('TestSub', 12), 'agora-r-testsub-day-12.png')
  assert.equal(shareImageFileName('../../etc', 1), 'agora-r-etc-day-1.png')
  assert.equal(shareImageFileName('', Number.NaN), 'agora-day-0.png')
})

test('buildShareImageModel: stats, headline, rank and spoiler-free board', () => {
  const m = buildShareImageModel(BASE)
  assert.equal(m.brand, 'Agora')
  assert.equal(m.subreddit, 'r/testsub')
  assert.equal(m.dayText, 'Day 3')
  assert.equal(m.headline, 'Found 3 of 8')
  assert.deepEqual(m.stats, [
    {value: '41', label: 'points'},
    {value: '3/8', label: 'found'},
    {value: '#2', label: 'of 17 players'},
  ])
  assert.equal(m.board.length, 8)
  // No answer labels ever reach the model, even when the tiles carry them (TileView).
  const withLabels = buildShareImageModel({
    ...BASE,
    tiles: BASE.tiles.map(t => ({...t, label: 'Secretword', share: 12})),
  })
  assert.ok(!JSON.stringify(withLabels).includes('Secretword'))
  assert.deepEqual(Object.keys(withLabels.board[0] ?? {}).sort(), [
    'found',
    'rank',
  ])
  assert.equal(m.footer, 'Play Agora daily on r/testsub')

  const won = buildShareImageModel({
    ...BASE,
    status: 'won',
    rank: null,
    players: 0,
    score: 1,
  })
  assert.equal(won.headline, 'Board cleared!')
  assert.deepEqual(won.stats[0], {value: '1', label: 'point'})
  assert.deepEqual(won.stats[2], {value: '4', label: 'day streak'})

  const zero = buildShareImageModel({
    ...BASE,
    tiles: BASE.tiles.map(t => ({...t, found: false})),
    rank: null,
    streak: 1,
  })
  assert.equal(zero.headline, 'Tough crowd today')
  assert.equal(zero.stats.length, 2)
})

test('buildShareImageModel sanitises bad input', () => {
  const m = buildShareImageModel({
    ...BASE,
    subreddit: '',
    prompt: `  ${'word '.repeat(80)}  `,
    tiles: Array.from({length: 30}, (_, i) => ({rank: i + 1, found: true})),
    history: [
      ...Array.from({length: 60}, () => 'hit' as const),
      'bogus' as 'hit',
    ],
    score: Number.NaN,
    rank: -3,
    players: 5,
  })
  assert.equal(m.subreddit, 'Reddit')
  assert.ok(Array.from(m.prompt).length <= SHARE_IMAGE_PROMPT_MAX)
  assert.ok(m.prompt.endsWith('…'))
  assert.equal(m.board.length, SHARE_IMAGE_TILES_MAX)
  assert.equal(m.history.length, SHARE_IMAGE_HISTORY_MAX)
  assert.equal(m.stats[0]?.value, '0')
  // rank -3 rounds to 0, which is not shown.
  assert.ok(!m.stats.some(s => s.value.startsWith('#')))
})

test('shareImageAltText describes the result', () => {
  const alt = shareImageAltText(buildShareImageModel(BASE))
  assert.match(alt, /Agora r\/testsub, Day 3\./)
  assert.match(alt, /Prompt: “Name something/)
  assert.match(alt, /41 points, 3\/8 found, #2 of 17 players\./)
  assert.match(alt, /3 hits and 3 misses\./)
  const none = shareImageAltText(
    buildShareImageModel({...BASE, history: [], seeded: true}),
  )
  assert.match(none, /No guesses\. Seeded board\./)
})

test('wrapText wraps, hard-breaks long words and ellipsises', () => {
  const m = (s: string) => s.length
  assert.deepEqual(wrapText('aa bb cc', 5, m, 3), ['aa bb', 'cc'])
  assert.deepEqual(wrapText('abcdefghij', 4, m, 5), ['abcd', 'efgh', 'ij'])
  const cut = wrapText('aa bb cc dd ee', 5, m, 2)
  assert.equal(cut.length, 2)
  assert.ok(cut[1]?.endsWith('…'))
  assert.ok((cut[1]?.length ?? 0) <= 5)
  assert.deepEqual(wrapText('', 10, m, 2), [])
  assert.deepEqual(wrapText('a', 10, m, 0), [])
})

test('perRow fits cells and respects the cap', () => {
  assert.equal(perRow(100, 20, 5, 10), 4)
  assert.equal(perRow(1000, 20, 5, 10), 10)
  assert.equal(perRow(5, 20, 5, 10), 1)
})

test('shareImagePalette: themes and colour-blind hit/miss', () => {
  const light = shareImagePalette('light', false)
  const dark = shareImagePalette('dark', false)
  const cb = shareImagePalette('light', true)
  assert.notEqual(light.bg, dark.bg)
  assert.notEqual(cb.hit, light.hit)
  assert.notEqual(cb.miss, light.miss)
  for (const p of [light, dark, cb, shareImagePalette('dark', true)]) {
    for (const v of Object.values(p)) assert.match(v, /^#[0-9a-f]{6}$/i)
  }
})

test('layoutShareImage: ops stay inside the canvas and include every element', () => {
  const m = buildShareImageModel(BASE)
  const pal = shareImagePalette('light', false)
  const out = layoutShareImage(m, pal, measure)
  assert.equal(out.width, SHARE_IMAGE_WIDTH)
  assert.ok(out.height > 600 && out.height < 2400, String(out.height))
  const first = out.ops[0] as Extract<DrawOp, {op: 'rect'}>
  assert.deepEqual(
    [first.op, first.x, first.y, first.w, first.h, first.fill],
    ['rect', 0, 0, out.width, out.height, pal.bg],
  )
  for (const o of out.ops) {
    assert.ok(o.x >= 0 && o.x <= out.width, JSON.stringify(o))
    assert.ok(o.y >= 0 && o.y <= out.height, JSON.stringify(o))
    if (o.op === 'rect') {
      assert.ok(o.x + o.w <= out.width && o.y + o.h <= out.height)
    }
  }
  const texts = out.ops.filter(o => o.op === 'text').map(o => o.text)
  assert.ok(texts.includes('Agora'))
  assert.ok(texts.includes('r/testsub · Day 3'))
  assert.ok(texts.some(t => t.startsWith('“Name something')))
  assert.ok(texts.includes('41') && texts.includes('#2'))
  assert.ok(texts.includes('#1 ✓') && texts.includes('#2'))
  assert.ok(texts.includes('Play Agora daily on r/testsub'))
  const squares = out.ops.filter(
    o =>
      o.op === 'rect' &&
      (o.fill === pal.hit || o.fill === pal.miss) &&
      o.w === 64,
  )
  assert.equal(squares.length, BASE.history.length)
  // Text never exceeds the card when measured with the same measure.
  for (const o of out.ops) {
    if (o.op !== 'text') continue
    const w = measure(o.text, o.font)
    const x0 =
      o.align === 'left' ? o.x : o.align === 'right' ? o.x - w : o.x - w / 2
    assert.ok(x0 >= 0 && x0 + w <= out.width, `${o.text} overflows`)
  }
})

test('layoutShareImage: long prompt is capped, seeded note shown, empty history handled', () => {
  const m = buildShareImageModel({
    ...BASE,
    prompt: 'word '.repeat(60),
    history: [],
    seeded: true,
  })
  const out = layoutShareImage(m, shareImagePalette('dark', true), measure)
  const texts = out.ops.filter(o => o.op === 'text').map(o => o.text)
  const promptLines = texts.filter(t => /^“?word/.test(t))
  assert.ok(promptLines.length <= 4)
  assert.ok(texts.includes('No guesses'))
  assert.ok(texts.some(t => t.startsWith('Seeded board')))
  // More guesses make the image taller, never wider.
  const many = layoutShareImage(
    buildShareImageModel({
      ...BASE,
      history: Array.from({length: 30}, (_, i) => (i % 2 ? 'hit' : 'miss')),
    }),
    shareImagePalette('light', false),
    measure,
  )
  const few = layoutShareImage(
    buildShareImageModel(BASE),
    shareImagePalette('light', false),
    measure,
  )
  assert.ok(many.height > few.height)
  assert.equal(many.width, few.width)
})

// ------------------------------------------------------------------ server

test('card route: logged out → 401, unfinished → 404', async () => {
  as(undefined)
  err(await card(), 401, 'login_required')
  as('t2_alice')
  err(await card(), 404, 'not_found')
  ok(await guess('Volcano'))
  err(await card(), 404, 'not_found')
})

test('no extras while playing or logged out', async () => {
  assert.equal(xOf(await state()), undefined)
  ok(await guess('Volcano'))
  assert.equal(xOf(await state()), undefined)
  as(undefined)
  assert.equal(xOf(await state()), undefined)
})

test('finish extras, state extras and card agree with the leaderboard', async () => {
  // Two other players finish first with known scores.
  mem.zAdd(K.leaderboard(1), {member: 't2_top', score: 1000})
  mem.zAdd(K.leaderboard(1), {member: 't2_low', score: -1})
  const last = await play(2)
  const fx = xOf(last)
  assert.ok(fx, 'finish hook extras are on the final GuessRsp')
  const st = await state()
  const stored = mem.zScore(K.leaderboard(1), 't2_alice')
  assert.equal(typeof stored, 'number')
  const want: ShareImageExtras = {
    day: st.day,
    finalScore: stored ?? null,
    rank: 2,
    players: 3,
  }
  assert.deepEqual(fx, want)
  assert.equal(last.finalScore, fx.finalScore)
  assert.deepEqual(xOf(st), want)
  assert.deepEqual(ok(await card()), want)
})

test('score is the trusted leaderboard value, not anything client-sent', async () => {
  await play(1)
  mem.zAdd(K.leaderboard(1), {member: 't2_alice', score: 7})
  const r = ok(await card())
  assert.equal(r.finalScore, 7)
  assert.equal(r.rank, 1)
  assert.equal(r.players, 1)
  // Query parameters are ignored.
  const q = ok(
    await get<ShareImageCardRsp>(`${ShareImageEndpoint.Card}?score=999&day=9`),
  )
  assert.equal(q.finalScore, 7)
})

test('card route is rate limited per user with a TTL bucket', async () => {
  await play(0)
  for (let i = 0; i < CARD_READS_PER_MINUTE; i++) ok(await card())
  err(await card(), 429, 'rate_limited')
  const key = SK.rate('t2_alice', Math.floor(Date.now() / 60_000))
  assert.ok(key.startsWith('agora:f:share-image:'))
  assert.ok(mem.expiresAt.has(key), 'rate bucket expires')
  // Another user is unaffected.
  as('t2_bob')
  err(await card(), 404, 'not_found')
})

test('readSummary handles missing entries and a known score', async () => {
  assert.deepEqual(await readSummary(5, 't2_nobody'), {
    day: 5,
    finalScore: null,
    rank: null,
    players: 0,
  })
  mem.zAdd(K.leaderboard(5), {member: 't2_a', score: 10})
  mem.zAdd(K.leaderboard(5), {member: 't2_b', score: 30})
  assert.deepEqual(await readSummary(5, 't2_a', 10.4), {
    day: 5,
    finalScore: 10,
    rank: 2,
    players: 2,
  })
  assert.equal((await readSummary(5, 't2_b')).rank, 1)
})

test('a failing redis read never breaks state', async () => {
  await play(1)
  const orig = redis.zCard
  stub(redis, 'zCard', async () => {
    throw Error('boom')
  })
  try {
    const st = await state()
    assert.equal(xOf(st), undefined)
    assert.ok(st.guess)
  } finally {
    Object.defineProperty(redis, 'zCard', {
      value: orig,
      configurable: true,
      writable: true,
    })
  }
})

// Feature tests: word-cloud. Pure helpers (tokenising, counting, layout) are unit-tested; the
// rollover hook, state extras and routes are exercised end to end through the real router
// (src/server/server.ts) with the in-memory Redis/Reddit mocks. The feature module is imported
// for its side-effect registration (the registry index does not list it yet). Calls the shared
// mock lacks are patched locally and restored after.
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
import '../src/server/features/word-cloud.ts'
import {answerKey} from '../src/cluster/index.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, removeTile, type StoredBoard} from '../src/server/board.ts'
import {saveBlocklist} from '../src/server/features/reports-blocklist.ts'
import {
  buildWordCounts,
  DAY_TTL_SECONDS,
  displayForm,
  getCloud,
  parseCloud,
  READS_PER_MINUTE,
  removedTileWords,
  type StoredCloud,
  visibleWords,
  WK,
  wordsOf,
} from '../src/server/features/word-cloud.ts'
import {runRollover} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  byPopularity,
  cloudHash,
  layoutCloud,
  sizeTier,
  WORD_CLOUD_MAX_WORDS,
  WORD_CLOUD_SIZES,
  WORD_CLOUD_TONES,
  WordCloudEndpoint,
  type WordCloudRemoveRsp,
  type WordCloudRsp,
  type WordCloudState,
  wordCloudCountText,
} from '../src/shared/features/word-cloud.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'word-cloud'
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

/** Redis commands other registered features call that the shared mock lacks. */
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
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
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
const cloud = () => get<WordCloudRsp | ErrorRsp>(WordCloudEndpoint.Cloud)
const remove = (body: unknown) =>
  post<WordCloudRemoveRsp | ErrorRsp>(WordCloudEndpoint.Remove, body)
const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as WordCloudState | undefined

/** Misses that never match the test boards. */
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Narwhal']

/** Misses until the game is lost. */
async function lose(): Promise<void> {
  let last: GuessRsp | undefined
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.equal(last?.state.status, 'lost')
}

/** Day-1 answers: a real board (29 answers), with multi-word answers sharing words. */
const DAY1: [string, number][] = [
  ['Phone charger', 4],
  ['Keys', 4],
  ['Phone', 3],
  ['Wallet', 3],
  ['House keys', 2],
  ['Sunglasses', 2],
  ['Lip balm', 2],
  ['Gum', 2],
  ['Snacks', 2],
  ['Water bottle', 2],
  ['Pizza', 2],
  ['The dog', 1],
]

/** Users t2_u0.. answer on post 1, then a forced rollover builds board 1 (played on post 2). */
async function answerAndRoll(
  list: readonly [string, number][],
  beforeRollover?: () => Promise<void>,
): Promise<StoredBoard> {
  let i = 0
  for (const [word, n] of list) {
    for (let k = 0; k < n; k++) {
      as(`t2_u${i++}`)
      ok(await answer(word))
    }
  }
  await beforeRollover?.()
  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  const board = await getBoard(1)
  assert.ok(board)
  return board
}

const wordMap = (r: WordCloudRsp) =>
  Object.fromEntries(r.words.map(w => [w.word, w.count]))

// ------------------------------------------------------------------ pure helpers

test('displayForm lower-cases, folds compatibility forms and trims apostrophes', () => {
  assert.equal(displayForm('Phones'), 'phones')
  assert.equal(displayForm("'quoted'"), 'quoted')
  assert.equal(displayForm('Don’t'), "don't")
  assert.equal(displayForm('ＦＵＬＬ'), 'full')
})

test('wordsOf: splits, dedupes by normalised key, drops stop words and junk', () => {
  assert.deepEqual(wordsOf('Phone charger'), [
    ['phone', 'phone'],
    ['charger', 'charger'],
  ])
  // Plural and singular merge into one key; the first spelling seen is kept per answer.
  assert.deepEqual(wordsOf('Keys and more keys'), [
    ['key', 'keys'],
    ['more', 'more'],
  ])
  assert.deepEqual(wordsOf('The dog'), [['dog', 'dog']])
  assert.deepEqual(wordsOf('I am a 42 x'), [])
  assert.deepEqual(wordsOf('Don’t panic'), [['panic', 'panic']])
  assert.deepEqual(wordsOf('x'.repeat(40)), [])
  assert.deepEqual(wordsOf(42 as unknown as string), [])
  assert.deepEqual(wordsOf('Café crème'), [
    ['cafe', 'café'],
    ['creme', 'crème'],
  ])
})

test('buildWordCounts: counts once per answer, merges plurals, keeps the common spelling', () => {
  const out = buildWordCounts([
    'Phone charger',
    'phone',
    'Phones',
    'Phone phone',
    'Charger',
    'The keys',
  ])
  assert.equal(out.answers, 6)
  assert.equal(out.partial, false)
  assert.deepEqual(out.words, [
    {key: 'phone', word: 'phone', count: 4},
    {key: 'charger', word: 'charger', count: 2},
    {key: 'key', word: 'keys', count: 1},
  ])
})

test('buildWordCounts: moderation on whole answers and single words', () => {
  const out = buildWordCounts([
    'fuck this',
    'call me 555 867 2309',
    'Sex pistols',
    'Pussy willow',
    'Cat',
  ])
  // The whole answer is filtered first, so offensive and PII answers count for nothing.
  assert.equal(out.answers, 3)
  const words = out.words.map(w => w.word)
  assert.ok(!words.includes('fuck'))
  assert.ok(!words.includes('call'))
  // Allowed as a phrase, but each word must also pass on its own.
  assert.ok(!words.includes('sex'))
  assert.ok(!words.includes('pussy'))
  assert.ok(words.includes('pistols'))
  assert.ok(words.includes('willow'))
  assert.ok(words.includes('cat'))
})

test('buildWordCounts: excluded / allowed answer keys, limit, caps and deadline', () => {
  const answers = ['Pizza night', 'Pizza', 'Tacos', 'Burger']
  const ex = buildWordCounts(answers, {excluded: new Set([answerKey('Pizza')])})
  assert.equal(ex.answers, 3)
  assert.deepEqual(
    ex.words.map(w => [w.word, w.count]),
    [
      ['burger', 1],
      ['night', 1],
      ['pizza', 1],
      ['tacos', 1],
    ],
  )
  const al = buildWordCounts(answers, {
    allowed: new Set([answerKey('Tacos'), answerKey('Burger')]),
  })
  assert.deepEqual(
    al.words.map(w => w.word),
    ['burger', 'tacos'],
  )
  const many = Array.from({length: 100}, (_, i) => `Word${i} thing`)
  const limited = buildWordCounts(many, {limit: 5})
  assert.equal(limited.words.length, 5)
  assert.deepEqual(limited.words[0], {key: 'thing', word: 'thing', count: 100})
  assert.equal(buildWordCounts(many).words.length, WORD_CLOUD_MAX_WORDS)
  const capped = buildWordCounts(many, {maxAnswers: 10})
  assert.equal(capped.partial, true)
  assert.equal(capped.answers, 10)
  let t = 0
  const late = buildWordCounts(many, {deadline: 5, now: () => (t += 10)})
  assert.equal(late.partial, true)
  assert.equal(late.answers, 0)
  assert.deepEqual(buildWordCounts([]), {answers: 0, words: [], partial: false})
  assert.equal(
    buildWordCounts(['', 7 as unknown as string, 'ok fine']).answers,
    1,
  )
})

test('sizeTier: square-root scale between min and max', () => {
  assert.equal(sizeTier(1, 1, 100), 1)
  assert.equal(sizeTier(100, 1, 100), WORD_CLOUD_SIZES)
  assert.equal(sizeTier(5, 5, 5), Math.ceil(WORD_CLOUD_SIZES / 2))
  assert.equal(sizeTier(Number.NaN, 1, 10), Math.ceil(WORD_CLOUD_SIZES / 2))
  const mid = sizeTier(25, 1, 100)
  assert.ok(mid > 1 && mid < WORD_CLOUD_SIZES)
  assert.equal(sizeTier(500, 1, 100), WORD_CLOUD_SIZES)
})

test('cloudHash is stable FNV-1a', () => {
  assert.equal(cloudHash(''), 0x811c9dc5)
  assert.equal(cloudHash('a'), 0xe40c292c)
  assert.equal(cloudHash('phone'), cloudHash('phone'))
  assert.notEqual(cloudHash('phone'), cloudHash('phones'))
})

test('layoutCloud: deterministic, centre-out, sized and toned', () => {
  const words = Array.from({length: 9}, (_, i) => ({
    word: `w${i}`,
    count: 10 - i,
  }))
  const a = layoutCloud(words)
  const b = layoutCloud([...words].reverse())
  assert.deepEqual(a, b)
  assert.equal(a.length, 9)
  // The most used word sits in the middle; sides are balanced.
  const top = a.findIndex(it => it.rank === 1)
  assert.ok(Math.abs(top - (a.length - 1) / 2) <= 1, `top at ${top}`)
  assert.equal(a[top]?.size, WORD_CLOUD_SIZES)
  // Ranks grow outwards on both sides.
  for (let i = top; i > 0; i--)
    assert.ok((a[i - 1]?.rank ?? 0) > (a[i]?.rank ?? 0))
  for (let i = top; i < a.length - 1; i++)
    assert.ok((a[i + 1]?.rank ?? 0) > (a[i]?.rank ?? 0))
  for (const it of a) {
    assert.ok(it.size >= 1 && it.size <= WORD_CLOUD_SIZES)
    assert.ok(it.tone >= 0 && it.tone < WORD_CLOUD_TONES)
    assert.equal(it.tone, cloudHash(it.word) % WORD_CLOUD_TONES)
  }
  assert.deepEqual(layoutCloud([]), [])
  const junk = layoutCloud([
    {word: '', count: 3},
    {word: 'x', count: 0},
    {word: 'y', count: Number.NaN},
    {word: 'ok', count: 2},
  ])
  assert.deepEqual(
    junk.map(it => it.word),
    ['ok'],
  )
  const big = layoutCloud(
    Array.from({length: 80}, (_, i) => ({word: `w${i}`, count: 1})),
  )
  assert.equal(big.length, WORD_CLOUD_MAX_WORDS)
})

test('byPopularity and wordCloudCountText', () => {
  const list = [
    {word: 'b', count: 2},
    {word: 'a', count: 2},
    {word: 'c', count: 5},
  ].sort(byPopularity)
  assert.deepEqual(
    list.map(w => w.word),
    ['c', 'a', 'b'],
  )
  assert.equal(wordCloudCountText(1), '1 answer')
  assert.equal(wordCloudCountText(1200), '1,200 answers')
  assert.equal(wordCloudCountText(-3), '0 answers')
})

test('parseCloud rejects junk and cleans bad entries', () => {
  assert.equal(parseCloud(null), null)
  assert.equal(parseCloud('{nope'), null)
  assert.equal(parseCloud('{"boardDay":"1","words":[]}'), null)
  const c = parseCloud(
    JSON.stringify({
      boardDay: 3,
      words: [
        {key: 'a', word: 'a', count: 2},
        {key: 'b', word: 'b', count: 0},
        {key: 'c', word: 7, count: 1},
        null,
      ],
      removed: ['a', 3],
    }),
  )
  assert.ok(c)
  assert.deepEqual(c.words, [{key: 'a', word: 'a', count: 2}])
  assert.deepEqual(c.removed, ['a'])
  assert.equal(c.prompt, '')
  assert.equal(c.partial, false)
  assert.deepEqual(visibleWords(c), [])
})

test('removedTileWords collects the words of removed tiles only', () => {
  const board: StoredBoard = {
    day: 1,
    prompt: 'p',
    seeded: false,
    total: 10,
    tiles: [
      {
        key: 'phone charger',
        label: 'Phone charger',
        count: 5,
        share: 50,
        aliases: ['phone charger', 'charger cable'],
      },
      {key: 'key', label: 'Keys', count: 5, share: 50, aliases: ['key']},
    ],
    removed: ['phone charger'],
  }
  assert.deepEqual([...removedTileWords(board)].sort(), [
    'cable',
    'charger',
    'phone',
  ])
  assert.equal(removedTileWords(null).size, 0)
  assert.equal(removedTileWords({...board, removed: []}).size, 0)
})

// ------------------------------------------------------------------ rollover + routes

test('rollover saves the top words of the closed day, with mod rejections applied', async () => {
  const board = await answerAndRoll(DAY1, async () => {
    mem.set(
      K.modDecisions(1),
      JSON.stringify({rejected: [answerKey('Pizza')], merges: []}),
    )
  })
  assert.equal(board.seeded, false)
  const saved = await getCloud(1)
  assert.ok(saved)
  assert.equal(saved.boardDay, 1)
  assert.equal(saved.prompt, board.prompt)
  assert.equal(saved.answers, 27)
  assert.equal(saved.partial, false)
  assert.deepEqual(saved.words.slice(0, 2), [
    {key: 'phone', word: 'phone', count: 7},
    {key: 'key', word: 'keys', count: 6},
  ])
  const keys = saved.words.map(w => w.key)
  assert.ok(!keys.includes('pizza'), 'rejected answers are not counted')
  assert.ok(!keys.includes('the'), 'stop words are dropped')
  assert.ok(keys.includes('dog'))
  // Aggregate only: no user ids are stored.
  assert.ok(!mem.get(WK.day(1))?.includes('t2_'))
  const exp = mem.expiresAt.get(WK.day(1)) ?? 0
  const want = Date.now() + DAY_TTL_SECONDS * 1000
  assert.ok(Math.abs(exp - want) < 60_000, 'cloud has a ~90 day TTL')
})

test('state extras summarise the cloud of the viewed post', async () => {
  await answerAndRoll(DAY1)
  as('t2_player', 't3_post2')
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.boardDay, 1)
  assert.equal(x.answers, 29)
  assert.ok(x.words > 5)
  // The prologue post (board 0) has no cloud.
  as('t2_player', 't3_post1')
  assert.deepEqual(xOf(await state()), {boardDay: 0, words: 0, answers: 0})
  // Logged-out viewers get the summary too (it reveals nothing).
  as(undefined, 't3_post2')
  assert.equal(xOf(await state())?.boardDay, 1)
})

test('logged-out users get 401; players must finish first; mods always see it', async () => {
  await answerAndRoll(DAY1)
  as(undefined, 't3_post2')
  err(await cloud(), 401, 'login_required')
  err(await remove({word: 'phone'}), 401, 'login_required')

  as('t2_player', 't3_post2')
  err(await cloud(), 403, 'game_over')
  ok(await guess('Volcano'))
  err(await cloud(), 403, 'game_over')
  await lose()
  const r = ok(await cloud())
  assert.equal(r.boardDay, 1)
  assert.equal(r.isMod, false)
  assert.equal(r.answers, 29)
  assert.equal(r.removed, 0)
  assert.equal(r.seeded, false)
  const m = wordMap(r)
  assert.equal(m.phone, 7)
  assert.equal(m.keys, 6)
  assert.equal(m.pizza, 2)
  assert.equal(m.the, undefined)
  assert.deepEqual(
    r.words,
    [...r.words].sort(byPopularity),
    'most used first, ties alphabetical',
  )

  mods.add('name_t2_mod')
  as('t2_mod', 't3_post2')
  const mr = ok(await cloud())
  assert.equal(mr.isMod, true)
  assert.equal(mr.words.length, r.words.length)
})

test('no board, no cloud: 404s', async () => {
  // Post 1 plays board 0 (prologue, built without a rollover): no cloud stored.
  mods.add('name_t2_mod')
  as('t2_mod', 't3_post1')
  err(await cloud(), 404, 'not_found')
})

test('moderators hide words; validation, permissions and idempotency', async () => {
  await answerAndRoll(DAY1)
  as('t2_player', 't3_post2')
  await lose()
  err(await remove({word: 'phone'}), 403, 'blocked')

  mods.add('name_t2_mod')
  as('t2_mod', 't3_post2')
  err(await remove({}), 400, 'empty')
  err(await remove({word: '   '}), 400, 'empty')
  err(await remove({word: 42}), 400, 'empty')
  err(await remove({word: 'x'.repeat(200)}), 400, 'too_long')
  err(await remove({word: 'zeppelin'}), 404, 'not_found')

  const before = ok(await cloud()).words.length
  const out = ok(await remove({word: 'Phones'}))
  assert.equal(out.ok, true)
  assert.equal(out.removed, 1)
  assert.equal(out.words, before - 1)
  // Again: idempotent.
  const again = ok(await remove({word: 'phone'}))
  assert.equal(again.removed, 1)

  as('t2_player', 't3_post2')
  const r = ok(await cloud())
  assert.equal(wordMap(r).phone, undefined)
  assert.equal(r.removed, 1)
  assert.equal(xOf(await state())?.words, before - 1)
})

test('words of tiles removed from the board are hidden', async () => {
  const board = await answerAndRoll(DAY1)
  const wallet = board.tiles.find(t => t.label === 'Wallet')
  assert.ok(wallet)
  await removeTile(1, wallet.key)
  as('t2_player', 't3_post2')
  await lose()
  const r = ok(await cloud())
  assert.equal(wordMap(r).wallet, undefined)
  assert.equal(wordMap(r).keys, 6)
})

test('words on the moderators’ custom blocklist are hidden', async () => {
  await answerAndRoll(DAY1)
  as('t2_player', 't3_post2')
  await lose()
  assert.equal(wordMap(ok(await cloud())).keys, 6)
  await saveBlocklist(['keys'])
  try {
    const r = ok(await cloud())
    assert.equal(wordMap(r).keys, undefined)
    assert.ok(r.words.length > 0)
  } finally {
    await saveBlocklist([])
  }
})

test('a re-run of the rollover hook keeps moderator removals', async () => {
  const board = await answerAndRoll(DAY1)
  mods.add('name_t2_mod')
  as('t2_mod', 't3_post2')
  ok(await remove({word: 'keys'}))
  await runRollover(
    {
      fromDay: 1,
      toDay: 2,
      board,
      ranked: [],
      answers: Object.fromEntries(
        DAY1.flatMap(([w, n], i) =>
          Array.from({length: n}, (_, k) => [`t2_r${i}_${k}`, w]),
        ),
      ),
      newPostId: null,
      now: Date.now(),
    },
    {only: new Set([ID])},
  )
  const saved = (await getCloud(1)) as StoredCloud
  assert.deepEqual(saved.removed, ['key'])
  as('t2_mod', 't3_post2')
  assert.equal(wordMap(ok(await cloud())).keys, undefined)
})

test('seeded board: cloud still comes from the real answers; too few answers shows nothing', async () => {
  const board = await answerAndRoll([
    ['Phone charger', 3],
    ['Phone', 2],
    ['Keys', 1],
  ])
  assert.equal(board.seeded, true)
  as('t2_player', 't3_post2')
  await lose()
  const r = ok(await cloud())
  assert.equal(r.seeded, true)
  assert.equal(r.answers, 6)
  assert.equal(wordMap(r).phone, 5)
  assert.equal(wordMap(r).charger, 3)
})

test('fewer than the minimum answers: no words', async () => {
  await answerAndRoll([
    ['Phone', 2],
    ['Keys', 1],
  ])
  as('t2_player', 't3_post2')
  assert.equal(xOf(await state())?.words, 0)
  await lose()
  const r = ok(await cloud())
  assert.deepEqual(r.words, [])
  assert.equal(r.answers, 3)
})

test('seeded board honours moderator rejections', async () => {
  await answerAndRoll(
    [
      ['Pizza', 3],
      ['Phone', 6],
    ],
    async () => {
      mem.set(
        K.modDecisions(1),
        JSON.stringify({rejected: [answerKey('Pizza')], merges: []}),
      )
    },
  )
  const saved = await getCloud(1)
  assert.ok(saved)
  assert.equal(saved.seeded, true)
  assert.equal(saved.answers, 6)
  assert.deepEqual(saved.words, [{key: 'phone', word: 'phone', count: 6}])
})

test('cloud reads are rate limited per user', async () => {
  await answerAndRoll(DAY1)
  as('t2_player', 't3_post2')
  await lose()
  for (let i = 0; i < READS_PER_MINUTE; i++) {
    const r = await cloud()
    if (r.status === 429) {
      // A minute boundary may split the burst; the next minute starts a fresh bucket.
      return
    }
    assert.equal(r.status, 200)
  }
  err(await cloud(), 429, 'rate_limited')
})

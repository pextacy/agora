import assert from 'node:assert/strict'
import {after, before, beforeEach, test} from 'node:test'
import {getYourAnswer, rollover} from '../src/schedule/rollover.ts'
import {getAnswerCount, submitAnswer} from '../src/server/answers.ts'
import {getBoard} from '../src/server/board.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {getCurrentDay, getDayMeta} from '../src/server/days.ts'
import {K} from '../src/server/keys.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []

const hour = 60 * 60 * 1000
/** Noon UTC, so the install day is long enough for a scheduled rollover at the next midnight. */
const T0 = Date.UTC(2026, 11, 4, 12)
const T1 = T0 + 13 * hour
let clock = T0

function promptAt(i: number): string {
  const p = prompts.prompts[i]
  assert.ok(p, `prompt ${i} exists`)
  return p.prompt
}

/** 25 answers: phone x10, keys x6, wallet x4, sunglasses x2, umbrella x2, pizza x1. */
const ANSWERS: string[] = [
  ...Array<string>(10).fill('Phone'),
  ...Array<string>(6).fill('keys'),
  ...Array<string>(4).fill('Wallet'),
  ...Array<string>(2).fill('Sunglasses'),
  ...Array<string>(2).fill('Umbrella'),
  'Pizza',
]

async function answerAll(day: number, answers: readonly string[]) {
  for (const [i, a] of answers.entries()) {
    const out = await submitAnswer(day, `t2_u${i}`, a, clock)
    assert.equal(out.ok, true, `answer ${i} accepted`)
  }
}

async function install() {
  const out = await rollover(T0, {force: false})
  assert.equal(out.reason, 'initialised')
  return out
}

before(() => {
  restore.push(patchRedis(mem), patchReddit(fake))
  mem.now = () => clock
})

after(() => {
  for (const r of restore.reverse()) r()
})

beforeEach(() => {
  mem.reset()
  fake.reset()
  clock = T0
})

test('first run initialises day 1 with the prologue board and a post', async () => {
  const out = await install()
  assert.equal(out.rolled, false)
  assert.equal(out.toDay, 1)
  assert.ok(out.postUrl)
  assert.equal(await getCurrentDay(), 1)

  const board0 = await getBoard(0)
  assert.ok(board0)
  assert.equal(board0.seeded, true)
  assert.equal(board0.prompt, prompts.prologue.prompt)
  assert.equal(board0.tiles.length, 8)
  assert.equal(board0.tiles[0]?.label, prompts.prologue.seed[0]?.[0])

  const meta = await getDayMeta(1)
  assert.ok(meta)
  assert.equal(meta.prompt, promptAt(0))
  assert.equal(meta.promptId, prompts.prompts[0]?.id)
  assert.equal(meta.postId, 't3_post1')
  assert.ok(meta.closesAt > T0)

  assert.equal(fake.posts.length, 1)
  assert.equal(fake.posts[0]?.title, `Agora · Day 1: ${promptAt(0)}`)
  assert.deepEqual(fake.posts[0]?.postData, {day: 1})
  assert.equal(mem.hGet(K.postDay, 't3_post1'), '1')

  // Running it again does not re-initialise or post twice.
  const again = await rollover(T0, {force: false})
  assert.equal(again.rolled, false)
  assert.equal(fake.posts.length, 1)
  assert.equal(await getCurrentDay(), 1)
})

test('rollover with 25 answers builds a real board and advances the day', async () => {
  await install()
  await answerAll(1, ANSWERS)
  assert.equal(await getAnswerCount(1), 25)

  clock = T1
  const out = await rollover(T1, {force: false})
  assert.deepEqual(
    {rolled: out.rolled, from: out.fromDay, to: out.toDay, seeded: out.seeded},
    {rolled: true, from: 1, to: 2, seeded: false},
  )
  assert.ok(out.postUrl)

  const board = await getBoard(1)
  assert.ok(board)
  assert.equal(board.seeded, false)
  assert.equal(board.day, 1)
  assert.equal(board.prompt, promptAt(0))
  assert.equal(board.total, 25)
  // Pizza (1 answer) never surfaces: minClusterCount is 2.
  assert.deepEqual(
    board.tiles.map(t => [t.label, t.share]),
    [
      ['Phone', 40],
      ['Keys', 24],
      ['Wallet', 16],
      ['Sunglasses', 8],
      ['Umbrella', 8],
    ],
  )

  assert.equal(await getCurrentDay(), 2)
  const meta2 = await getDayMeta(2)
  assert.ok(meta2)
  assert.equal(meta2.prompt, promptAt(1))
  assert.equal(meta2.postId, 't3_post2')
  assert.equal(fake.posts.length, 2)
  assert.equal(fake.posts[1]?.title, `Agora · Day 2: ${promptAt(1)}`)
  assert.deepEqual(fake.posts[1]?.postData, {day: 2})
  assert.equal(mem.hGet(K.postDay, 't3_post2'), '2')
  assert.ok(mem.exists(K.rolloverDone(1)))

  // Your-answer records.
  assert.deepEqual(await getYourAnswer(1, 't2_u0'), {
    answer: 'Phone',
    label: 'Phone',
    rank: 1,
    share: 40,
    onBoard: true,
  })
  assert.deepEqual(await getYourAnswer(1, 't2_u10'), {
    answer: 'Keys',
    label: 'Keys',
    rank: 2,
    share: 24,
    onBoard: true,
  })
  assert.deepEqual(await getYourAnswer(1, 't2_u24'), {
    answer: 'Pizza',
    label: 'Pizza',
    rank: 6,
    share: 4,
    onBoard: false,
  })
  assert.equal(await getYourAnswer(1, 't2_nobody'), null)
  assert.equal(Object.keys(mem.hGetAll(K.yourAnswer(1))).length, 25)

  // Retention clock started on the closed day's user data.
  assert.equal(mem.ttls.get(K.answers(1)), userDataTtlSeconds)
  assert.equal(mem.ttls.get(K.yourAnswer(1)), userDataTtlSeconds)

  // Day 1 no longer takes answers; day 2 does.
  const late = await submitAnswer(1, 't2_late', 'Phone', clock)
  assert.equal(late.ok, false)
  assert.equal(!late.ok && late.code, 'closed')
  const fresh = await submitAnswer(2, 't2_late', 'Anything', clock)
  assert.equal(fresh.ok, true)
})

test('rollover twice is idempotent', async () => {
  await install()
  await answerAll(1, ANSWERS)
  clock = T1

  const [a, b] = await Promise.all([
    rollover(T1, {force: false}),
    rollover(T1, {force: false}),
  ])
  assert.equal([a, b].filter(r => r.rolled).length, 1)
  assert.equal(await getCurrentDay(), 2)
  assert.equal(fake.posts.length, 2)

  const boardBefore = mem.get(K.board(1))
  const third = await rollover(T1, {force: false})
  assert.equal(third.rolled, false)
  assert.equal(await getCurrentDay(), 2)
  assert.equal(fake.posts.length, 2)
  assert.equal(mem.get(K.board(1)), boardBefore)
  assert.equal((await getDayMeta(2))?.prompt, promptAt(1))
})

test('a held lock makes a concurrent rollover back off', async () => {
  await install()
  clock = T1
  mem.set(K.rolloverLock, 'someone-else', {expiration: new Date(T1 + 60_000)})
  const out = await rollover(T1, {force: true})
  assert.equal(out.rolled, false)
  assert.equal(out.reason, 'locked')
  assert.equal(await getCurrentDay(), 1)
})

test('fewer than 20 answers falls back to the seeded board', async () => {
  await install()
  await answerAll(1, ['Phone', 'Phone', 'Keys', 'Keys', 'Wallet'])
  clock = T1
  const out = await rollover(T1, {force: false})
  assert.equal(out.rolled, true)
  assert.equal(out.seeded, true)

  const seed = prompts.prompts[0]
  assert.ok(seed)
  const board = await getBoard(1)
  assert.ok(board)
  assert.equal(board.seeded, true)
  assert.equal(board.prompt, seed.prompt)
  assert.equal(board.tiles.length, Math.min(8, seed.seed.length))
  assert.equal(board.tiles[0]?.label, seed.seed[0]?.[0])

  assert.deepEqual(await getYourAnswer(1, 't2_u0'), {
    answer: 'Phone',
    label: 'Phone',
    rank: null,
    share: 0,
    onBoard: false,
  })
  assert.equal(await getCurrentDay(), 2)
})

test('queued mod prompts are used oldest first; a queued day falls back to a seed', async () => {
  await install()
  mem.zAdd(K.promptQueue, {member: 'Second queued prompt', score: 2})
  mem.zAdd(K.promptQueue, {member: 'Name a pizza topping', score: 1})

  clock = T1
  await rollover(T1, {force: false})
  const meta2 = await getDayMeta(2)
  assert.ok(meta2)
  assert.equal(meta2.prompt, 'Name a pizza topping')
  assert.equal(meta2.promptId, '')
  assert.equal(fake.posts[1]?.title, 'Agora · Day 2: Name a pizza topping')
  assert.deepEqual(
    mem.zRange(K.promptQueue, 0, -1).map(m => m.member),
    ['Second queued prompt'],
  )

  // Day 2 (queued prompt, no seed) gets few answers -> seeded with the rotation prompt for day 2.
  await answerAll(2, ['Pepperoni', 'Cheese'])
  clock = T1 + 24 * hour
  const out = await rollover(clock, {force: false})
  assert.equal(out.rolled, true)
  assert.equal(out.toDay, 3)
  const board2 = await getBoard(2)
  assert.ok(board2)
  assert.equal(board2.seeded, true)
  const fallback = prompts.prompts[(2 - 1) % prompts.prompts.length]
  assert.ok(fallback)
  assert.equal(board2.prompt, fallback.prompt)
  assert.equal((await getDayMeta(3))?.prompt, 'Second queued prompt')
  assert.equal(mem.zCard(K.promptQueue), 0)
})

test('a failed post still advances the day with postId null', async () => {
  await install()
  clock = T1
  fake.failNext = Error('reddit is down')
  const out = await rollover(T1, {force: false})
  assert.equal(out.rolled, true)
  assert.equal(out.postUrl, null)
  assert.equal(await getCurrentDay(), 2)
  assert.equal((await getDayMeta(2))?.postId, null)
  assert.equal(fake.posts.length, 1)
})

test('a scheduled rollover does not close a day younger than minDayHours', async () => {
  await install()
  clock = T0 + hour
  const out = await rollover(clock, {force: false})
  assert.equal(out.rolled, false)
  assert.equal(await getCurrentDay(), 1)
  const forced = await rollover(clock, {force: true})
  assert.equal(forced.rolled, true)
  assert.equal(await getCurrentDay(), 2)
})

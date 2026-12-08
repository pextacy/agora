import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, test} from 'node:test'
import {type Context, runWithContext, settings} from '@devvit/web/server'
import {rollover} from '../src/schedule/rollover.ts'
import {prompts} from '../src/server/config.ts'
import {HOLIDAY_SETTING} from '../src/server/features/holiday-prompts.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type LeaderboardRsp,
  type StateRsp,
  type WithdrawAnswerRsp,
} from '../src/shared/api.ts'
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

/** Context for the next request; tests switch user/post by mutating it. */
let ctx: {postId?: string; userId?: string; username?: string} = {}

function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  // Holiday questions replace the seed rotation on special UTC dates; these tests expect the
  // seed order whatever day they run on.
  const realGet = settings.get.bind(settings)
  settings.get = (async (name: string) =>
    name === HOLIDAY_SETTING ? false : realGet(name)) as typeof settings.get
  restore.push(() => {
    settings.get = realGet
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
  const info = server.address() as AddressInfo
  serverURL = `http://127.0.0.1:${info.port}`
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
  assert.equal(fake.posts.length, 1)
  as('t2_alice')
})

async function get<T>(path: string): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`)
  assert.equal(rsp.headers.get('Content-Type'), 'application/json')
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
  assert.equal(rsp.headers.get('Content-Type'), 'application/json')
  return {status: rsp.status, body: (await rsp.json()) as T}
}

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const answer = (a: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: a})
const withdraw = () =>
  post<WithdrawAnswerRsp | ErrorRsp>(Endpoint.AnswerWithdraw, {})

function ok<T extends object>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.ok(!('code' in r.body && 'status' in r.body), JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  const body = r.body as ErrorRsp
  assert.equal(body.status, status)
  assert.equal(body.code, code)
  assert.equal(typeof body.error, 'string')
}

/** Top 8 labels of the prologue seed (the day-1 board). */
const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

test('unknown path and wrong method -> 404', async () => {
  const a = await get<ErrorRsp>('api/nope')
  assert.equal(a.status, 404)
  assert.deepEqual(a.body, {error: 'not found', status: 404, code: 'not_found'})
  const b = await get<ErrorRsp>(Endpoint.Guess)
  assert.equal(b.status, 404)
  const c = await post<ErrorRsp>(Endpoint.State, {})
  assert.equal(c.status, 404)
})

test('install creates day 1; GET state shows the prologue board', async () => {
  assert.equal(mem.get(K.currentDay), '1')
  assert.equal(fake.posts[0]?.id, 't3_post1')
  // A second install/upgrade does not post again.
  await post(Endpoint.OnAppUpgrade, {})
  assert.equal(fake.posts.length, 1)

  const {status, body} = await get<StateRsp>(Endpoint.State)
  assert.equal(status, 200)
  assert.equal(body.subreddit, 'testsub')
  assert.equal(body.username, 'name_t2_alice')
  assert.equal(body.day, 1)
  assert.equal(body.currentDay, 1)
  assert.equal(body.isCurrentDay, true)
  assert.ok(body.guess)
  assert.equal(body.guess.boardDay, 0)
  assert.equal(body.guess.seeded, true)
  assert.equal(body.guess.prompt, prompts.prologue.prompt)
  assert.equal(body.guess.status, 'playing')
  assert.equal(body.guess.strikes, 0)
  assert.equal(body.guess.strikesMax, 3)
  assert.equal(body.guess.tiles.length, 8)
  for (const [i, t] of body.guess.tiles.entries()) {
    assert.deepEqual(t, {rank: i + 1, label: null, share: null, found: false})
  }
  assert.equal(body.ask.day, 1)
  assert.equal(body.ask.prompt, prompts.prompts[0]?.prompt)
  assert.equal(body.ask.open, true)
  assert.equal(body.ask.myAnswer, null)
  assert.equal(body.ask.answerCount, 0)
  assert.ok(body.ask.closesAt > Date.now())
  assert.deepEqual(body.streak, {current: 0, best: 0, playedToday: false})
  assert.equal(body.yourAnswer, null)
})

test('logged-out users get state but cannot guess or answer', async () => {
  as(undefined)
  const s = await get<StateRsp>(Endpoint.State)
  assert.equal(s.status, 200)
  assert.equal(s.body.username, null)
  assert.ok(s.body.guess)
  assert.equal(s.body.ask.myAnswer, null)
  assert.deepEqual(s.body.streak, {current: 0, best: 0, playedToday: false})
  err(await guess('Phone'), 401, 'login_required')
  err(await answer('Phone'), 401, 'login_required')
  const lb = await get<LeaderboardRsp>(Endpoint.Leaderboard)
  assert.equal(lb.status, 200)
  assert.equal(lb.body.me, null)
})

test('POST answer: ok, duplicate, blocked, empty', async () => {
  const first = ok(await answer('  my phone  '))
  assert.equal(first.answerCount, 1)
  assert.equal(typeof first.answer, 'string')
  err(await answer('Keys'), 409, 'already_answered')

  as('t2_bob')
  err(await answer('mail me at someone@example.com'), 400, 'blocked')
  err(await answer('   '), 400, 'empty')
  err(await answer('x'.repeat(31)), 400, 'too_long')
  const second = ok(await answer('Wallet'))
  assert.equal(second.answerCount, 2)

  as('t2_alice')
  const s = await get<StateRsp>(Endpoint.State)
  assert.equal(s.body.ask.myAnswer, first.answer)
  assert.equal(s.body.ask.answerCount, 2)
})

test('POST guess until win; leaderboard and streak record it', async () => {
  let last: GuessRsp | undefined
  for (const [i, label] of prologueLabels.entries()) {
    last = ok(await guess(label))
    assert.equal(last.result, 'hit', label)
    assert.equal(last.tileIndex, i)
    assert.equal(last.state.tiles[i]?.found, true)
    assert.equal(last.state.tiles[i]?.label, label)
  }
  assert.ok(last)
  assert.equal(last.state.status, 'won')
  const shares = last.state.tiles.map(t => t.share ?? 0)
  assert.equal(
    last.state.score,
    shares.reduce((a, b) => a + b, 0),
  )
  assert.ok(last.state.score > 0)
  assert.deepEqual(last.streak, {current: 1, best: 1, playedToday: true})
  assert.deepEqual(last.state.history, Array(8).fill('hit'))

  err(await guess('Phone'), 409, 'game_over')

  const lb = await get<LeaderboardRsp>(Endpoint.Leaderboard)
  assert.equal(lb.status, 200)
  assert.equal(lb.body.day, 1)
  assert.equal(lb.body.players, 1)
  assert.deepEqual(lb.body.entries, [
    {rank: 1, username: 'name_t2_alice', score: last.state.score},
  ])
  assert.deepEqual(lb.body.me, {rank: 1, score: last.state.score})

  const s = await get<StateRsp>(Endpoint.State)
  assert.equal(s.body.guess?.status, 'won')
  assert.equal(s.body.streak.playedToday, true)
})

test('POST guess until loss: repeats and invalid guesses cost nothing', async () => {
  const hit = ok(await guess('phone'))
  assert.equal(hit.result, 'hit')
  const rep = ok(await guess('Phone'))
  assert.equal(rep.result, 'repeat')
  assert.equal(rep.state.strikes, 0)

  const m1 = ok(await guess('Spaceship'))
  assert.equal(m1.result, 'miss')
  assert.equal(m1.state.strikes, 1)
  assert.equal(ok(await guess('spaceships')).result, 'repeat')
  assert.equal(ok(await guess('   ')).result, 'invalid')
  assert.equal(ok(await guess('y'.repeat(41))).result, 'invalid')

  assert.equal(ok(await guess('Volcano')).result, 'miss')
  const lost = ok(await guess('Dinosaur'))
  assert.equal(lost.result, 'miss')
  assert.equal(lost.state.status, 'lost')
  assert.equal(lost.state.strikes, 3)
  assert.deepEqual(lost.state.misses, ['Spaceship', 'Volcano', 'Dinosaur'])
  assert.deepEqual(lost.state.history, ['hit', 'miss', 'miss', 'miss'])
  // Everything is revealed at the end; only the found tile is marked found.
  assert.deepEqual(
    lost.state.tiles.map(t => t.label),
    prologueLabels,
  )
  assert.ok(lost.state.tiles.every(t => t.share !== null))
  assert.deepEqual(
    lost.state.tiles.map(t => t.found),
    [true, false, false, false, false, false, false, false],
  )
  assert.equal(lost.state.score, lost.state.tiles[0]?.share)
  assert.equal(lost.streak.current, 1)

  err(await guess('Keys'), 409, 'game_over')
  const lb = await get<LeaderboardRsp>(Endpoint.Leaderboard)
  assert.deepEqual(lb.body.me, {rank: 1, score: lost.state.score})
})

test('after rollover: old post is closed, new post plays the real board', async () => {
  const labels = ['Phone', 'Phone', 'Phone', 'Keys', 'Keys', 'Wallet']
  for (let i = 0; i < 25; i++) {
    as(`t2_user${i}`)
    ok(await answer(labels[i % labels.length] ?? 'Phone'))
  }

  const out = await rollover(Date.now(), {force: true})
  assert.equal(out.rolled, true)
  assert.equal(out.seeded, false)
  assert.equal(fake.posts.length, 2)
  const post2 = fake.posts[1]?.id
  assert.equal(post2, 't3_post2')

  // Old post: read-only.
  as('t2_newcomer', 't3_post1')
  const old = await get<StateRsp>(Endpoint.State)
  assert.equal(old.body.day, 1)
  assert.equal(old.body.currentDay, 2)
  assert.equal(old.body.isCurrentDay, false)
  assert.equal(old.body.ask.open, false)
  assert.equal(
    old.body.currentPostUrl,
    'https://www.reddit.com/r/testsub/comments/post2/',
  )
  err(await answer('Phone'), 409, 'closed')
  err(await withdraw(), 409, 'closed')
  // The old board can still be played.
  assert.equal(ok(await guess('Keys')).result, 'hit')

  // New post: board built from day 1's answers.
  as('t2_user0', 't3_post2')
  const s = await get<StateRsp>(Endpoint.State)
  assert.equal(s.body.day, 2)
  assert.equal(s.body.isCurrentDay, true)
  assert.ok(s.body.guess)
  assert.equal(s.body.guess.seeded, false)
  assert.equal(s.body.guess.boardDay, 1)
  assert.equal(s.body.guess.totalAnswers, 25)
  assert.equal(s.body.guess.prompt, prompts.prompts[0]?.prompt)
  assert.equal(s.body.guess.tiles.length, 3)
  assert.equal(s.body.ask.prompt, prompts.prompts[1]?.prompt)
  assert.equal(s.body.ask.open, true)
  assert.deepEqual(s.body.yourAnswer, {
    answer: 'Phone',
    label: 'Phone',
    rank: 1,
    share: 52,
    onBoard: true,
  })

  const hit = ok(await guess('cellphone'))
  assert.equal(hit.result, 'hit')
  assert.equal(hit.tileIndex, 0)
  assert.equal(hit.state.tiles[0]?.share, 52)
  ok(await answer('Toast'))
})

test('withdraw answer: removes it, then the player may answer again', async () => {
  err(await withdraw(), 404, 'not_found')
  ok(await answer('Pizza'))
  assert.equal(ok(await withdraw()).answerCount, 0)
  const s = await get<StateRsp>(Endpoint.State)
  assert.equal(s.body.ask.myAnswer, null)
  assert.equal(s.body.currentPostUrl, null)
  assert.equal(ok(await answer('Tacos')).answer, 'Tacos')
  as(undefined)
  err(await withdraw(), 401, 'login_required')
})

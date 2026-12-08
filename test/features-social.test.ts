// Tests for the "social" features: realtime, community-prompts, reddit-comments, flair and
// weekly-recap. Feature modules are imported directly (they register their hooks/routes at import
// time); routes are called through the hook registry and hooks through the core runners, inside a
// Devvit request context. Redis is the shared in-memory mock (with the few sorted-set commands it
// lacks patched in locally); reddit / realtime / settings methods are stubbed on the real
// singletons and restored after.
import assert from 'node:assert/strict'
import {after, before, beforeEach, describe, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  settings,
} from '@devvit/web/server'
import {rollover} from '../src/schedule/rollover.ts'
import {submitAnswer} from '../src/server/answers.ts'
import {getBoard, type StoredBoard} from '../src/server/board.ts'
import {prompts} from '../src/server/config.ts'
import {getCurrentDay, getDayMeta} from '../src/server/days.ts'
import '../src/server/features/community-prompts.ts'
import '../src/server/features/flair.ts'
import {mdEscape} from '../src/server/features/reddit-comments.ts'
import '../src/server/features/realtime.ts'
import {saveBlocklist} from '../src/server/features/reports-blocklist.ts'
import {isoWeekKey} from '../src/server/features/weekly-recap.ts'
import {makeGuess, toGuessView} from '../src/server/guess.ts'
import {
  FeatureError,
  type FinishCtx,
  findRoute,
  type Json,
  runAnswerAccepted,
  runFinish,
  runStateExtras,
  type StateCtx,
} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {recordFinish} from '../src/server/scores.ts'
import type {GuessView, StreakView} from '../src/shared/api.ts'
import {
  CommunityPromptsEndpoint,
  type CommunityPromptsExtras,
  type PromptApproveRsp,
  type PromptListRsp,
  type PromptRemoveRsp,
  type PromptSubmitRsp,
  type PromptVoteRsp,
  type PromptWithdrawRsp,
} from '../src/shared/features/community-prompts.ts'
import {
  CITIZEN_FLAIR_TEXT,
  type FlairAward,
  type FlairState,
  streakFlairText,
} from '../src/shared/features/flair.ts'
import {
  RealtimeEndpoint,
  type RealtimeMsg,
  type RealtimeState,
  realtimeChannel,
} from '../src/shared/features/realtime.ts'
import {
  RedditCommentsEndpoint,
  type RedditCommentsPayload,
  type RedditCommentsShareRsp,
} from '../src/shared/features/reddit-comments.ts'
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
const dayMs = 24 * hour
/** Noon UTC (as in rollover.test.ts): the install day is long enough for the next rollover. */
const T0 = Date.UTC(2026, 11, 4, 12)
const T1 = T0 + 13 * hour
let clock = T0

// Terms from the core block list, assembled so this file does not spell them out.
const PROFANE = ['fu', 'ck'].join('')

// ------------------------------------------------------------------ stubs

/** Generic own-property patcher (methods of the Devvit clients live on prototypes). */
function patch<T extends object>(target: T, impl: Record<string, unknown>) {
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const name of Object.keys(impl)) {
    saved.set(name, Object.getOwnPropertyDescriptor(target, name))
    Object.defineProperty(target, name, {
      value: impl[name],
      configurable: true,
      writable: true,
    })
  }
  return () => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(target, name, desc)
      else delete (target as Record<string, unknown>)[name]
    }
  }
}

type ZOpts = {
  by?: 'rank' | 'score' | 'lex'
  reverse?: boolean
  limit?: {offset: number; count: number}
}

/** Sorted-set commands the shared mock lacks (zIncrBy, zRemRangeBy*, zRange by score). */
function patchRedisExtras(): () => void {
  const zAll = (key: string) => mem.zRange(key, 0, -1)
  return patch(redis, {
    zIncrBy: async (key: string, member: string, value: number) => {
      const next = (mem.zScore(key, member) ?? 0) + value
      mem.zAdd(key, {member, score: next})
      return next
    },
    zRemRangeByScore: async (key: string, min: number, max: number) => {
      const drop = zAll(key)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return drop.length ? mem.zRem(key, drop) : 0
    },
    zRemRangeByRank: async (key: string, start: number, stop: number) => {
      const drop = mem.zRange(key, start, stop).map(m => m.member)
      return drop.length ? mem.zRem(key, drop) : 0
    },
    zRange: async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: ZOpts,
    ) => {
      if (!opts || opts.by === 'rank') {
        return mem.zRange(key, start, stop, {
          by: 'rank',
          reverse: opts?.reverse ?? false,
        })
      }
      if (opts.by !== 'score') throw Error('mock: by lex unsupported')
      const lo = Number(opts.reverse ? stop : start)
      const hi = Number(opts.reverse ? start : stop)
      let all = zAll(key).filter(m => m.score >= lo && m.score <= hi)
      if (opts.reverse) all.reverse()
      if (opts.limit)
        all = all.slice(opts.limit.offset, opts.limit.offset + opts.limit.count)
      return all
    },
  })
}

/** Realtime messages sent (channel, msg); `fail` makes the next sends throw. */
const sent: {channel: string; msg: RealtimeMsg}[] = []
let realtimeFails = false

/** Subreddit settings (missing = undefined = the setting's default). */
const settingValues = new Map<string, unknown>()

/** Fake Reddit state for comments, flair, posts and moderators. */
type FakeComment = {
  id: string
  parent: string
  text: string
  runAs: string
  distinguished: boolean
}
const comments: FakeComment[] = []
let commentFails = false
const flairs = new Map<string, {text: string; css: string}>()
const flairCalls: {op: 'set' | 'remove'; username: string; text?: string}[] = []
const textPosts: {title: string; text: string; subredditName: string}[] = []
let textPostFails = false
const mods = new Set<string>(['mod_mia'])

function patchPlatform(): () => void {
  const r1 = patch(realtime, {
    send: async (channel: string, msg: RealtimeMsg) => {
      if (realtimeFails) throw Error('realtime down')
      sent.push({channel, msg: JSON.parse(JSON.stringify(msg)) as RealtimeMsg})
    },
  })
  const r2 = patch(settings, {
    get: async (name: string) => settingValues.get(name),
  })
  const r3 = patch(reddit, {
    getModerators: (opts: {username?: string}) => ({
      all: async () =>
        [...mods]
          .filter(m => !opts.username || m === opts.username.toLowerCase())
          .map(username => ({username})),
    }),
    submitComment: async (opts: {id: string; text: string; runAs?: string}) => {
      if (commentFails) throw Error('reddit refused')
      const c: FakeComment = {
        id: `t1_c${comments.length + 1}`,
        parent: opts.id,
        text: opts.text,
        runAs: opts.runAs ?? 'APP',
        distinguished: false,
      }
      comments.push(c)
      return {
        id: c.id,
        url: `https://reddit.example/c/${c.id}`,
        distinguish: async (sticky?: boolean) => {
          c.distinguished = sticky === true
        },
      }
    },
    getCommentById: async (id: string) => {
      const c = comments.find(x => x.id === id)
      if (!c) throw Error(`comment ${id} not found`)
      return {
        id,
        removed: false,
        spam: false,
        locked: false,
        authorName: 'agora-app',
      }
    },
    getCurrentSubreddit: async () => ({
      getUserFlair: async (o: {usernames: string[]}) => ({
        users: o.usernames.map(u => ({
          user: u,
          flairText: flairs.get(u)?.text,
          flairCssClass: flairs.get(u)?.css,
        })),
      }),
    }),
    setUserFlair: async (o: {username: string; text: string}) => {
      flairCalls.push({op: 'set', username: o.username, text: o.text})
      flairs.set(o.username, {text: o.text, css: ''})
    },
    removeUserFlair: async (_sub: string, username: string) => {
      flairCalls.push({op: 'remove', username})
      flairs.delete(username)
    },
    submitPost: async (o: {
      title: string
      text: string
      subredditName: string
    }) => {
      if (textPostFails) throw Error('reddit refused the post')
      textPosts.push(o)
      const id = `t3_recap${textPosts.length}`
      return {id, permalink: `/r/testsub/comments/${id.slice(3)}/recap/`}
    },
  })
  return () => {
    r3()
    r2()
    r1()
  }
}

before(() => {
  restore.push(
    patchRedis(mem),
    patchReddit(fake),
    patchRedisExtras(),
    patchPlatform(),
    // Feature code computes expiries from Date.now() while the mock expires keys against
    // `clock`: pin Date.now to the same test clock so both agree (rollovers move it ahead).
    patch(Date, {now: () => clock}),
  )
  mem.now = () => clock
})

after(() => {
  for (const r of restore.reverse()) r()
})

beforeEach(() => {
  mem.reset()
  fake.reset()
  clock = T0
  sent.length = 0
  realtimeFails = false
  settingValues.clear()
  comments.length = 0
  commentFails = false
  flairs.clear()
  flairCalls.length = 0
  textPosts.length = 0
  textPostFails = false
})

// ------------------------------------------------------------------ helpers

type Who = {userId?: string; username?: string; postId?: string}

function inCtx<T>(who: Who, fn: () => Promise<T>): Promise<T> {
  return runWithContext(
    {
      appName: 'agora',
      subredditName: 'testsub',
      subredditId: 't5_test',
      postId: who.postId,
      userId: who.userId,
      username: who.username,
    } as unknown as Context,
    fn,
  )
}

const user = (id: string, postId = 't3_post1'): Who => ({
  userId: `t2_${id}`,
  username: id,
  postId,
})
const anon = (postId = 't3_post1'): Who => ({postId})

async function call<T>(
  path: string,
  method: 'GET' | 'POST',
  who: Who,
  opts: {
    body?: Record<string, unknown>
    query?: Record<string, string>
    postDay?: number
    currentDay?: number
  } = {},
): Promise<T> {
  const route = findRoute(path)
  assert.ok(route, `route ${path} registered`)
  assert.equal(route.method, method, `method of ${path}`)
  const currentDay = opts.currentDay ?? (await getCurrentDay())
  return inCtx(who, async () => {
    const out = await route.handler({
      method,
      path,
      body: opts.body ?? {},
      query: new URLSearchParams(opts.query ?? {}),
      userId: who.userId ?? null,
      username: who.username ?? null,
      postId: who.postId ?? null,
      subreddit: 'testsub',
      postDay: opts.postDay ?? currentDay,
      currentDay,
    })
    return out as T
  })
}

async function callErr(
  path: string,
  method: 'GET' | 'POST',
  who: Who,
  status: number,
  code: string,
  opts: Parameters<typeof call>[3] = {},
): Promise<FeatureError> {
  try {
    await call(path, method, who, opts)
  } catch (err) {
    assert.ok(err instanceof FeatureError, `FeatureError, got ${String(err)}`)
    assert.equal(err.status, status, err.message)
    assert.equal(err.code, code, err.message)
    assert.ok(err.message.length > 0)
    return err
  }
  assert.fail(`expected ${status} ${code} from ${path}`)
}

async function install(): Promise<void> {
  const out = await rollover(T0, {force: false})
  assert.equal(out.reason, 'initialised')
}

/** Rolls to the next day (each rollover ~24h after the previous one). */
async function nextDay(): Promise<void> {
  const day = await getCurrentDay()
  clock = T1 + (day - 1) * dayMs
  const out = await rollover(clock, {force: false})
  assert.equal(out.rolled, true, `rolled from day ${day}`)
}

/** 25 answers: enough for a real (non-seeded) board. */
const ANSWERS: string[] = [
  ...Array<string>(10).fill('Phone'),
  ...Array<string>(6).fill('keys'),
  ...Array<string>(4).fill('Wallet'),
  ...Array<string>(3).fill('Sunglasses'),
  ...Array<string>(2).fill('Umbrella'),
]

async function answerAll(day: number, prefix = 'u'): Promise<void> {
  for (const [i, a] of ANSWERS.entries()) {
    const out = await submitAnswer(day, `t2_${prefix}${i}`, a, clock)
    assert.equal(out.ok, true, `answer ${i} accepted`)
  }
}

const noStreak: StreakView = {current: 0, best: 0, playedToday: false}

async function stateCtx(
  postDay: number,
  who: Who,
  streak: StreakView = noStreak,
): Promise<StateCtx> {
  const currentDay = await getCurrentDay()
  return {
    postDay,
    currentDay,
    userId: who.userId ?? null,
    username: who.username ?? null,
    subreddit: 'testsub',
    board: await getBoard(postDay - 1),
    guess: null,
    streak,
    meta: await getDayMeta(postDay),
    currentMeta: await getDayMeta(currentDay),
    isMod: async () => false,
  }
}

async function stateExtras(
  postDay: number,
  who: Who,
  streak?: StreakView,
): Promise<Record<string, Json>> {
  const c = await stateCtx(postDay, who, streak)
  return inCtx(who, () => runStateExtras(c))
}

async function finishCtx(
  postDay: number,
  who: Who,
  streak: StreakView,
  view?: GuessView,
): Promise<FinishCtx> {
  const board = await getBoard(postDay - 1)
  assert.ok(board, `board for post ${postDay}`)
  return {
    postDay,
    currentDay: await getCurrentDay(),
    userId: who.userId ?? '',
    username: who.username ?? null,
    board,
    view: view ?? wonView(board),
    score: 80,
    streak,
  }
}

/** A won view: every tile found. */
function wonView(board: StoredBoard): GuessView {
  const v = toGuessView(board, null)
  return {
    ...v,
    status: 'won',
    tiles: v.tiles.map(t => ({...t, found: true})),
    history: v.tiles.map(() => 'hit' as const),
  }
}

async function finish(
  postDay: number,
  who: Who,
  streak: StreakView,
  view?: GuessView,
): Promise<Record<string, Json>> {
  const c = await finishCtx(postDay, who, streak, view)
  return inCtx(who, () => runFinish(c))
}

// ================================================================== realtime

describe('realtime', () => {
  test('answers publish live counts on the post channel, coalesced per burst', async () => {
    await install()
    await inCtx(user('ann'), () =>
      runAnswerAccepted({
        postDay: 1,
        userId: 't2_ann',
        username: 'ann',
        clean: 'Phone',
        answerCount: 1,
      }),
    )
    assert.equal(sent.length, 1)
    const first = sent[0]
    assert.ok(first)
    assert.equal(first.channel, realtimeChannel(1))
    assert.match(first.channel, /^[A-Za-z0-9_]+$/)
    assert.equal(first.msg.t, 'answer')
    assert.equal(first.msg.counts.answersLastHour, 1)
    assert.equal(first.msg.counts.finishes, 0)

    // A second answer inside the coalescing window is counted but not broadcast.
    await inCtx(user('bob'), () =>
      runAnswerAccepted({
        postDay: 1,
        userId: 't2_bob',
        username: 'bob',
        clean: 'Keys',
        answerCount: 2,
      }),
    )
    assert.equal(sent.length, 1)

    // Once the window passes, the next answer broadcasts the up-to-date count.
    clock += 5_000
    await inCtx(user('cy'), () =>
      runAnswerAccepted({
        postDay: 1,
        userId: 't2_cy',
        username: 'cy',
        clean: 'Wallet',
        answerCount: 3,
      }),
    )
    assert.equal(sent.length, 2)
    assert.equal(sent[1]?.msg.counts.answersLastHour, 3)
  })

  test('a real submitted answer reaches the channel through the core answer path', async () => {
    await install()
    const out = await submitAnswer(1, 't2_dee', 'Phone', clock, 'dee')
    assert.equal(out.ok, true)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.msg.t, 'answer')
  })

  test('finish message carries the username and score shape, never the user id', async () => {
    await install()
    const out = await finish(1, user('olive_owl'), {
      current: 1,
      best: 1,
      playedToday: true,
    })
    // The hook only broadcasts (no finish payload of its own).
    assert.equal(out.realtime, undefined)
    const msgs = sent.filter(s => s.msg.t === 'finish')
    assert.equal(msgs.length, 1)
    const m = msgs[0]?.msg
    assert.ok(m && m.t === 'finish')
    assert.equal(m.who, 'olive_owl')
    assert.equal(m.status, 'won')
    assert.equal(m.found, m.tiles)
    assert.equal(m.seeded, true)
    assert.equal(m.counts.finishesLastHour, 1)
    assert.ok(!JSON.stringify(m).includes('t2_olive_owl'), 'no user id leaked')

    // The viewer's own token matches `self`, so their client can skip their own finish.
    const extras = await stateExtras(1, user('olive_owl'))
    const rt = extras.realtime as unknown as RealtimeState
    assert.equal(rt.me, m.self)
    assert.equal(rt.channel, realtimeChannel(1))
    assert.equal(rt.signedIn, true)
    // Another viewer gets a different token.
    const other = (await stateExtras(1, user('zed'))).realtime as unknown as
      | RealtimeState
      | undefined
    assert.ok(other)
    assert.notEqual(other.me, m.self)
    // Logged out: no token.
    const lo = (await stateExtras(1, anon())).realtime as unknown as
      | RealtimeState
      | undefined
    assert.equal(lo?.me, null)
    assert.equal(lo?.signedIn, false)
  })

  test('players who hide from the feed finish anonymously', async () => {
    await install()
    await callErr(
      RealtimeEndpoint.Privacy,
      'POST',
      anon(),
      401,
      'login_required',
      {
        body: {hidden: true},
      },
    )
    await callErr(RealtimeEndpoint.Privacy, 'POST', user('shy'), 400, 'empty', {
      body: {hidden: 'yes'},
    })
    const rsp = await call<{hidden: boolean}>(
      RealtimeEndpoint.Privacy,
      'POST',
      user('shy'),
      {body: {hidden: true}},
    )
    assert.deepEqual(rsp, {hidden: true})
    await finish(1, user('shy'), {current: 1, best: 1, playedToday: true})
    const m = sent.find(s => s.msg.t === 'finish')?.msg
    assert.ok(m && m.t === 'finish')
    assert.equal(m.who, null)
    // Showing the name again works.
    await call(RealtimeEndpoint.Privacy, 'POST', user('shy'), {
      body: {hidden: false},
    })
    const st = (await stateExtras(1, user('shy'))).realtime as unknown as
      | RealtimeState
      | undefined
    assert.equal(st?.hidden, false)
  })

  test('a realtime outage never breaks finishing or the other finish hooks', async () => {
    await install()
    realtimeFails = true
    const out = await finish(1, user('ann'), {
      current: 1,
      best: 1,
      playedToday: true,
    })
    assert.equal(sent.length, 0)
    // The hook still recorded the finish before the send failed.
    assert.equal(mem.zScore('agora:f:realtime:day:1:fin', 't2_ann'), clock)
    assert.ok('flair' in out, 'other finish hooks still ran')
  })

  test('ping: heartbeat counts presence and is rate limited; logged-out pings are read-only', async () => {
    await install()
    const a = await call<{counts: {here: number | null}}>(
      RealtimeEndpoint.Ping,
      'POST',
      user('ann'),
    )
    assert.equal(a.counts.here, 1)
    await callErr(
      RealtimeEndpoint.Ping,
      'POST',
      user('ann'),
      429,
      'rate_limited',
    )
    const b = await call<{counts: {here: number | null}}>(
      RealtimeEndpoint.Ping,
      'POST',
      anon(),
    )
    assert.equal(b.counts.here, 1, 'anonymous ping is not counted as presence')
    assert.equal(sent.length, 0, 'pings never broadcast')
  })
})

// ================================================================== community prompts

describe('community-prompts', () => {
  const Q1 = 'What snack do you always buy at the cinema?'
  const Q2 = 'Name something you always forget to pack'
  const Q3 = 'Which app do you open first every morning?'

  const submit = (who: Who, text: unknown, currentDay?: number) =>
    call<PromptSubmitRsp>(CommunityPromptsEndpoint.Submit, 'POST', who, {
      body: {text},
      ...(currentDay !== undefined ? {currentDay} : {}),
    })
  const list = (who: Who, sort: 'top' | 'new' = 'top') =>
    call<PromptListRsp>(CommunityPromptsEndpoint.List, 'GET', who, {
      query: {sort},
    })
  const vote = (who: Who, id: string) =>
    call<PromptVoteRsp>(CommunityPromptsEndpoint.Vote, 'POST', who, {
      body: {id},
    })

  test('submissions are validated and filtered', async () => {
    await install()
    const P = CommunityPromptsEndpoint.Submit
    await callErr(P, 'POST', anon(), 401, 'login_required', {body: {text: Q1}})
    // Every attempt counts toward the 5-per-minute limit, so rejections are spread over users.
    await callErr(P, 'POST', user('ann'), 400, 'empty', {body: {text: 42}})
    await callErr(P, 'POST', user('ann'), 400, 'empty', {body: {text: '   '}})
    await callErr(P, 'POST', user('r1'), 400, 'too_long', {
      body: {text: `Name ${'very '.repeat(20)}long things?`},
    })
    // Shape: needs a question mark or an imperative, ≥ 3 words, ≥ 10 chars.
    await callErr(P, 'POST', user('r1'), 400, 'empty', {
      body: {text: 'My favourite snack is popcorn'},
    })
    await callErr(P, 'POST', user('r1'), 400, 'empty', {
      body: {text: 'Why?'},
    })
    await callErr(P, 'POST', user('r2'), 400, 'blocked', {
      body: {text: `What is the best ${PROFANE} snack?`},
    })
    // A question already in the seed rotation is refused.
    const seed = prompts.prompts[3]?.prompt
    assert.ok(seed)
    await callErr(P, 'POST', user('r2'), 409, 'already_answered', {
      body: {text: seed},
    })
    // Rejections never used up the daily slot.
    const ok = await submit(user('ann'), `  ${Q1}  `)
    assert.equal(ok.suggestion.text, Q1)
    assert.equal(ok.suggestion.author, 'ann')
    assert.equal(ok.suggestion.mine, true)
    assert.equal(ok.suggestion.status, 'open')
    // Imperatives are accepted too.
    const imp = await submit(user('bob'), Q2)
    assert.equal(imp.suggestion.text, Q2)
  })

  test('submit attempts are rate limited per user per minute', async () => {
    await install()
    const P = CommunityPromptsEndpoint.Submit
    for (let i = 0; i < 5; i++) {
      await callErr(P, 'POST', user('spam'), 400, 'empty', {
        body: {text: 'Why?'},
      })
    }
    await callErr(P, 'POST', user('spam'), 429, 'rate_limited', {
      body: {text: Q1},
    })
    // Other users are unaffected; the same user may try again a minute later.
    assert.equal((await submit(user('calm'), Q2)).suggestion.text, Q2)
    clock += 61_000
    assert.equal((await submit(user('spam'), Q1)).suggestion.text, Q1)
  })

  test('one suggestion per user per game day; duplicates and withdraw', async () => {
    await install()
    const first = await submit(user('ann'), Q1)
    await callErr(
      CommunityPromptsEndpoint.Submit,
      'POST',
      user('ann'),
      409,
      'already_answered',
      {body: {text: Q2}},
    )
    // Same question (case/punctuation-insensitive) from someone else is a duplicate.
    await callErr(
      CommunityPromptsEndpoint.Submit,
      'POST',
      user('bob'),
      409,
      'already_answered',
      {body: {text: Q1.toUpperCase().replace('?', ' ?')}},
    )
    // Bob still has his slot.
    await submit(user('bob'), Q3)

    // Withdrawing an un-voted suggestion gives the slot back.
    const w = await call<PromptWithdrawRsp>(
      CommunityPromptsEndpoint.Withdraw,
      'POST',
      user('ann'),
      {body: {id: first.suggestion.id}},
    )
    assert.deepEqual(w, {id: first.suggestion.id, removed: true})
    const again = await submit(user('ann'), Q2)
    assert.equal(again.suggestion.text, Q2)

    // Next game day: a fresh slot.
    const tomorrow = await submit(
      user('ann'),
      'Pick the best topping for pizza night',
      2,
    )
    assert.equal(tomorrow.suggestion.status, 'open')

    const me = (await list(user('ann'))).me
    assert.equal(me.loggedIn, true)
    assert.equal(me.canSubmit, false)
    assert.equal(me.todays?.text, Q2)
    const loggedOut = (await list(anon())).me
    assert.deepEqual(
      {loggedIn: loggedOut.loggedIn, canSubmit: loggedOut.canSubmit},
      {loggedIn: false, canSubmit: false},
    )
  })

  test('votes: one per user, toggle, not on your own, sorted by votes', async () => {
    await install()
    const a = await submit(user('ann'), Q1)
    const b = await submit(user('bob'), Q2)
    const idA = a.suggestion.id
    const idB = b.suggestion.id

    await callErr(
      CommunityPromptsEndpoint.Vote,
      'POST',
      user('ann'),
      400,
      'blocked',
      {body: {id: idA}},
    )
    await callErr(
      CommunityPromptsEndpoint.Vote,
      'POST',
      user('ann'),
      400,
      'not_found',
      {body: {id: 'x; DEL *'}},
    )
    await callErr(
      CommunityPromptsEndpoint.Vote,
      'POST',
      anon(),
      401,
      'login_required',
      {
        body: {id: idB},
      },
    )

    assert.deepEqual(await vote(user('cy'), idB), {
      id: idB,
      votes: 1,
      voted: true,
    })
    assert.deepEqual(await vote(user('dee'), idB), {
      id: idB,
      votes: 2,
      voted: true,
    })
    // Toggle off and on again: never more than one vote per user.
    assert.deepEqual(await vote(user('cy'), idB), {
      id: idB,
      votes: 1,
      voted: false,
    })
    assert.deepEqual(await vote(user('cy'), idB), {
      id: idB,
      votes: 2,
      voted: true,
    })
    await vote(user('cy'), idA)

    const top = await list(user('cy'), 'top')
    assert.deepEqual(
      top.items.map(i => [i.text, i.votes, i.voted]),
      [
        [Q2, 2, true],
        [Q1, 1, true],
      ],
    )
    assert.equal(top.total, 2)
    const fresh = await list(user('ann'), 'new')
    assert.deepEqual(
      fresh.items.map(i => [i.text, i.voted, i.mine]),
      [
        [Q2, false, false],
        [Q1, false, true],
      ],
    )
  })

  test('mod approval queues the prompt and credits its author on the day it is asked', async () => {
    await install()
    const s = await submit(user('ann'), Q1)
    await vote(user('bob'), s.suggestion.id)

    // Only moderators (re-checked on the server).
    await callErr(
      CommunityPromptsEndpoint.Approve,
      'POST',
      user('bob'),
      403,
      'blocked',
      {body: {id: s.suggestion.id}},
    )
    await callErr(
      CommunityPromptsEndpoint.Approve,
      'POST',
      anon(),
      401,
      'login_required',
      {
        body: {id: s.suggestion.id},
      },
    )
    assert.equal(mem.zCard(K.promptQueue), 0)

    const ap = await call<PromptApproveRsp>(
      CommunityPromptsEndpoint.Approve,
      'POST',
      user('mod_mia'),
      {body: {id: s.suggestion.id}},
    )
    assert.deepEqual(ap, {id: s.suggestion.id, position: 1, text: Q1})
    assert.notEqual(mem.zScore(K.promptQueue, Q1), undefined)
    await callErr(
      CommunityPromptsEndpoint.Approve,
      'POST',
      user('mod_mia'),
      409,
      'closed',
      {body: {id: s.suggestion.id}},
    )
    // Approved suggestions leave the open list, keep their votes and can't be voted on.
    const l = await list(user('mod_mia'))
    assert.equal(l.items.length, 0)
    assert.equal(l.me.isMod, true)
    assert.deepEqual(
      l.approved.map(x => [x.text, x.votes, x.queued, x.status]),
      [[Q1, 1, true, 'approved']],
    )
    await callErr(
      CommunityPromptsEndpoint.Vote,
      'POST',
      user('cy'),
      409,
      'closed',
      {
        body: {id: s.suggestion.id},
      },
    )

    // Next rollover asks the queued question and the ask card credits the author.
    await nextDay()
    const meta = await getDayMeta(2)
    assert.equal(meta?.prompt, Q1)
    assert.equal(meta?.promptId, '')
    assert.equal(mem.zCard(K.promptQueue), 0)
    const ex = (await stateExtras(2, user('bob')))[
      'community-prompts'
    ] as unknown as CommunityPromptsExtras | undefined
    assert.ok(ex)
    assert.deepEqual(ex.ask, {day: 2, prompt: Q1, author: 'ann'})
    assert.equal(ex.board, null)
    const asked = await list(user('ann'))
    assert.equal(asked.approved[0]?.askedDay, 2)
    assert.equal(asked.approved[0]?.queued, false)

    // A seed day carries no credit.
    const day1 = (await stateExtras(1, user('bob')))[
      'community-prompts'
    ] as unknown as CommunityPromptsExtras | undefined
    assert.equal(day1?.ask, null)
  })

  test('mod removal unqueues an approved prompt and blocks resubmitting it', async () => {
    await install()
    const s = await submit(user('ann'), Q1)
    const open = await submit(user('bob'), Q2)
    await call(CommunityPromptsEndpoint.Approve, 'POST', user('mod_mia'), {
      body: {id: s.suggestion.id},
    })
    await callErr(
      CommunityPromptsEndpoint.Remove,
      'POST',
      user('cy'),
      403,
      'blocked',
      {body: {id: s.suggestion.id}},
    )
    const rm = await call<PromptRemoveRsp>(
      CommunityPromptsEndpoint.Remove,
      'POST',
      user('mod_mia'),
      {body: {id: s.suggestion.id}},
    )
    assert.deepEqual(rm, {id: s.suggestion.id, removed: true, unqueued: true})
    assert.equal(mem.zScore(K.promptQueue, Q1), undefined)
    const rmOpen = await call<PromptRemoveRsp>(
      CommunityPromptsEndpoint.Remove,
      'POST',
      user('mod_mia'),
      {body: {id: open.suggestion.id}},
    )
    assert.equal(rmOpen.removed, true)
    const l = await list(user('cy'))
    assert.equal(l.items.length, 0)
    assert.equal(l.approved.length, 0)
    await callErr(
      CommunityPromptsEndpoint.Submit,
      'POST',
      user('cy'),
      400,
      'blocked',
      {body: {text: Q1}},
    )
    // Next day asks a seed question, with no credit.
    await nextDay()
    assert.notEqual((await getDayMeta(2))?.promptId, '')
  })

  test('custom blocklist hides suggestions and blocks approval', async () => {
    await install()
    const s = await submit(user('ann'), 'What is the best pineapple dessert?')
    await submit(user('bob'), Q2)
    await saveBlocklist(['pineapple'])
    const l = await list(user('cy'))
    assert.deepEqual(
      l.items.map(i => i.text),
      [Q2],
    )
    await callErr(
      CommunityPromptsEndpoint.Approve,
      'POST',
      user('mod_mia'),
      400,
      'blocked',
      {body: {id: s.suggestion.id}},
    )
    assert.equal(mem.zCard(K.promptQueue), 0)
  })
})

// ================================================================== reddit comments

describe('reddit-comments', () => {
  test('rollover posts a distinguished, pinned results comment on the new post (once)', async () => {
    await install()
    // Players finished day 1's (seeded prologue) board.
    await recordFinish(1, 't2_ann', 'ann', 90, 1)
    await recordFinish(1, 't2_bob', 'b_o*b', 60, 1)
    await nextDay()

    const app = comments.filter(c => c.runAs === 'APP')
    assert.equal(app.length, 1)
    const c = app[0]
    assert.ok(c)
    assert.equal(c.parent, 't3_post2')
    assert.equal(c.distinguished, true, 'distinguished + stickied')
    assert.match(c.text, /Day 1 results/)
    assert.match(c.text, /seeded board/)
    // Top labels are spoiler-tagged with their real shares.
    const board0 = await getBoard(0)
    const top = board0?.tiles[0]
    assert.ok(top)
    assert.ok(c.text.includes(`>!${mdEscape(top.label)}!< | ${top.share}%`))
    // Top players, usernames escaped.
    assert.match(c.text, /2 players finished/)
    assert.ok(c.text.includes('ann (90 pts)'))
    assert.ok(c.text.includes('b\\_o\\*b (60 pts)'))

    // State loads of today's post never post a second results comment.
    const ex = (await stateExtras(2, user('ann')))[
      'reddit-comments'
    ] as unknown as RedditCommentsPayload | undefined
    assert.ok(ex)
    assert.equal(ex.pinned, true)
    assert.equal(ex.threaded, true)
    assert.equal(comments.filter(x => x.runAs === 'APP').length, 1)
  })

  test('results comment setting off: no comment at rollover, nor lazily', async () => {
    settingValues.set('redditCommentsResults', false)
    await install()
    await nextDay()
    await stateExtras(2, user('ann'))
    assert.equal(comments.length, 0)
  })

  test('a failed rollover comment is retried on a later state load', async () => {
    await install()
    commentFails = true
    await nextDay()
    assert.equal(comments.length, 0)
    commentFails = false
    const ex = (await stateExtras(2, user('ann')))[
      'reddit-comments'
    ] as unknown as RedditCommentsPayload | undefined
    assert.equal(comments.length, 1)
    assert.equal(comments[0]?.parent, 't3_post2')
    assert.equal(ex?.pinned, true)
  })

  test('mdEscape neutralises markdown in user-derived text', () => {
    assert.equal(
      mdEscape('**bold** [x](y)\n# h'),
      '\\*\\*bold\\*\\* \\[x\\]\\(y\\) \\# h',
    )
  })

  async function loseGame(postDay: number, userId: string): Promise<void> {
    for (const g of ['zzqx', 'qqzv', 'xxjw', 'wwvq']) {
      const r = await makeGuess(postDay, userId, g, clock)
      if ('error' in r) break
    }
  }

  test('"Post my result": as the user, as a reply in the pinned thread, once per post', async () => {
    await install()
    await nextDay()
    const who = user('ann', 't3_post2')
    const S = RedditCommentsEndpoint.Share
    await callErr(S, 'POST', anon('t3_post2'), 401, 'login_required')
    await callErr(S, 'POST', {...who, postId: undefined}, 404, 'not_found')
    // Not finished yet.
    await callErr(S, 'POST', who, 409, 'game_over')
    await loseGame(2, 't2_ann')
    // Message checks happen before anything is posted.
    await callErr(S, 'POST', who, 400, 'blocked', {
      body: {message: `what the ${PROFANE}`},
    })
    await callErr(S, 'POST', who, 400, 'empty', {body: {message: 7}})

    const before = comments.length
    const r = await call<RedditCommentsShareRsp>(S, 'POST', who)
    assert.equal(r.already, false)
    assert.equal(comments.length, before + 1)
    const mine = comments.at(-1)
    assert.ok(mine)
    assert.equal(mine.runAs, 'USER')
    const pinned = comments.find(c => c.runAs === 'APP')
    assert.ok(pinned)
    assert.equal(
      mine.parent,
      pinned.id,
      'score-only result replies in the pinned thread',
    )
    assert.equal(r.shared.asReply, true)
    assert.match(mine.text, /Agora r\/testsub · Day 2/)
    assert.match(mine.text, /🟥/)
    // Server-built text: the user id never appears.
    assert.ok(!mine.text.includes('t2_ann'))

    // Second press: answered from the record, nothing new posted.
    const again = await call<RedditCommentsShareRsp>(S, 'POST', who)
    assert.equal(again.already, true)
    assert.equal(comments.length, before + 1)
  })

  test('"Post my result" with a message goes top level; colour-blind grid; setting off refuses', async () => {
    await install()
    await nextDay()
    const S = RedditCommentsEndpoint.Share
    const bob = user('bob', 't3_post2')
    await loseGame(2, 't2_bob')
    const r = await call<RedditCommentsShareRsp>(S, 'POST', bob, {
      body: {message: 'GG *all*', colorblind: true},
    })
    const c = comments.at(-1)
    assert.ok(c)
    assert.equal(c.parent, 't3_post2')
    assert.equal(r.shared.asReply, false)
    assert.ok(c.text.endsWith('GG \\*all\\*'))
    assert.match(c.text, /🟧/)
    assert.doesNotMatch(c.text, /🟥/)

    settingValues.set('redditCommentsPlayerShare', false)
    const cy = user('cy', 't3_post2')
    await loseGame(2, 't2_cy')
    await callErr(S, 'POST', cy, 409, 'closed')
    const st = await call<RedditCommentsPayload>(
      RedditCommentsEndpoint.Status,
      'GET',
      cy,
    )
    assert.equal(st.enabled, false)
    assert.ok(st.preview?.includes('Day 2'))
  })

  test('Reddit refusing the user comment is reported and can be retried', async () => {
    await install()
    await nextDay()
    const S = RedditCommentsEndpoint.Share
    const who = user('dee', 't3_post2')
    await loseGame(2, 't2_dee')
    commentFails = true
    await callErr(S, 'POST', who, 502, 'server')
    commentFails = false
    const r = await call<RedditCommentsShareRsp>(S, 'POST', who)
    assert.equal(r.already, false)
  })
})

// ================================================================== flair

describe('flair', () => {
  const streak = (n: number): StreakView => ({
    current: n,
    best: n,
    playedToday: true,
  })
  const flairOf = (out: Record<string, Json>) =>
    out.flair as unknown as
      | (FlairState & {award: FlairAward | null})
      | undefined

  test('setting off: a milestone is recorded but no flair is ever written', async () => {
    await install()
    const out = flairOf(await finish(1, user('ann'), streak(3)))
    assert.ok(out)
    assert.equal(out.enabled, false)
    assert.equal(out.award?.milestone, 3)
    assert.equal(out.award?.applied, false)
    assert.equal(out.award?.skipped, 'disabled')
    assert.equal(flairCalls.length, 0)
  })

  test('setting on: milestones set our flair and upgrade only our own flair', async () => {
    settingValues.set('flairRewards', true)
    await install()
    const ann = user('ann')
    const out = flairOf(await finish(1, ann, streak(3)))
    assert.equal(out?.award?.applied, true)
    assert.deepEqual(flairs.get('ann'), {text: streakFlairText(3), css: ''})
    assert.equal(out?.me?.ourFlair, streakFlairText(3))

    // Not a new milestone: nothing written again.
    await finish(1, ann, streak(4))
    assert.equal(flairCalls.length, 1)

    // Day 7 replaces our 3-day flair.
    const out7 = flairOf(await finish(1, ann, streak(7)))
    assert.equal(out7?.award?.milestone, 7)
    assert.equal(out7?.award?.applied, true)
    assert.equal(flairs.get('ann')?.text, streakFlairText(7))

    // The player then picks their own flair: never overwritten by later milestones.
    flairs.set('ann', {text: 'Cat person', css: ''})
    const out14 = flairOf(await finish(1, ann, streak(14)))
    assert.equal(out14?.award?.applied, false)
    assert.equal(out14?.award?.skipped, 'custom')
    assert.equal(flairs.get('ann')?.text, 'Cat person')
    assert.equal(out14?.me?.customFlair, true)
    assert.equal(flairCalls.filter(c => c.op === 'set').length, 2)
  })

  test('an existing custom flair (text or css) is never replaced', async () => {
    settingValues.set('flairRewards', true)
    await install()
    flairs.set('bob', {text: 'Moderator emeritus', css: ''})
    flairs.set('cy', {text: '', css: 'gold-star'})
    const b = flairOf(await finish(1, user('bob'), streak(3)))
    const c = flairOf(await finish(1, user('cy'), streak(3)))
    assert.equal(b?.award?.skipped, 'custom')
    assert.equal(c?.award?.skipped, 'custom')
    assert.equal(flairCalls.length, 0)
    assert.equal(flairs.get('bob')?.text, 'Moderator emeritus')
  })

  test('older posts never award streak flair; opted-out players are skipped', async () => {
    settingValues.set('flairRewards', true)
    await install()
    await nextDay()
    // Finishing day 1's post while day 2 is live: streak flair is not handed out.
    const old = flairOf(await finish(1, user('ann'), streak(3)))
    assert.equal(old?.award, null)
    assert.equal(flairCalls.length, 0)

    const r = await call<{me: {optedOut: boolean}}>(
      'api/f/flair/prefs',
      'POST',
      user('bob'),
      {body: {optOut: true}},
    )
    assert.equal(r.me.optedOut, true)
    const out = flairOf(await finish(2, user('bob'), streak(3)))
    assert.equal(out?.award?.skipped, 'opted-out')
    assert.equal(flairCalls.length, 0)
  })

  test('turning the setting off takes back only flairs that are still ours', async () => {
    settingValues.set('flairRewards', true)
    await install()
    await finish(1, user('ann'), streak(3))
    await finish(1, user('bob'), streak(3))
    flairs.set('bob', {text: 'My own words', css: ''})
    assert.equal(flairCalls.length, 2)

    settingValues.set('flairRewards', false)
    await finish(1, user('ann'), streak(4))
    await finish(1, user('bob'), streak(4))
    assert.equal(flairs.has('ann'), false, "ann's Agora flair removed")
    assert.equal(
      flairs.get('bob')?.text,
      'My own words',
      "bob's flair untouched",
    )
    assert.deepEqual(
      flairCalls.filter(c => c.op === 'remove').map(c => c.username),
      ['ann'],
    )
  })

  test('Citizen of the Week: weekly pick, banner, flair only when enabled', async () => {
    settingValues.set('flairRewards', true)
    await install()
    await recordFinish(1, 't2_ann', 'ann', 70, 1)
    await recordFinish(1, 't2_bob', 'bob', 90, 1)
    await nextDay()
    await recordFinish(2, 't2_ann', 'ann', 60, 2)
    await nextDay()
    await call('internal/f/flair/citizen-weekly', 'POST', {})
    const st = flairOf(await stateExtras(3, user('ann')))
    assert.ok(st?.citizen)
    assert.equal(st.citizen.username, 'ann')
    assert.equal(st.citizen.score, 130)
    assert.equal(st.citizen.games, 2)
    assert.equal(st.citizen.isYou, true)
    assert.deepEqual(
      st.citizen.podium.map(p => [p.username, p.score]),
      [
        ['ann', 130],
        ['bob', 90],
      ],
    )
    assert.equal(flairs.get('ann')?.text, CITIZEN_FLAIR_TEXT)
    // Idempotent per week: a second run the same day changes nothing.
    await call('internal/f/flair/citizen-weekly', 'POST', {})
    assert.equal(flairCalls.length, 1)
  })
})

// ================================================================== weekly recap

describe('weekly-recap', () => {
  const runScheduler = () =>
    call('internal/f/weekly-recap/scheduler', 'POST', {})
  type Toast = {showToast: {text: string}; navigateTo?: string}

  /** Day 1 gets real answers; afterwards days roll until `days` is current. */
  async function setupWeek(days: number): Promise<void> {
    await install()
    await answerAll(1)
    while ((await getCurrentDay()) < days) await nextDay()
  }

  test('posts one recap per week, idempotent across scheduler and mod menu', async () => {
    await setupWeek(3)
    await runScheduler()
    assert.equal(textPosts.length, 1)
    const p = textPosts[0]
    assert.ok(p)
    assert.equal(p.subredditName, 'testsub')
    assert.match(p.title, /testsub/)
    assert.ok(p.text.includes(prompts.prompts[0]?.prompt ?? '?'))
    assert.match(p.text, /Phone/)

    // Scheduler retry and a mod pressing the menu item: no second post.
    await runScheduler()
    const menu = await call<Toast>(
      'internal/f/weekly-recap/menu-post',
      'POST',
      user('mod_mia'),
    )
    assert.equal(textPosts.length, 1)
    assert.match(menu.showToast.text, /already posted/)
    assert.match(
      menu.navigateTo ?? '',
      /^https:\/\/www\.reddit\.com\/r\/testsub\/comments\//,
    )

    // The latest post is exposed to clients.
    const ex = (await stateExtras(3, user('ann')))['weekly-recap'] as unknown as
      | {latestPost: {fromDay: number; toDay: number} | null}
      | undefined
    assert.deepEqual(
      {from: ex?.latestPost?.fromDay, to: ex?.latestPost?.toDay},
      {from: 1, to: 1},
    )
  })

  test('concurrent runs post once', async () => {
    await setupWeek(3)
    await Promise.all([runScheduler(), runScheduler(), runScheduler()])
    assert.equal(textPosts.length, 1)
  })

  test('setting off: the scheduler does nothing, the mod menu still can post', async () => {
    settingValues.set('weeklyRecapPosts', false)
    await setupWeek(3)
    await runScheduler()
    assert.equal(textPosts.length, 0)
    const denied = await call<Toast>(
      'internal/f/weekly-recap/menu-post',
      'POST',
      user('bob'),
    )
    assert.match(denied.showToast.text, /Only moderators/)
    assert.equal(textPosts.length, 0)
    const ok = await call<Toast>(
      'internal/f/weekly-recap/menu-post',
      'POST',
      user('mod_mia'),
    )
    assert.match(ok.showToast.text, /Posted the recap/)
    assert.equal(textPosts.length, 1)
  })

  test('seeded-only weeks and too-early installs post nothing', async () => {
    await install()
    await runScheduler()
    assert.equal(textPosts.length, 0)
    await nextDay()
    await nextDay()
    // Board 1 had no real answers: seeded, nothing to recap.
    await runScheduler()
    assert.equal(textPosts.length, 0)
  })

  test('a failed submit releases the claim so the next run posts', async () => {
    await setupWeek(3)
    textPostFails = true
    await runScheduler()
    assert.equal(textPosts.length, 0)
    textPostFails = false
    await runScheduler()
    assert.equal(textPosts.length, 1)
  })

  test('next week posts again once enough new days have passed', async () => {
    await setupWeek(3)
    await runScheduler()
    assert.equal(textPosts.length, 1)
    // Day 3 also gets real answers, then roll on a week.
    await answerAll(3, 'w')
    while ((await getCurrentDay()) < 8) await nextDay()
    await runScheduler()
    assert.equal(textPosts.length, 1, 'only 5 days later: still the same week')
    await nextDay()
    await runScheduler()
    assert.equal(textPosts.length, 2)
  })

  test('isoWeekKey follows ISO-8601 weeks', () => {
    assert.equal(isoWeekKey(Date.UTC(2026, 11, 6, 1)), '2026-W49')
    assert.equal(isoWeekKey(Date.UTC(2027, 0, 1)), '2026-W53')
    assert.equal(isoWeekKey(Date.UTC(2026, 0, 1)), '2026-W01')
  })
})

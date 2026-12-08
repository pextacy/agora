// HTTP router: every Endpoint in shared/api.ts is dispatched from route().
import {once} from 'node:events'
import type {IncomingMessage, ServerResponse} from 'node:http'
import {context, redis} from '@devvit/web/server'
import type {
  MenuItemRequest,
  PartialJsonValue,
  TriggerResponse,
  UiResponse,
} from '@devvit/web/shared'
import {getYourAnswer, rollover} from '../schedule/rollover.ts'
import {
  type AnswerReq,
  type AnswerRsp,
  Endpoint,
  EndpointMethod,
  type ErrorCode,
  type ErrorRsp,
  type GuessReq,
  type GuessRsp,
  type LeaderboardRsp,
  type StateRsp,
  type StreakView,
  type WithdrawAnswerRsp,
} from '../shared/api.ts'
import {
  getAnswerCount,
  getMyAnswer,
  submitAnswer,
  withdrawAnswer,
} from './answers.ts'
import {getBoard} from './board.ts'
import {finishGame} from './finish.ts'
import './features/index.ts'
import {limits} from './config.ts'
import {
  createDailyPost,
  type DayMeta,
  ensureInitialised,
  getCurrentDay,
  getDayForPost,
  getDayMeta,
  nextRolloverAt,
} from './days.ts'
import {getHouseRules} from './features/subreddit-settings.ts'
import {postUrl} from './features/util.ts'
import {makeGuess, settleStoredGuess, toGuessView} from './guess.ts'
import {
  FeatureError,
  type FeatureRouteHandler,
  findRoute,
  runGuessExtras,
  runStateExtras,
} from './hooks.ts'
import {K} from './keys.ts'
import {
  onFormQueuePrompt,
  onFormRemoveTile,
  onFormReview,
  onFormRollover,
  onMenuNewPost,
  onMenuQueuePrompt,
  onMenuRemoveTile,
  onMenuReview,
  onMenuRolloverNow,
} from './mod.ts'
import {isModerator} from './perm.ts'
import {getLeaderboard, getStreak} from './scores.ts'

type AnyRsp =
  | StateRsp
  | GuessRsp
  | AnswerRsp
  | WithdrawAnswerRsp
  | LeaderboardRsp
  | UiResponse
  | TriggerResponse
  | ErrorRsp

type Json = Record<string, unknown>

const notFound: ErrorRsp = {error: 'not found', status: 404, code: 'not_found'}

/** Largest request body read (bigger ones get 413 before any parsing). */
const maxBodyBytes = 16 * 1024
/** A day's missing post is retried by the scheduler in this window after it opened. */
const postRetryAfterMs = 10 * 60_000
const postRetryUntilMs = 3 * 60 * 60_000

class BodyTooLargeError extends Error {}

export async function onReq(
  reqMsg: IncomingMessage,
  rspMsg: ServerResponse,
): Promise<void> {
  try {
    await route(reqMsg, rspMsg)
  } catch (err) {
    if (err instanceof BodyTooLargeError && !rspMsg.headersSent) {
      rspMsg.setHeader('Connection', 'close')
      writeJson<ErrorRsp>(
        413,
        {error: 'Request too large.', status: 413, code: 'too_long'},
        rspMsg,
      )
      return
    }
    console.error(
      `server error; ${reqMsg.method} ${reqMsg.url}; ${err instanceof Error ? err.stack : err}`,
    )
    if (rspMsg.headersSent) {
      rspMsg.end()
      return
    }
    writeJson<ErrorRsp>(
      500,
      {
        error: 'Something went wrong. Please try again.',
        status: 500,
        code: 'server',
      },
      rspMsg,
    )
  }
}

async function route(
  reqMsg: IncomingMessage,
  rspMsg: ServerResponse,
): Promise<void> {
  const path = (reqMsg.url ?? '').split('?')[0] ?? ''
  const endpoint = path.slice(1) as Endpoint
  const method: string | undefined = Object.hasOwn(EndpointMethod, endpoint)
    ? EndpointMethod[endpoint]
    : undefined

  let rsp: AnyRsp
  const feature = method === undefined ? findRoute(path.slice(1)) : undefined
  if (feature) {
    rsp = await routeFeature(feature, path.slice(1), reqMsg)
  } else if (method === undefined || method !== reqMsg.method) {
    rsp = notFound
  } else {
    switch (endpoint) {
      case Endpoint.State:
        rsp = await routeState(isSplashView(reqMsg.url))
        break
      case Endpoint.Guess:
        rsp = await routeGuess(reqMsg)
        break
      case Endpoint.Answer:
        rsp = await routeAnswer(reqMsg)
        break
      case Endpoint.AnswerWithdraw:
        rsp = await routeAnswerWithdraw()
        break
      case Endpoint.Leaderboard:
        rsp = await routeLeaderboard()
        break
      case Endpoint.OnAppInstall:
      case Endpoint.OnAppUpgrade:
        rsp = await routeInstallOrUpgrade()
        break
      case Endpoint.SchedulerRollover:
        rsp = await routeSchedulerRollover()
        break
      case Endpoint.MenuNewPost:
        rsp = await onMenuNewPost()
        break
      case Endpoint.MenuReview:
        rsp = await onMenuReview()
        break
      case Endpoint.MenuQueuePrompt:
        rsp = await onMenuQueuePrompt()
        break
      case Endpoint.MenuRolloverNow:
        rsp = await onMenuRolloverNow()
        break
      case Endpoint.MenuRemoveTile:
        rsp = await routeMenuRemoveTile(reqMsg)
        break
      case Endpoint.FormReview: {
        const values = await readValues(reqMsg)
        rsp = await onFormReview({
          reject: strArray(values.reject),
          merges: str(values.merges),
          day: strArray(values.day),
        })
        break
      }
      case Endpoint.FormQueuePrompt: {
        const values = await readValues(reqMsg)
        rsp = await onFormQueuePrompt({prompt: str(values.prompt)})
        break
      }
      case Endpoint.FormRollover: {
        const values = await readValues(reqMsg)
        rsp = await onFormRollover({confirm: values.confirm === true})
        break
      }
      case Endpoint.FormRemoveTile: {
        const values = await readValues(reqMsg)
        rsp = await onFormRemoveTile({
          tile: strArray(values.tile),
          postId: str(values.postId),
        })
        break
      }
      default:
        endpoint satisfies never
        rsp = notFound
        break
    }
  }

  // Only a numeric `status` is an HTTP status (ErrorRsp); a feature payload may carry its own
  // non-numeric `status` field.
  const status =
    'status' in rsp && typeof rsp.status === 'number' ? rsp.status : 200
  writeJson<PartialJsonValue>(status, rsp as PartialJsonValue, rspMsg)
}

// ---------------------------------------------------------------- public API

/** Current live day, initialising the app on first use. */
async function liveDay(): Promise<number> {
  const day = await getCurrentDay()
  if (day > 0) return day
  return (await ensureInitialised(Date.now())).day
}

/** Day of the post being viewed; unknown posts are treated as the current day. */
async function resolvePostDay(currentDay: number): Promise<number> {
  const postId = context.postId
  const day = postId ? await getDayForPost(postId) : null
  return day ?? currentDay
}

function emptyStreak(): StreakView {
  return {current: 0, best: 0, playedToday: false}
}

/** `api/state?view=splash`: the inline feed preview needs no feature extras. */
function isSplashView(url: string | undefined): boolean {
  const query = (url ?? '').split('?')[1]
  return (
    query !== undefined && new URLSearchParams(query).get('view') === 'splash'
  )
}

/**
 * State for the post. `lite` (the splash preview) skips the feature state hooks: the feed view
 * shows none of their data, and it must not award badges or cost moderator lookups per load.
 */
async function routeState(lite = false): Promise<StateRsp> {
  const now = Date.now()
  const currentDay = await liveDay()
  const postDay = await resolvePostDay(currentDay)
  const userId = context.userId

  const board = await getBoard(postDay - 1)
  // A mod may have removed the last tile this player had left: settle (and record) that win.
  const settled =
    board && userId
      ? await settleStoredGuess(postDay, userId, board, now)
      : {g: null, finishedNow: false}
  if (board && userId && settled.finishedNow && settled.g) {
    await finishGame(
      board,
      toGuessView(board, settled.g),
      postDay,
      userId,
      currentDay,
    )
  }

  const [meta, currentMeta, myAnswer, answerCount, streak, yourAnswer] =
    await Promise.all([
      getDayMeta(postDay),
      postDay === currentDay ? null : getDayMeta(currentDay),
      userId ? getMyAnswer(postDay, userId) : Promise.resolve(null),
      getAnswerCount(postDay),
      userId ? getStreak(userId, currentDay) : Promise.resolve(emptyStreak()),
      userId ? getYourAnswer(postDay - 1, userId) : Promise.resolve(null),
    ])
  const myGuess = settled.g
  const guessView = board ? toGuessView(board, myGuess) : null
  // Until the limit is locked in (at the next guess, see makeGuess) show the subreddit's house
  // strikes (hard mode trims its extra pips client-side) instead of the app default. Finished
  // games saved before strikesMax existed keep the default they were played under.
  if (
    guessView &&
    (!myGuess ||
      (myGuess.strikesMax === undefined && myGuess.status === 'playing'))
  ) {
    try {
      guessView.strikesMax = (await getHouseRules()).strikes
    } catch (err) {
      console.error('house rules failed', err)
    }
  }
  const extras = lite
    ? {}
    : await runStateExtras({
        postDay,
        currentDay,
        userId: userId ?? null,
        username: context.username ?? null,
        subreddit: context.subredditName,
        board,
        guess: guessView,
        streak,
        meta,
        currentMeta: postDay === currentDay ? meta : currentMeta,
        isMod: memoIsMod(),
      })

  return {
    extras,
    subreddit: context.subredditName,
    username: context.username ?? null,
    day: postDay,
    currentDay,
    isCurrentDay: postDay === currentDay,
    guess: guessView,
    ask: {
      day: postDay,
      prompt: meta?.prompt ?? '',
      open: postDay === currentDay,
      myAnswer,
      answerCount,
      closesAt: meta?.closesAt ?? nextRolloverAt(now),
    },
    streak,
    yourAnswer,
    currentPostUrl: currentMeta?.postId
      ? postUrl(context.subredditName, currentMeta.postId)
      : null,
  }
}

/** One moderator lookup per request, started only if a feature asks. */
function memoIsMod(): () => Promise<boolean> {
  let p: Promise<boolean> | undefined
  return () => {
    p ??= isModerator()
    return p
  }
}

async function routeGuess(
  reqMsg: IncomingMessage,
): Promise<GuessRsp | ErrorRsp> {
  const userId = context.userId
  if (!userId) return loginRequired()
  const req = await readValues(reqMsg)
  const raw: GuessReq['guess'] = str(req.guess) ?? ''

  const currentDay = await liveDay()
  const postDay = await resolvePostDay(currentDay)
  const out = await makeGuess(postDay, userId, raw, Date.now())
  if ('error' in out) return errorRsp(out.error, out.message)

  const board = await getBoard(postDay - 1)
  const finished =
    out.finishedNow && board
      ? await finishGame(board, out.view, postDay, userId, currentDay)
      : null
  const streak = finished?.streak ?? (await getStreak(userId, currentDay))
  const guessExtras = board
    ? await runGuessExtras({
        postDay,
        currentDay,
        userId,
        username: context.username ?? null,
        raw,
        result: out.result,
        tileIndex: out.tileIndex,
        board,
        view: out.view,
        finishedNow: out.finishedNow,
      })
    : {}

  return {
    result: out.result,
    tileIndex: out.tileIndex,
    state: out.view,
    streak,
    extras: {...guessExtras, ...(finished?.extras ?? {})},
    ...(finished ? {finalScore: finished.score} : {}),
  }
}

async function routeAnswer(
  reqMsg: IncomingMessage,
): Promise<AnswerRsp | ErrorRsp> {
  const userId = context.userId
  if (!userId) return loginRequired()
  const req = await readValues(reqMsg)
  const raw: AnswerReq['answer'] = str(req.answer) ?? ''

  const currentDay = await liveDay()
  const postDay = await resolvePostDay(currentDay)
  const out = await submitAnswer(
    postDay,
    userId,
    raw,
    Date.now(),
    context.username ?? null,
  )
  if (!out.ok) return errorRsp(out.code, out.message)
  return {answer: out.answer, answerCount: out.answerCount}
}

async function routeAnswerWithdraw(): Promise<WithdrawAnswerRsp | ErrorRsp> {
  const userId = context.userId
  if (!userId) return loginRequired()
  const currentDay = await liveDay()
  const postDay = await resolvePostDay(currentDay)
  const out = await withdrawAnswer(postDay, userId)
  if (!out.ok) return errorRsp(out.code, out.message)
  return {answerCount: out.answerCount}
}

async function routeLeaderboard(): Promise<LeaderboardRsp> {
  const currentDay = await liveDay()
  const postDay = await resolvePostDay(currentDay)
  return getLeaderboard(postDay, context.userId ?? null, limits.leaderboardSize)
}

/** Dispatches a feature-registered endpoint (src/server/hooks.ts). */
async function routeFeature(
  entry: {method: 'GET' | 'POST'; handler: FeatureRouteHandler},
  path: string,
  reqMsg: IncomingMessage,
): Promise<AnyRsp> {
  if (reqMsg.method !== entry.method) return notFound
  const url = new URL(reqMsg.url ?? '/', 'http://local')
  const body = entry.method === 'POST' ? await readValues(reqMsg) : {}
  const currentDay = await liveDay()
  const postDay = await resolvePostDay(currentDay)
  try {
    const out = await entry.handler({
      method: entry.method,
      path,
      body,
      query: url.searchParams,
      userId: context.userId ?? null,
      username: context.username ?? null,
      postId: context.postId ?? null,
      subreddit: context.subredditName,
      postDay,
      currentDay,
    })
    return (out ?? {}) as AnyRsp
  } catch (err) {
    if (err instanceof FeatureError) {
      return {error: err.message, status: err.status, code: err.code}
    }
    throw err
  }
}

// ---------------------------------------------------- triggers and scheduler

async function routeInstallOrUpgrade(): Promise<TriggerResponse> {
  try {
    const {day} = await ensureInitialised(Date.now())
    const meta = await getDayMeta(day)
    if (meta && meta.postId === null) await createDailyPost(day)
  } catch (err) {
    console.error(
      `install/upgrade failed; ${err instanceof Error ? err.stack : err}`,
    )
  }
  return {}
}

/**
 * Runs every few minutes (devvit.json cron). Rolls the day over once it is due,
 * so a run that failed (Redis hiccup, time limit) is retried on the next tick
 * instead of stalling the game for a day; the rollover lock and done flag
 * absorb the extra runs. Between rollovers it retries a missing daily post.
 */
async function routeSchedulerRollover(): Promise<TriggerResponse> {
  try {
    const now = Date.now()
    const day = await getCurrentDay()
    const meta = day > 0 ? await getDayMeta(day) : null
    if (meta && now < meta.closesAt) {
      await retryMissingPost(meta, now)
      return {}
    }
    const out = await rollover(now, {force: false})
    console.log(
      `rollover: rolled=${out.rolled} ${out.fromDay}->${out.toDay}${out.reason ? ` (${out.reason})` : ''}`,
    )
  } catch (err) {
    console.error(`rollover failed; ${err instanceof Error ? err.stack : err}`)
  }
  return {}
}

/** Creates the open day's post if rollover advanced the day but posting failed. */
async function retryMissingPost(meta: DayMeta, now: number): Promise<void> {
  const age = now - meta.startedAt
  if (meta.postId || age < postRetryAfterMs || age > postRetryUntilMs) return
  if (await redis.get(K.rolloverLock)) return
  const post = await createDailyPost(meta.day)
  console.log(
    `scheduler: created missing post ${post.postId} for day ${meta.day}`,
  )
}

// --------------------------------------------------------------- mod menus

async function routeMenuRemoveTile(
  reqMsg: IncomingMessage,
): Promise<UiResponse> {
  const req = await readValues(reqMsg)
  const targetId: MenuItemRequest['targetId'] =
    str(req.targetId) ?? context.postId ?? ''
  return onMenuRemoveTile(targetId)
}

// ----------------------------------------------------------------- helpers

function statusFor(code: ErrorCode): number {
  switch (code) {
    case 'login_required':
      return 401
    case 'empty':
    case 'too_long':
    case 'blocked':
      return 400
    case 'closed':
    case 'already_answered':
    case 'game_over':
    case 'no_board':
      return 409
    case 'rate_limited':
      return 429
    case 'not_found':
      return 404
    case 'server':
      return 500
    default:
      code satisfies never
      return 500
  }
}

function errorRsp(code: ErrorCode, message: string): ErrorRsp {
  return {error: message, status: statusFor(code), code}
}

function loginRequired(): ErrorRsp {
  return errorRsp('login_required', 'Log in to play.')
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/** Form select values arrive as string[]; tolerate a lone string. */
function strArray(v: unknown): string[] | undefined {
  if (typeof v === 'string') return [v]
  if (!Array.isArray(v)) return undefined
  return v.filter((x): x is string => typeof x === 'string')
}

/** Reads a JSON object body; empty or malformed bodies yield {}. */
async function readValues(reqMsg: IncomingMessage): Promise<Json> {
  const body = await readBody(reqMsg)
  if (!body.trim()) return {}
  try {
    const json: unknown = JSON.parse(body)
    return json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Json)
      : {}
  } catch {
    return {}
  }
}

/** Reads the body, refusing (BodyTooLargeError) anything over maxBodyBytes. */
async function readBody(reqMsg: IncomingMessage): Promise<string> {
  const declared = Number(reqMsg.headers['content-length'] ?? 0)
  if (declared > maxBodyBytes) {
    reqMsg.resume()
    throw new BodyTooLargeError()
  }
  const chunks: Buffer[] = []
  let size = 0
  reqMsg.on('data', (chunk: Buffer) => {
    size += chunk.length
    // Keep draining so the response can still be sent, but stop buffering.
    if (size <= maxBodyBytes) chunks.push(chunk)
  })
  await once(reqMsg, 'end')
  if (size > maxBodyBytes) throw new BodyTooLargeError()
  return Buffer.concat(chunks).toString('utf8')
}

function writeJson<T extends PartialJsonValue>(
  status: number,
  json: Readonly<T>,
  rsp: ServerResponse,
): void {
  const body = JSON.stringify(json)
  const len = Buffer.byteLength(body)
  rsp.writeHead(status, {
    'Content-Length': len,
    'Content-Type': 'application/json',
  })
  rsp.end(body)
}

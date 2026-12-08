// Feature extension points. Core code calls these; feature modules in src/server/features/*
// register into them at import time (see src/server/features/index.ts).
// Every hook runner isolates failures and latency: a throwing or slow (past its budget in
// hookTimeoutMs) feature is logged and skipped, never breaking the core game. Exceptions that
// fail closed: answer gates (a failing gate rejects the answer with a retryable error).
import type {Cluster} from '../cluster/types.ts'
import type {
  ErrorCode,
  GuessResult,
  GuessView,
  StreakView,
} from '../shared/api.ts'
import type {StoredBoard} from './board.ts'
import type {DayMeta} from './days.ts'
import type {StoredStreak} from './scores.ts'

export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | {[k: string]: Json}

/** Request context handed to feature routes. */
export type FeatureReq = {
  method: 'GET' | 'POST'
  path: string
  /** Parsed JSON object body for POST ({} when empty/malformed). */
  body: Record<string, unknown>
  query: URLSearchParams
  userId: string | null
  username: string | null
  postId: string | null
  subreddit: string
  /** Day of the post the request comes from (current day if unknown). */
  postDay: number
  currentDay: number
}

/** Throw from a feature route to answer with an ErrorRsp. */
export class FeatureError extends Error {
  readonly status: number
  readonly code: ErrorCode
  constructor(status: number, code: ErrorCode, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export type FeatureRouteHandler = (req: FeatureReq) => Promise<unknown>

type RouteEntry = {method: 'GET' | 'POST'; handler: FeatureRouteHandler}
const routes = new Map<string, RouteEntry>()

/**
 * Registers an endpoint. `path` has no leading slash: public ones must start with
 * 'api/f/<featureId>/', menu/form/scheduler/trigger ones with 'internal/f/<featureId>/'.
 * Internal handlers return a UiResponse / TaskResponse object as their body.
 */
export function registerRoute(
  path: string,
  method: 'GET' | 'POST',
  handler: FeatureRouteHandler,
): void {
  if (!/^(api|internal)\/f\/[a-z0-9-]+\//.test(path)) {
    throw Error(
      `feature route must start with api/f/<id>/ or internal/f/<id>/: ${path}`,
    )
  }
  if (routes.has(path)) throw Error(`duplicate feature route ${path}`)
  routes.set(path, {method, handler})
}

export function findRoute(path: string): RouteEntry | undefined {
  return routes.get(path)
}

// ------------------------------------------------------------------ hook types

export type StateCtx = {
  postDay: number
  currentDay: number
  userId: string | null
  username: string | null
  subreddit: string
  board: StoredBoard | null
  guess: GuessView | null
  streak: StreakView
  /** Meta of the viewed post's day (already loaded by the core; avoid re-reading it). */
  meta: DayMeta | null
  /** Meta of the current day (same object as `meta` on today's post). */
  currentMeta: DayMeta | null
  /** Whether the requesting user moderates the subreddit; one shared lookup per request. */
  isMod: () => Promise<boolean>
}

export type GuessCtx = {
  postDay: number
  currentDay: number
  userId: string
  username: string | null
  raw: string
  result: GuessResult
  tileIndex: number | null
  board: StoredBoard
  view: GuessView
  finishedNow: boolean
}

export type FinishCtx = {
  postDay: number
  currentDay: number
  userId: string
  username: string | null
  board: StoredBoard
  view: GuessView
  /** Final score after scoreAdjust hooks (what the leaderboard stores). */
  score: number
  streak: StreakView
}

export type AnswerGateCtx = {
  postDay: number
  userId: string
  username: string | null
  clean: string
}
export type AnswerCtx = AnswerGateCtx & {answerCount: number}

export type RolloverCtx = {
  fromDay: number
  toDay: number
  board: StoredBoard
  /** All clusters after mod decisions, ranked (empty for seeded boards). */
  ranked: Cluster[]
  /** userId -> raw answer for the closed day. */
  answers: Record<string, string>
  /** Post id of the new day, if it was created. */
  newPostId: string | null
  now: number
}

/** Board just built at rollover, before it is saved and published. */
export type BoardBuiltCtx = {
  day: number
  board: StoredBoard
  ranked: Cluster[]
  now: number
}

/** The daily post about to be created for `day`. */
export type DailyPostCtx = {
  day: number
  prompt: string
  /** '' for a queued (mod- or community-written) prompt. */
  promptId: string
  title: string
}

export type GuessConfig = {strikesMax: number}
export type BoardConfig = {
  boardSize: number
  minAnswersForRealBoard: number
  minClusterCount: number
}

type Named<T> = {id: string; fn: T}
const stateExtras: Named<(c: StateCtx) => Promise<Json | undefined>>[] = []
const guessExtras: Named<(c: GuessCtx) => Promise<Json | undefined>>[] = []
const finishExtras: Named<(c: FinishCtx) => Promise<Json | undefined>>[] = []
const answerGates: Named<
  (c: AnswerGateCtx) => Promise<{code: ErrorCode; message: string} | null>
>[] = []
const answerAccepted: Named<(c: AnswerCtx) => Promise<void>>[] = []
const rolloverHooks: Named<(c: RolloverCtx) => Promise<void>>[] = []
const boardBuilt: Named<
  (c: BoardBuiltCtx) => Promise<readonly string[] | undefined>
>[] = []
const dailyPost: Named<
  (c: DailyPostCtx) => Promise<{title?: string} | undefined>
>[] = []
const scoreAdjusters: Named<
  (c: Omit<FinishCtx, 'score' | 'streak'>) => Promise<number>
>[] = []
const guessConfigs: Named<
  (
    c: {postDay: number; userId: string},
    base: GuessConfig,
  ) => Promise<Partial<GuessConfig>>
>[] = []
const boardConfigs: Named<
  (base: BoardConfig) => Promise<Partial<BoardConfig>>
>[] = []
const streakBridges: Named<
  (c: {
    userId: string
    prev: StoredStreak
    day: number
    commit: boolean
  }) => Promise<boolean>
>[] = []

/** Adds `extras[id]` to StateRsp. */
export const onStateExtras = (
  id: string,
  fn: (c: StateCtx) => Promise<Json | undefined>,
) => void stateExtras.push({id, fn})
/** Adds `extras[id]` to GuessRsp after every guess. */
export const onGuessExtras = (
  id: string,
  fn: (c: GuessCtx) => Promise<Json | undefined>,
) => void guessExtras.push({id, fn})
/** Runs once when a game finishes (after recordFinish); result goes to GuessRsp.extras[id]. */
export const onFinish = (
  id: string,
  fn: (c: FinishCtx) => Promise<Json | undefined>,
) => void finishExtras.push({id, fn})
/** May veto an answer that passed the core filter (user bans, custom blocklists...). */
export const onAnswerGate = (
  id: string,
  fn: (c: AnswerGateCtx) => Promise<{code: ErrorCode; message: string} | null>,
) => void answerGates.push({id, fn})
/** Runs after an answer is stored. */
export const onAnswerAccepted = (
  id: string,
  fn: (c: AnswerCtx) => Promise<void>,
) => void answerAccepted.push({id, fn})
/** Runs after a day rolled over (board saved, day advanced). */
export const onRollover = (id: string, fn: (c: RolloverCtx) => Promise<void>) =>
  void rolloverHooks.push({id, fn})
/**
 * Runs at rollover on the freshly built board BEFORE it is saved or the day advances; returns
 * tile keys to hide (e.g. custom-blocklist matches), so they are never published. Keep it fast:
 * it delays the rollover. A throwing hook is logged and skipped.
 */
export const onBoardBuilt = (
  id: string,
  fn: (c: BoardBuiltCtx) => Promise<readonly string[] | undefined>,
) => void boardBuilt.push({id, fn})
/**
 * May change the title of the daily post before it is submitted (e.g. attribute or genericise a
 * community-written prompt). Later registrations see earlier changes.
 */
export const onDailyPost = (
  id: string,
  fn: (c: DailyPostCtx) => Promise<{title?: string} | undefined>,
) => void dailyPost.push({id, fn})
/** Returns a score delta (e.g. -5 per hint, +50% hard mode) applied when a game finishes. */
export const onScoreAdjust = (
  id: string,
  fn: (c: Omit<FinishCtx, 'score' | 'streak'>) => Promise<number>,
) => void scoreAdjusters.push({id, fn})
/** Overrides per-player guess config (e.g. hard mode strikes, subreddit setting). Later registrations win. */
export const onGuessConfig = (
  id: string,
  fn: (
    c: {postDay: number; userId: string},
    base: GuessConfig,
  ) => Promise<Partial<GuessConfig>>,
) => void guessConfigs.push({id, fn})
/** Overrides board building config at rollover (subreddit settings). */
export const onBoardConfig = (
  id: string,
  fn: (base: BoardConfig) => Promise<Partial<BoardConfig>>,
) => void boardConfigs.push({id, fn})
const leaderboardHides: Named<
  (userIds: readonly string[]) => Promise<ReadonlySet<string>>
>[] = []
/**
 * Returns the subset of `userIds` to leave off the public leaderboard (e.g. players a moderator
 * banned). Read-side only: stored scores are untouched, so lifting a ban restores them.
 */
export const onLeaderboardHide = (
  id: string,
  fn: (userIds: readonly string[]) => Promise<ReadonlySet<string>>,
) => void leaderboardHides.push({id, fn})
/** Return true to treat a one-day gap as unbroken (streak freeze). commit=false means preview only, do not consume. */
export const onStreakBridge = (
  id: string,
  fn: (c: {
    userId: string
    prev: StoredStreak
    day: number
    commit: boolean
  }) => Promise<boolean>,
) => void streakBridges.push({id, fn})

// ------------------------------------------------------------------ runners

function logFail(kind: string, id: string, err: unknown): void {
  console.error(
    `feature ${id} ${kind} failed; ${err instanceof Error ? err.stack : err}`,
  )
}

class HookTimeout extends Error {}

/** Rejects with HookTimeout after `ms`; the hook keeps running but is no longer awaited. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new HookTimeout(`timed out after ${ms}ms`)),
          ms,
        )
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Per-hook latency budgets: one slow feature must not hold the whole request. */
export const hookTimeoutMs = {
  state: 1500,
  guess: 1500,
  /** Finish hooks write records (stats, badges...): give them more room. */
  finish: 4000,
  answer: 3000,
  rollover: 15_000,
  boardBuilt: 5000,
  dailyPost: 3000,
} as const

async function collect<C>(
  list: Named<(c: C) => Promise<Json | undefined>>[],
  kind: string,
  ctx: C,
  timeoutMs: number,
): Promise<Record<string, Json>> {
  const out: Record<string, Json> = {}
  await Promise.all(
    list.map(async ({id, fn}) => {
      try {
        const v = await withTimeout(fn(ctx), timeoutMs)
        if (v !== undefined) out[id] = v
      } catch (err) {
        logFail(kind, id, err)
      }
    }),
  )
  return out
}

export const runStateExtras = (c: StateCtx) =>
  collect(stateExtras, 'stateExtras', c, hookTimeoutMs.state)
export const runGuessExtras = (c: GuessCtx) =>
  collect(guessExtras, 'guessExtras', c, hookTimeoutMs.guess)
export const runFinish = (c: FinishCtx) =>
  collect(finishExtras, 'finish', c, hookTimeoutMs.finish)

const gateFailure: {code: ErrorCode; message: string} = {
  code: 'server',
  message: 'We could not check your answer right now. Please try again.',
}

/**
 * Fails closed: a gate that throws (or times out) rejects the answer with a retryable
 * 'server' error, so a transient failure never bypasses a ban or blocklist.
 */
export async function runAnswerGate(
  c: AnswerGateCtx,
): Promise<{code: ErrorCode; message: string} | null> {
  for (const {id, fn} of answerGates) {
    try {
      const veto = await withTimeout(fn(c), hookTimeoutMs.answer)
      if (veto) return veto
    } catch (err) {
      logFail('answerGate', id, err)
      return {...gateFailure}
    }
  }
  return null
}

export async function runAnswerAccepted(c: AnswerCtx): Promise<void> {
  for (const {id, fn} of answerAccepted) {
    try {
      await withTimeout(fn(c), hookTimeoutMs.answer)
    } catch (err) {
      logFail('answerAccepted', id, err)
    }
  }
}

/** Rollover hook ids in run order. */
export const rolloverHookIds = (): string[] => rolloverHooks.map(h => h.id)

/**
 * Runs rollover hooks in registration order, each with its own deadline. `only` limits the run
 * to those ids (retries); `onStart`/`onDone` let the caller record progress so a hook that failed
 * or never ran (request killed) can be retried by a later scheduler tick.
 */
export async function runRollover(
  c: RolloverCtx,
  opts: {
    only?: ReadonlySet<string>
    onStart?: (id: string) => Promise<void>
    onDone?: (id: string) => Promise<void>
    /** Epoch ms after which no further hook is started; the rest wait for a retry tick. */
    startBefore?: number
  } = {},
): Promise<void> {
  for (const {id, fn} of rolloverHooks) {
    if (opts.only && !opts.only.has(id)) continue
    if (opts.startBefore !== undefined && Date.now() >= opts.startBefore) {
      console.log(
        `rollover: hook budget used up, ${id} and later hooks wait for a retry`,
      )
      return
    }
    try {
      await opts.onStart?.(id)
      await withTimeout(fn(c), hookTimeoutMs.rollover)
      await opts.onDone?.(id)
    } catch (err) {
      logFail('rollover', id, err)
    }
  }
}

/** Tile keys the board-built hooks want hidden before the board is published. */
export async function runBoardBuilt(c: BoardBuiltCtx): Promise<string[]> {
  const keys = new Set<string>()
  for (const {id, fn} of boardBuilt) {
    try {
      const out = await withTimeout(fn(c), hookTimeoutMs.boardBuilt)
      for (const k of out ?? []) if (typeof k === 'string') keys.add(k)
    } catch (err) {
      logFail('boardBuilt', id, err)
    }
  }
  return [...keys]
}

/** Final daily post title after feature overrides. */
export async function runDailyPost(c: DailyPostCtx): Promise<{title: string}> {
  let title = c.title
  for (const {id, fn} of dailyPost) {
    try {
      const out = await withTimeout(fn({...c, title}), hookTimeoutMs.dailyPost)
      if (typeof out?.title === 'string' && out.title.trim()) {
        title = out.title.trim()
      }
    } catch (err) {
      logFail('dailyPost', id, err)
    }
  }
  return {title}
}

/**
 * Sum of feature score adjustments. A throwing adjuster is retried once (a transient Redis
 * error must not hand out an unpenalised score); if it fails again it is logged and skipped,
 * because the game is already over and its finish must still be recorded.
 */
export async function runScoreAdjust(
  c: Omit<FinishCtx, 'score' | 'streak'>,
): Promise<number> {
  let score = c.view.score
  for (const {id, fn} of scoreAdjusters) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const delta = await withTimeout(fn(c), hookTimeoutMs.guess)
        if (Number.isFinite(delta)) score += delta
        break
      } catch (err) {
        logFail(`scoreAdjust (attempt ${attempt})`, id, err)
      }
    }
  }
  return Math.max(0, Math.round(score))
}

export async function runGuessConfig(
  c: {postDay: number; userId: string},
  base: GuessConfig,
): Promise<GuessConfig> {
  let cfg = {...base}
  for (const {id, fn} of guessConfigs) {
    try {
      cfg = {...cfg, ...(await fn(c, cfg))}
    } catch (err) {
      logFail('guessConfig', id, err)
    }
  }
  cfg.strikesMax = Math.max(1, Math.min(10, Math.round(cfg.strikesMax)))
  return cfg
}

export async function runBoardConfig(base: BoardConfig): Promise<BoardConfig> {
  let cfg = {...base}
  for (const {id, fn} of boardConfigs) {
    try {
      cfg = {...cfg, ...(await fn(cfg))}
    } catch (err) {
      logFail('boardConfig', id, err)
    }
  }
  return cfg
}

export async function runStreakBridge(c: {
  userId: string
  prev: StoredStreak
  day: number
  commit: boolean
}): Promise<boolean> {
  for (const {id, fn} of streakBridges) {
    try {
      if (await fn(c)) return true
    } catch (err) {
      logFail('streakBridge', id, err)
    }
  }
  return false
}

/** Union of the ids every leaderboard-hide hook wants hidden; failing hooks hide nothing. */
export async function runLeaderboardHide(
  userIds: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>()
  if (userIds.length === 0) return out
  await Promise.all(
    leaderboardHides.map(async ({id, fn}) => {
      try {
        const hidden = await withTimeout(fn(userIds), hookTimeoutMs.state)
        for (const u of hidden) out.add(u)
      } catch (err) {
        logFail('leaderboardHide', id, err)
      }
    }),
  )
  return out
}

// ------------------------------------------------------------------ special prompts

/** A dated prompt offered by a feature (holiday questions); `seed` backs its seeded board. */
export type SpecialPrompt = {
  prompt: string
  promptId: string
  seed: [string, number][]
}
type SpecialPromptProvider = {
  /** The prompt for the day opening at `now`, or null. Only asked when no prompt is queued. */
  pick(c: {day: number; now: number}): Promise<SpecialPrompt | null>
  /** Sync lookup by id, so seeded fallback boards of special days use their own answers. */
  find(promptId: string): SpecialPrompt | null
}
const specialPrompts: Named<SpecialPromptProvider>[] = []

/** Registers dated prompts (feature "holiday-prompts"); the first provider with a pick wins. */
export const onSpecialPrompt = (id: string, fn: SpecialPromptProvider) =>
  void specialPrompts.push({id, fn})

/** First special prompt for the opening day; failing or slow providers are skipped. */
export async function runSpecialPrompt(c: {
  day: number
  now: number
}): Promise<SpecialPrompt | null> {
  for (const {id, fn} of specialPrompts) {
    try {
      const out = await withTimeout(fn.pick(c), hookTimeoutMs.dailyPost)
      if (out?.prompt && out.promptId) return out
    } catch (err) {
      logFail('specialPrompt', id, err)
    }
  }
  return null
}

/** Seed of a special prompt id, or null. Never throws. */
export function findSpecialSeed(promptId: string): SpecialPrompt | null {
  if (!promptId) return null
  for (const {id, fn} of specialPrompts) {
    try {
      const out = fn.find(promptId)
      if (out) return out
    } catch (err) {
      logFail('specialSeed', id, err)
    }
  }
  return null
}

// ------------------------------------------------------------------ rollover gates

type RolloverGate = (c: {day: number; now: number}) => Promise<string | null>
const rolloverGates: Named<RolloverGate>[] = []

/**
 * May hold a scheduled (non-forced) rollover of `day` by returning a reason (e.g. 'paused');
 * mod-forced rollovers are never gated. Fails open: a throwing or slow gate is logged and
 * ignored, so a broken feature can never stall the daily game.
 */
export const onRolloverGate = (id: string, fn: RolloverGate) =>
  void rolloverGates.push({id, fn})

/** First hold reason from the rollover gates, or null to proceed. */
export async function runRolloverGate(c: {
  day: number
  now: number
}): Promise<string | null> {
  for (const {id, fn} of rolloverGates) {
    try {
      const reason = await withTimeout(fn(c), hookTimeoutMs.answer)
      if (typeof reason === 'string' && reason) return reason
    } catch (err) {
      logFail('rolloverGate', id, err)
    }
  }
  return null
}

const restDays: Named<(day: number) => Promise<boolean>>[] = []
/**
 * Marks game days on which nobody could play (e.g. a mod-declared pause). Streak logic skips
 * them, so any run of rest days between two played days never breaks a streak.
 */
export const onRestDay = (id: string, fn: (day: number) => Promise<boolean>) =>
  void restDays.push({id, fn})

/** True when any rest-day hook claims `day`; failing hooks claim nothing. */
export async function runRestDay(day: number): Promise<boolean> {
  for (const {id, fn} of restDays) {
    try {
      if (await withTimeout(fn(day), hookTimeoutMs.state)) return true
    } catch (err) {
      logFail('restDay', id, err)
    }
  }
  return false
}

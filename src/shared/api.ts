// Shared client <-> server contract for Agora. Both sides import this file.
// A "day" is a game-day number (1, 2, 3 ...), not a calendar date.
// The post for day D plays the guess board built from day D-1's answers
// and collects answers to day D's prompt (which become board D, played on day D+1).

/** Error body for every non-2xx response. */
export type ErrorCode =
  | 'not_found'
  | 'login_required'
  | 'empty'
  | 'too_long'
  | 'blocked'
  | 'closed'
  | 'already_answered'
  | 'rate_limited'
  | 'game_over'
  | 'no_board'
  | 'server'
export type ErrorRsp = {error: string; status: number; code?: ErrorCode}

/** One tile of a guess board as the player sees it. Hidden tiles have label/share null. */
export type TileView = {
  /** 1-based rank on the board (1 = most popular). */
  rank: number
  label: string | null
  /** Whole-number percent of all valid answers in this group. */
  share: number | null
  /** True if this player found it; false if hidden or revealed at game end. */
  found: boolean
}

export type GuessStatus = 'playing' | 'won' | 'lost'

/** The guess game for one post. */
export type GuessView = {
  /** Day whose answers built this board (post day - 1). */
  boardDay: number
  prompt: string
  /** True when the board came from pre-written seed data, not real answers. Must be shown to players. */
  seeded: boolean
  /** Number of valid answers the board was built from. */
  totalAnswers: number
  strikesMax: number
  strikes: number
  status: GuessStatus
  /** Sum of shares of tiles this player found. */
  score: number
  tiles: TileView[]
  /** Wrong guesses so far, as typed (trimmed). */
  misses: string[]
  /** Ordered outcome of each counted guess, for the share grid. */
  history: ('hit' | 'miss')[]
}

/** The ask (answer-collection) side of a post. */
export type AskView = {
  day: number
  prompt: string
  /** False once the day has rolled over (old post) — answers closed. */
  open: boolean
  myAnswer: string | null
  answerCount: number
  /** Epoch ms when answers close (next rollover). */
  closesAt: number
}

export type StreakView = {current: number; best: number; playedToday: boolean}

/** How this user's answer to yesterday's prompt ranked. */
export type YourAnswerView = {
  answer: string
  /** Label of the group the answer fell into. */
  label: string
  /** 1-based rank among all groups; null if the board is seeded. */
  rank: number | null
  share: number
  /** True if that group made the top board. */
  onBoard: boolean
}

export type StateRsp = {
  subreddit: string
  username: string | null
  /** Day of the post being viewed. */
  day: number
  /** Current live day for the subreddit. */
  currentDay: number
  isCurrentDay: boolean
  guess: GuessView | null
  ask: AskView
  streak: StreakView
  yourAnswer: YourAnswerView | null
  /** Link to the current day's post when viewing an older one; null if unknown. */
  currentPostUrl?: string | null
  /** Per-feature data keyed by feature id (see src/shared/features/*). */
  extras?: {[featureId: string]: unknown}
}

export type GuessReq = {guess: string}
export type GuessResult = 'hit' | 'miss' | 'repeat' | 'invalid'
export type GuessRsp = {
  result: GuessResult
  /** Index into tiles for a hit (or the already-found tile for a repeat). */
  tileIndex: number | null
  state: GuessView
  streak: StreakView
  /** Per-feature data keyed by feature id (guess + finish hooks). */
  extras?: {[featureId: string]: unknown}
  /** Final score after feature adjustments (hints, hard mode), present when the game just finished. */
  finalScore?: number
}

export type AnswerReq = {answer: string}
export type AnswerRsp = {answer: string; answerCount: number}
/** Response to withdrawing (deleting) your own answer while the day is open. */
export type WithdrawAnswerRsp = {answerCount: number}

export type LeaderboardEntry = {rank: number; username: string; score: number}
export type LeaderboardRsp = {
  day: number
  players: number
  entries: LeaderboardEntry[]
  me: {rank: number; score: number} | null
}

export type Endpoint = (typeof Endpoint)[keyof typeof Endpoint]
export const Endpoint = {
  // Public API (called by the web view; context.postId identifies the post).
  State: 'api/state',
  Guess: 'api/guess',
  Answer: 'api/answer',
  AnswerWithdraw: 'api/answer/withdraw',
  Leaderboard: 'api/leaderboard',
  // Triggers.
  OnAppInstall: 'internal/on/app/install',
  OnAppUpgrade: 'internal/on/app/upgrade',
  // Scheduler.
  SchedulerRollover: 'internal/scheduler/rollover',
  // Menu items (moderators).
  MenuNewPost: 'internal/menu/new-post',
  MenuReview: 'internal/menu/review',
  MenuQueuePrompt: 'internal/menu/queue-prompt',
  MenuRolloverNow: 'internal/menu/rollover-now',
  MenuRemoveTile: 'internal/menu/remove-tile',
  // Form submissions.
  FormReview: 'internal/form/review',
  FormQueuePrompt: 'internal/form/queue-prompt',
  FormRollover: 'internal/form/rollover',
  FormRemoveTile: 'internal/form/remove-tile',
} as const

export const EndpointMethod = {
  [Endpoint.State]: 'GET',
  [Endpoint.Guess]: 'POST',
  [Endpoint.Answer]: 'POST',
  [Endpoint.AnswerWithdraw]: 'POST',
  [Endpoint.Leaderboard]: 'GET',
  [Endpoint.OnAppInstall]: 'POST',
  [Endpoint.OnAppUpgrade]: 'POST',
  [Endpoint.SchedulerRollover]: 'POST',
  [Endpoint.MenuNewPost]: 'POST',
  [Endpoint.MenuReview]: 'POST',
  [Endpoint.MenuQueuePrompt]: 'POST',
  [Endpoint.MenuRolloverNow]: 'POST',
  [Endpoint.MenuRemoveTile]: 'POST',
  [Endpoint.FormReview]: 'POST',
  [Endpoint.FormQueuePrompt]: 'POST',
  [Endpoint.FormRollover]: 'POST',
  [Endpoint.FormRemoveTile]: 'POST',
} as const satisfies {[endpoint: string]: 'GET' | 'POST'}

/** Names of forms; must match devvit.json "forms" keys. */
export const FormName = {
  Review: 'reviewForm',
  QueuePrompt: 'queuePromptForm',
  Rollover: 'rolloverForm',
  RemoveTile: 'removeTileForm',
} as const

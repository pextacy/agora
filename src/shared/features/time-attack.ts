// Time attack (feature "time-attack"): a practice mode that replays a random past board
// against a 60-second clock with unlimited misses. It never touches the real guess state,
// streaks or leaderboards; only a personal best per board is kept.
//
// The server holds the answers: the client gets hidden tiles, submits guesses one by one to
// the guess route (matched with the core cluster matcher) and only sees a label once found
// or when the run ends.

export const TimeAttackEndpoint = {
  /** GET: availability + personal bests. */
  Me: 'api/f/time-attack/me',
  /** POST TimeAttackStartReq -> TimeAttackStartRsp. */
  Start: 'api/f/time-attack/start',
  /** POST TimeAttackGuessReq -> TimeAttackGuessRsp. */
  Guess: 'api/f/time-attack/guess',
  /** POST TimeAttackFinishReq -> TimeAttackResult (idempotent). */
  Finish: 'api/f/time-attack/finish',
} as const

/** Length of a run. */
export const TIME_ATTACK_DURATION_MS = 60_000
/** Guesses arriving this long after the clock ran out still count (network latency). */
export const TIME_ATTACK_GRACE_MS = 2_000
/**
 * A board must be at least this many days old (board day <= currentDay - 3). Today's post
 * plays board currentDay - 1 and yesterday's post (board currentDay - 2) still earns
 * leaderboard credit, so time attack never reveals an answer that is still worth points.
 */
export const TIME_ATTACK_MIN_BOARD_AGE = 3
/** Characters a guess may have (same as the core guess limit). */
export const TIME_ATTACK_GUESS_MAX = 40
/** Personal bests kept per player (most recent boards). */
export const TIME_ATTACK_BESTS_MAX = 60
/** Personal bests returned by the Me route. */
export const TIME_ATTACK_BESTS_SHOWN = 20

/** Newest board day time attack may use; negative when there is none yet. */
export function newestTimeAttackDay(currentDay: number): number {
  return currentDay - TIME_ATTACK_MIN_BOARD_AGE
}

/** One tile as the player sees it. Hidden tiles have label/share null. */
export type TimeAttackTile = {
  rank: number
  label: string | null
  share: number | null
  found: boolean
}

/** A personal best on one board. */
export type TimeAttackBest = {
  /** Board day. */
  day: number
  prompt: string
  /** Sum of the shares found. */
  score: number
  /** Tiles found. */
  found: number
  /** Tiles on the board at the time. */
  tiles: number
  /** Sum of all shares on the board (a full clear). */
  maxScore: number
  /** Time to find every tile; null unless the board was cleared. */
  clearMs: number | null
  /** Epoch ms of the run. */
  at: number
}

export type TimeAttackMeRsp = {
  signedIn: boolean
  /** True when at least one past board can be played. */
  available: boolean
  /** Personal bests, most recent first (at most TIME_ATTACK_BESTS_SHOWN). */
  bests: TimeAttackBest[]
  /** Runs finished in total (kept while the player keeps playing). */
  played: number
}

export type TimeAttackStartReq = {
  /** Replay this board day; omit for a random past board. */
  day?: number
  /** Board day to avoid when picking at random (the one just played). */
  exclude?: number
}

export type TimeAttackStartRsp = {
  sessionId: string
  day: number
  prompt: string
  /** Built from pre-written seed answers, not real votes. Must be labelled. */
  seeded: boolean
  totalAnswers: number
  /** Hidden tiles (rank only). */
  tiles: TimeAttackTile[]
  durationMs: number
  /** Time left as the server sees it; the client counts down from this. */
  remainingMs: number
  /** Personal best on this board, if any. */
  best: TimeAttackBest | null
}

export type TimeAttackGuessReq = {sessionId: string; guess: string}

/**
 * hit: new tile found · repeat: already found / already missed (free) · miss: wrong (free,
 * but counted) · invalid: empty or unusable · expired: the run is over (see `done`).
 */
export type TimeAttackGuessResult =
  | 'hit'
  | 'miss'
  | 'repeat'
  | 'invalid'
  | 'expired'

export type TimeAttackFinishReason = 'cleared' | 'time' | 'quit'

/** The end of a run. */
export type TimeAttackResult = {
  sessionId: string
  day: number
  prompt: string
  seeded: boolean
  reason: TimeAttackFinishReason
  score: number
  maxScore: number
  found: number
  /** Tiles on the board. */
  total: number
  misses: number
  guesses: number
  /** Time used (the full duration when the clock ran out). */
  elapsedMs: number
  /** Every tile revealed; `found` marks the player's. */
  tiles: TimeAttackTile[]
  /** Personal best on this board after this run. */
  best: TimeAttackBest | null
  /** Best before this run. */
  previousBest: TimeAttackBest | null
  newBest: boolean
}

export type TimeAttackGuessRsp = {
  result: TimeAttackGuessResult
  /** Index into the tiles of a hit (or the already-found tile of a repeat). */
  tileIndex: number | null
  /** The found tile, revealed (hits and repeats of a found tile). */
  tile: TimeAttackTile | null
  score: number
  found: number
  misses: number
  remainingMs: number
  /** Set when the run ended (board cleared or time up). */
  done: TimeAttackResult | null
}

export type TimeAttackFinishReq = {sessionId: string}

/**
 * Pure: whether run `a` beats best `b`: higher score, then more tiles, then a faster clear.
 */
export function isBetterRun(
  a: Pick<TimeAttackBest, 'score' | 'found' | 'clearMs'>,
  b: Pick<TimeAttackBest, 'score' | 'found' | 'clearMs'> | null,
): boolean {
  if (!b) return true
  if (a.score !== b.score) return a.score > b.score
  if (a.found !== b.found) return a.found > b.found
  if (a.clearMs === null) return false
  return b.clearMs === null || a.clearMs < b.clearMs
}

/** "0:42", "1:00"; rounds up so the clock shows 0:01 until the very end. */
export function formatClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00'
  const s = Math.ceil(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** "12.3s" for clear times (tenths, truncated). */
export function formatClearTime(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'No time'
  return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`
}

// Board difficulty (feature "board-difficulty"): Easy / Medium / Hard / Brutal per board, from the
// average final score (as a share of the best possible score) and the win rate of the players who
// finished it. Hidden until BOARD_DIFFICULTY_MIN_FINISHES players finished. Contract for
// GET api/f/board-difficulty/days and StateRsp.extras['board-difficulty'].

export const BoardDifficultyEndpoint = {
  Days: 'api/f/board-difficulty/days',
} as const

/** Finishes needed before a board gets a rating. */
export const BOARD_DIFFICULTY_MIN_FINISHES = 10
/** Most post days one /days request may ask for. */
export const BOARD_DIFFICULTY_MAX_DAYS = 31

export type DifficultyLevel = 'easy' | 'medium' | 'hard' | 'brutal'

export type BoardDifficulty = {
  /** Post day the board is played on. */
  day: number
  /** Null until enough players finished. */
  level: DifficultyLevel | null
  finishers: number
  /** Average score as a whole percent of the best possible score; null with no finishers. */
  avgPct: number | null
  /** Whole percent of finishers who found every tile; null with no finishers. */
  winRate: number | null
}

export type BoardDifficultyExtras = BoardDifficulty & {needed: number}
export type BoardDifficultyDaysRsp = {days: BoardDifficulty[]}

/**
 * Pure: the level for an average score fraction and win fraction (both 0..1). Score weighs more
 * than wins because finding every tile is rare on most boards.
 */
export function levelFor(avgFrac: number, winFrac: number): DifficultyLevel {
  const a = Number.isFinite(avgFrac) ? Math.max(0, Math.min(1, avgFrac)) : 0
  const w = Number.isFinite(winFrac) ? Math.max(0, Math.min(1, winFrac)) : 0
  const ease = 0.6 * a + 0.4 * w
  if (ease >= 0.65) return 'easy'
  if (ease >= 0.45) return 'medium'
  if (ease >= 0.25) return 'hard'
  return 'brutal'
}

export const DIFFICULTY_LABELS: Readonly<Record<DifficultyLevel, string>> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
  brutal: 'Brutal',
}

// Prediction game (feature "predict"): after answering today's question a player predicts
// which answer will be #1 on tomorrow's board. Contract for POST api/f/predict/submit and
// the extras payload in StateRsp.extras.predict.

export const PredictEndpoint = {
  Submit: 'api/f/predict/submit',
} as const

/** Maximum prediction length (same as an answer). */
export const PREDICT_MAX_LENGTH = 30

/**
 * How a prediction scored once the board was built:
 * - oracle: it matched the #1 answer ("Oracle of Delphi")
 * - top: it matched another answer on the board (rank 2..board size)
 * - off: people gave that answer, but it did not make the board
 * - miss: nobody (or too few people) gave that answer
 * - void: the board was seeded (too few real answers), so nothing was scored
 */
export type PredictOutcome = 'oracle' | 'top' | 'off' | 'miss' | 'void'

/** Prediction state for the question being asked on this post (prompt of the post's day). */
export type PredictOpenView = {
  day: number
  /** True while predictions are accepted (current day, answers still open). */
  accepting: boolean
  /** True once the player answered this question (required before predicting). */
  answered: boolean
  /** The player's own prediction (only ever shown to that player). */
  mine: string | null
  /** Number of players who predicted so far. */
  predictors: number
  /** True once this day's predictions were scored (results appear on the next day's post). */
  resolved: boolean
}

/** Scored predictions for the board played on this post (prompt of the previous day). */
export type PredictResultView = {
  day: number
  prompt: string
  /** The board came from seed data: predictions were not scored. */
  seeded: boolean
  /**
   * Predictions are still being scored in the background: only `mine.text` and
   * `predictors` are meaningful (outcomes/ranks null, stats 0).
   */
  pending: boolean
  /**
   * True while the viewer has not finished this post's board: ranks / labels that would
   * spoil it are withheld (mine.outcome/rank and mostPredicted are null).
   */
  spoilerHidden: boolean
  mine: {
    text: string
    outcome: PredictOutcome | null
    rank: number | null
  } | null
  predictors: number
  /** Predictors whose pick was #1. */
  oracles: number
  /** Whole-number percent of predictors whose pick was #1. */
  oraclePct: number
  /** Predictors whose pick made the board (including #1). */
  onBoard: number
  onBoardPct: number
  /** The board answer most players predicted (board labels only, never raw user text). */
  mostPredicted: {label: string; rank: number; pct: number} | null
  /** The viewer's lifetime record (null when logged out or none yet). */
  lifetime: {made: number; oracles: number; onBoard: number} | null
}

/** StateRsp.extras.predict */
export type PredictExtras = {
  loggedIn: boolean
  open: PredictOpenView | null
  result: PredictResultView | null
}

export type PredictSubmitReq = {prediction: string}
export type PredictSubmitRsp = {prediction: string; predictors: number}

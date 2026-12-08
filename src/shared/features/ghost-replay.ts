// Ghost replay (feature "ghost-replay"): after finishing, a player can watch the day's top
// scorer's guess sequence (hit tile rank or miss, with relative timing) replayed on a ghost board.
// Contract for GET api/f/ghost-replay/top and the extras payload in
// StateRsp.extras['ghost-replay'] / GuessRsp.extras['ghost-replay'] (finish hook).

export const GhostReplayEndpoint = {
  Top: 'api/f/ghost-replay/top',
} as const

/** Most steps a replay holds (strikes are capped at 10, tiles at the board size). */
export const GHOST_MAX_STEPS = 64

/** One counted guess of a run, in order. */
export type GhostStep = {
  /** 1-based position in the run. */
  n: number
  outcome: 'hit' | 'miss'
  /** Current 1-based rank of the tile hit; null for a miss or a tile a mod removed since. */
  rank: number | null
  /** Label of the tile hit (only sent after the viewer finished); null for a miss. */
  label: string | null
  /** Share of the tile hit, in percent; null for a miss or a removed tile. */
  share: number | null
  /** Milliseconds since the run's first guess; null when the timing was not recorded. */
  t: number | null
}

export type GhostRun = {
  /** Reddit username of the player, or null when unknown. */
  username: string | null
  /** True when this run belongs to the viewer. */
  isYou: boolean
  /** Final score as stored on the leaderboard (after hints/hard-mode adjustments). */
  score: number
  status: 'won' | 'lost'
  /** Strikes this run allowed (hard mode / subreddit settings may differ per player). */
  strikesMax: number
  /** Time from first to last guess in ms; null when timings are missing. */
  durationMs: number | null
  steps: GhostStep[]
}

/** GET api/f/ghost-replay/top. */
export type GhostReplayRsp = {
  postDay: number
  /** Visible tiles on the board, in rank order (the ghost board's size and labels). */
  tiles: {rank: number; label: string; share: number}[]
  /** The day's top scorer's run; null when no finisher has a recorded run yet. */
  ghost: GhostRun | null
  /** The viewer's own run, for comparison; null when it was not recorded. */
  you: GhostRun | null
}

/** StateRsp.extras['ghost-replay'] (only once the viewer has finished) and the finish hook. */
export type GhostReplayExtras = {
  /** True when a top run can be replayed. */
  available: boolean
  /** Top scorer's username (null when unknown or nobody recorded). */
  username: string | null
  score: number | null
  /** Number of guesses in the top run. */
  steps: number
  /** True when the viewer is the top scorer. */
  isYou: boolean
}

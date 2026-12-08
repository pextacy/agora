// Feature "results-polish" (#47/#48): the results card shows the ADJUSTED final score (hints,
// hard mode...) that the leaderboard stores, not the raw board score. StateRsp.extras has it
// once the player's game is finished; GuessRsp.finalScore carries it when the game ends live.

export const RESULTS_POLISH_ID = 'results-polish'

export type ResultsPolishExtras = {
  /** Score stored on this post's leaderboard for the caller; null if not recorded. */
  finalScore: number | null
}

// Feature "results-polish" (#47/#48) client side: hands the adjusted final score (leaderboard
// value after hints / hard mode) to results.ts, which renders the hero, stat tile and share text.
// - live finish: GuessRsp.finalScore (emitted before the results card renders);
// - reload: StateRsp.extras['results-polish'].finalScore (emitted after the first render, so
//   setFinalScore re-renders the card when the value differs).

import type {ResultsPolishExtras} from '../../shared/features/results-polish.ts'
import {RESULTS_POLISH_ID} from '../../shared/features/results-polish.ts'
import {setFinalScore} from '../results.ts'
import {registerFeature} from './registry.ts'

registerFeature({
  id: RESULTS_POLISH_ID,
  onState(state, ctx) {
    const x = ctx.extras<ResultsPolishExtras>(RESULTS_POLISH_ID)
    const done = state.guess && state.guess.status !== 'playing'
    setFinalScore(
      state.day,
      done && typeof x?.finalScore === 'number' ? x.finalScore : null,
    )
  },
  onGuess(rsp, ctx) {
    const day = ctx.state()?.day
    if (day === undefined) return
    if (typeof rsp.finalScore === 'number') setFinalScore(day, rsp.finalScore)
  },
})

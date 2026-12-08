// Feature "results-polish" (#47/#48) server side: exposes the caller's adjusted final score
// (the value finishGame wrote to the post leaderboard) so a reloaded results card, share text
// and announcements match the leaderboard / stats / insights. One bounded zScore read, only for
// finished games.

import {redis} from '@devvit/web/server'
import {
  RESULTS_POLISH_ID,
  type ResultsPolishExtras,
} from '../../shared/features/results-polish.ts'
import {onStateExtras} from '../hooks.ts'
import {K} from '../keys.ts'

onStateExtras(RESULTS_POLISH_ID, async c => {
  if (!c.userId || !c.guess || c.guess.status === 'playing') return undefined
  const score = await redis.zScore(K.leaderboard(c.postDay), c.userId)
  const out: ResultsPolishExtras = {
    finalScore:
      score === undefined || !Number.isFinite(score) ? null : Math.round(score),
  }
  return out
})

// The single finish path for a game: score adjustments -> leaderboard + streak -> finish hooks.
// Used by the router (guess / settle) and by features that end a game (e.g. give up).
import {context} from '@devvit/web/server'
import type {GuessView, StreakView} from '../shared/api.ts'
import type {StoredBoard} from './board.ts'
import {type Json as FeatureJson, runFinish, runScoreAdjust} from './hooks.ts'
import {recordFinish} from './scores.ts'

/**
 * Records a finished game once: applies feature score adjustments, writes the
 * leaderboard + streak, then runs finish hooks (achievements, stats...). Finish hooks run only
 * for the call that actually recorded the game.
 */
export async function finishGame(
  board: StoredBoard,
  view: GuessView,
  postDay: number,
  userId: string,
  currentDay: number,
): Promise<{
  score: number
  streak: StreakView
  extras: Record<string, FeatureJson>
}> {
  const username = context.username ?? null
  const base = {postDay, currentDay, userId, username, board, view}
  const score = await runScoreAdjust(base)
  const rec = await recordFinish(postDay, userId, username, score, currentDay)
  // A duplicate finish (double-submit, give-up racing the final guess...) must not run the
  // finish hooks twice; it reports what was stored the first time.
  if (!rec.fresh) return {score: rec.score, streak: rec.streak, extras: {}}
  const extras = await runFinish({...base, score, streak: rec.streak})
  return {score, streak: rec.streak, extras}
}

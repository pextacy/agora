// Feature "leaderboards" (client): feeds the post/day context to the tabbed leaderboard
// (src/client/leaderboard.ts) and marks the weekly / all-time boards stale after a finish.
import {invalidateLeaderboards, setLeaderboardContext} from '../leaderboard.ts'
import {registerFeature} from './registry.ts'

registerFeature({
  id: 'leaderboards',
  onState(state) {
    setLeaderboardContext({
      postDay: state.day,
      currentDay: state.currentDay,
      loggedIn: state.username !== null,
    })
  },
  onFinish() {
    invalidateLeaderboards()
  },
})

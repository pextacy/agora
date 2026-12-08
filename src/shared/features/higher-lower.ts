// Higher or lower (feature "higher-lower"): a practice mini-game built from past boards. Two
// answers from archived boards are shown; the player picks the one that got the bigger share of
// its crowd. A run goes on until the first wrong pick. Shares stay on the server until a pick
// is made. Runs never touch streaks or leaderboards; only a personal best is kept.

export const HigherLowerEndpoint = {
  /** GET -> HigherLowerMeRsp. */
  Me: 'api/f/higher-lower/me',
  /** POST {} -> HigherLowerStartRsp. */
  Start: 'api/f/higher-lower/start',
  /** POST HigherLowerPickReq -> HigherLowerPickRsp. */
  Pick: 'api/f/higher-lower/pick',
} as const

/** One answer card. The share is hidden until the pick is made. */
export type HigherLowerCard = {
  label: string
  prompt: string
  /** Board day the answer comes from. */
  day: number
}

export type HigherLowerRound = {a: HigherLowerCard; b: HigherLowerCard}

export type HigherLowerSide = 'a' | 'b'

export type HigherLowerMeRsp = {
  signedIn: boolean
  /** True when past boards exist to play with. */
  available: boolean
  best: number
  played: number
}

export type HigherLowerStartRsp = {
  sessionId: string
  round: HigherLowerRound
  streak: number
  best: number
}

export type HigherLowerPickReq = {
  sessionId: string
  pick: HigherLowerSide
  /** The streak the pick was made at; a stale or doubled pick is refused. */
  round?: number
}

export type HigherLowerPickRsp = {
  correct: boolean
  /** Revealed shares of the round just played. */
  shares: {a: number; b: number}
  streak: number
  /** True when the run ended with this pick. */
  done: boolean
  best: number
  newBest: boolean
  /** The next round, or null when the run is over. */
  next: HigherLowerRound | null
}

/** Pure: the side with the bigger share (shares of a round never tie). */
export function higherSide(a: number, b: number): HigherLowerSide {
  return a > b ? 'a' : 'b'
}

/** Pure: short result line for a finished run. */
export function higherLowerSummary(streak: number): string {
  if (streak === 0) return 'No correct picks this time.'
  return `${streak} correct ${streak === 1 ? 'pick' : 'picks'} in a row.`
}

// Reverse Agora (feature "reverse-agora"): a daily practice quiz built from past boards. Each
// round shows a past board's revealed answers and four prompts; the player picks the prompt that
// produced them. Everyone gets the same five rounds each day. Which option is right stays on the
// server until the player picks. No effect on streaks or leaderboards.

export const ReverseAgoraEndpoint = {
  /** GET -> ReverseAgoraTodayRsp. */
  Today: 'api/f/reverse-agora/today',
  /** POST ReverseAgoraPickReq -> ReverseAgoraPickRsp. */
  Pick: 'api/f/reverse-agora/pick',
} as const

export const REVERSE_AGORA_ROUNDS = 5
export const REVERSE_AGORA_OPTIONS = 4

export type ReverseAgoraTile = {label: string; share: number}

export type ReverseAgoraRound = {
  index: number
  /** True when the board was built from sample answers. */
  seeded: boolean
  tiles: ReverseAgoraTile[]
  /** Candidate prompts, one of which produced the tiles. */
  options: string[]
}

export type ReverseAgoraResult = {
  choice: number
  correct: boolean
  /** Index of the right option. */
  answer: number
}

export type ReverseAgoraStats = {
  /** Daily sets finished. */
  days: number
  /** Best score on one day. */
  bestScore: number
  /** Days with every round right. */
  perfect: number
}

export type ReverseAgoraTodayRsp = {
  signedIn: boolean
  /** False when there are not enough past boards yet. */
  available: boolean
  /** Game day the set belongs to. */
  day: number
  rounds: ReverseAgoraRound[]
  /** The player's picks so far, in round order. */
  results: ReverseAgoraResult[]
  score: number
  done: boolean
  stats: ReverseAgoraStats | null
}

export type ReverseAgoraPickReq = {round: number; choice: number}

export type ReverseAgoraPickRsp = {
  result: ReverseAgoraResult
  score: number
  done: boolean
  stats: ReverseAgoraStats | null
}

/** Pure: share text for a finished set, one square per round. */
export function reverseAgoraShare(
  results: readonly ReverseAgoraResult[],
  total: number,
): string {
  const score = results.filter(r => r.correct).length
  const squares = results.map(r => (r.correct ? '🟩' : '⬛')).join('')
  return `Reverse Agora ${score}/${total} ${squares}`
}

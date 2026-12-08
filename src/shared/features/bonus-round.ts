// Bonus round (feature "bonus-round"): after finishing today's board, one shot at naming the #1
// answer of a past board (the same past board for everyone today). Contract for
// POST api/f/bonus-round/guess and the extras payload in StateRsp.extras['bonus-round'] /
// GuessRsp.extras['bonus-round'] (finish hook).

export const BonusRoundEndpoint = {
  Guess: 'api/f/bonus-round/guess',
} as const

/** Longest bonus guess accepted (same as a normal guess; limits.guessMaxLength). */
export const BONUS_GUESS_MAX_LENGTH = 40

export type BonusGuessReq = {guess: string}

/** The past board picked for today's bonus round (its answers stay hidden until the shot). */
export type BonusRoundView = {
  /** Post day the bonus round belongs to (one round per day). */
  postDay: number
  /** Day whose answers built the past board (its post was day + 1). */
  sourceDay: number
  prompt: string
  /** True when that board came from pre-written seed data. */
  seeded: boolean
  /** Number of tiles on that board. */
  tiles: number
}

/** The player's one shot, once taken. */
export type BonusAttemptView = {
  /** The guess as typed (display-cleaned). */
  guess: string
  correct: boolean
  /** 1-based rank of the tile the guess matched on the past board, or null for none. */
  rank: number | null
  /** The past board's #1 answer (revealed after the shot). */
  answer: string
  /** Share (percent) of that #1 answer. */
  share: number
  at: number
}

/** The player's own all-time bonus record. */
export type BonusRecordView = {
  /** Bonus badges earned (correct bonus rounds). */
  badges: number
  /** Bonus rounds played. */
  plays: number
  /** Consecutive days with a correct bonus round (ends on a miss or a skipped day). */
  streak: number
  best: number
}

/** StateRsp.extras['bonus-round'] and GuessRsp.extras['bonus-round'] (on finish). */
export type BonusRoundExtras = {
  /** True when a bonus round exists for this post today (a past board was found). */
  available: boolean
  /** True once the player's game on this board is over (the bonus card is shown). */
  unlocked: boolean
  /** Today's bonus board; null unless available and unlocked. */
  round: BonusRoundView | null
  attempt: BonusAttemptView | null
  record: BonusRecordView
}

export type BonusGuessRsp = {
  attempt: BonusAttemptView
  extras: BonusRoundExtras
  /** True when this shot earned a new bonus badge. */
  badgeEarned: boolean
}

export const emptyBonusRecord = (): BonusRecordView => ({
  badges: 0,
  plays: 0,
  streak: 0,
  best: 0,
})

/** Runtime check for a payload from the server (client side). */
export function isBonusRoundExtras(v: unknown): v is BonusRoundExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<BonusRoundExtras>
  return (
    typeof x.available === 'boolean' &&
    typeof x.unlocked === 'boolean' &&
    !!x.record &&
    typeof x.record === 'object' &&
    typeof x.record.badges === 'number'
  )
}

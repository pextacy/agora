// First guess (feature "first-guess"): what everyone opened with on a board. Once your game is over
// you see where your first guess landed and the most common first guesses (top tiles plus a "miss"
// bucket). Contract for GET api/f/first-guess/card and the extras payload.

export const FirstGuessEndpoint = {
  Card: 'api/f/first-guess/card',
} as const

/** Tile rows listed on the card. */
export const FIRST_GUESS_TOP = 5

export type FirstGuessRow = {
  /** 1-based tile rank; null for the miss bucket. */
  rank: number | null
  /** Tile label; null for the miss bucket. */
  label: string | null
  count: number
  /** Whole percent of all recorded first guesses. */
  pct: number
}

export type FirstGuessCard = {
  /** First guesses recorded on this board. */
  total: number
  /** Most common first-guess tiles, most popular first. */
  top: FirstGuessRow[]
  /** Openers that missed. */
  miss: FirstGuessRow
  /** Your own opener; null when unknown (or its tile was hidden by moderators). */
  yours: FirstGuessRow | null
}

export type FirstGuessExtras = {card: FirstGuessCard | null}
export type FirstGuessCardRsp = {card: FirstGuessCard}

/** Pure: whole percent, 0 when the total is 0. */
export function pctOf(count: number, total: number): number {
  if (!(total > 0) || !(count > 0)) return 0
  return Math.round((count / total) * 100)
}

/** Pure: "Your first guess hit tile #1, like 41% of players." */
export function yoursLine(card: FirstGuessCard): string | null {
  const y = card.yours
  if (!y) return null
  const like = y.count > 1 ? `, like ${y.pct}% of players` : ''
  if (y.rank === null) {
    return y.count > 1
      ? `Your first guess missed, like ${y.pct}% of players.`
      : 'Your first guess missed.'
  }
  return `Your first guess hit tile #${y.rank}${like}.`
}

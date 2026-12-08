// Tile find rates (feature "tile-find-rates"): contract for GET api/f/tile-find-rates/today and
// the extras payload in StateRsp.extras / GuessRsp.extras['tile-find-rates'] (finished players
// only). Also the pure wording helpers the client and tests share.

export const TileFindRatesEndpoint = {
  Today: 'api/f/tile-find-rates/today',
} as const

/** A tile you found is a "rare find" when strictly fewer than this share of finishers found it. */
export const RARE_FIND_PERCENT = 25

/** One visible tile of the board with how many finishers found it. */
export type TileFindRate = {
  /** 1-based rank on the board. */
  rank: number
  label: string
  /** Whole-number percent of all answers (the tile's points). */
  share: number
  /** Finishers who found this tile. */
  finds: number
  /** Whole-number percent of finishers who found it (0–100). */
  percent: number
  /** True when you found it. */
  mine: boolean
  /** You found it and fewer than RARE_FIND_PERCENT% of finishers did. */
  rare: boolean
  /**
   * Average wrong guesses players had made before finding this tile (one decimal);
   * null when no find of it has miss data yet.
   */
  avgMissesBefore: number | null
}

/** StateRsp.extras / GuessRsp.extras['tile-find-rates'] and the Today route body. */
export type TileFindRatesView = {
  /** Post day the rates belong to. */
  postDay: number
  /** Players who finished this board (you included). */
  finishers: number
  /** Visible tiles in board order. */
  tiles: TileFindRate[]
  /** Number of your rare finds. */
  rareCount: number
  /** Threshold used for `rare` (percent). */
  rareThreshold: number
}

export type TileFindRatesRsp = {rates: TileFindRatesView}

/** Percent rounded to a whole number, clamped to 0..100 (0 when there is no denominator). */
export function percentOf(part: number, whole: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((100 * part) / whole)))
}

/** True when `finds` out of `finishers` is strictly under RARE_FIND_PERCENT percent. */
export function isRare(finds: number, finishers: number): boolean {
  if (finishers <= 0) return false
  return finds * 100 < RARE_FIND_PERCENT * finishers
}

/** "found by 42% of players" style label for one tile. */
export function findRateText(t: TileFindRate, finishers: number): string {
  if (finishers <= 1) {
    return t.mine ? 'found by you so far' : 'not found yet'
  }
  if (t.finds === 0) return 'found by nobody yet'
  return `found by ${t.percent}% of players`
}

/** One-line summary for the card (also read by screen readers). */
export function summaryText(v: TileFindRatesView): string {
  if (v.finishers <= 1) {
    return 'You are the first to finish this board. Check back later to see which answers people find.'
  }
  if (v.rareCount === 0) {
    const mine = v.tiles.filter(t => t.mine).length
    return mine === 0
      ? `${v.finishers} players finished. Here is what everyone found.`
      : `${v.finishers} players finished. No rare finds for you today.`
  }
  return `${v.rareCount} rare ${v.rareCount === 1 ? 'find' : 'finds'}: you found ${v.rareCount === 1 ? 'an answer' : 'answers'} fewer than ${v.rareThreshold}% of players got.`
}

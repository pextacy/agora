/** A group of answers that the pipeline considers the same thing. */
export type Cluster = {
  /** Canonical normalised key (output of canonical(normalise(x)) for the representative). */
  key: string
  /** Human label: the most common raw spelling (display-cleaned). Ties -> shortest, then alphabetical. */
  label: string
  count: number
  /** Normalised variant keys merged into this cluster -> count. Used as aliases for guess matching. */
  variants: Record<string, number>
}

/** Moderator decisions for one day's answers, keyed by cluster key. */
export type ModDecisions = {
  /** Cluster keys removed from the board entirely. */
  rejected: string[]
  /** [fromKey, intoKey] pairs: merge cluster `from` into cluster `into`. */
  merges: [string, string][]
}

/** A tile as stored server-side (with answers and aliases). */
export type StoredTile = {
  key: string
  label: string
  count: number
  /** Whole-number percent of totalAnswers. */
  share: number
  /** Normalised keys that should match this tile when guessed (includes key). */
  aliases: string[]
}

export type BuiltBoard = {
  tiles: StoredTile[]
  /** Count of all valid answers (denominator for shares). */
  total: number
  /** All clusters after mod decisions, ranked (for "your answer was #N"). */
  ranked: Cluster[]
}

// Mystery tile (feature "mystery-tile"): contract for GET api/f/mystery-tile/status and the
// extras payload in StateRsp.extras['mystery-tile'] / GuessRsp.extras['mystery-tile'].
//
// Every board has one deterministic "mystery" tile (picked from a hash of the board day, never
// rank #1). Finding it adds MYSTERY_BONUS_RATE of its share to the final score. Its identity is
// hidden until the player finds it or the game ends.

export const MysteryTileEndpoint = {
  Status: 'api/f/mystery-tile/status',
} as const

/** Fraction of the mystery tile's share added to the final score when it is found. */
export const MYSTERY_BONUS_RATE = 0.5

/** Teaser shown while the mystery tile is still hidden. */
export const MYSTERY_HINT = 'One tile hides a ✨ bonus'

/** Bonus points for finding a tile with `share` percent (at least 1 for any positive share). */
export function mysteryBonus(share: number | null | undefined): number {
  if (typeof share !== 'number' || !Number.isFinite(share) || share <= 0) {
    return 0
  }
  return Math.max(1, Math.round(share * MYSTERY_BONUS_RATE))
}

/** StateRsp.extras['mystery-tile'] and GuessRsp.extras['mystery-tile']. */
export type MysteryTileExtras = {
  /** Teaser text (always present). */
  hint: string
  /** Bonus rate, e.g. 0.5 for +50% of the tile's share. */
  rate: number
  /** True once the identity is known to this player (found it, or the game is over). */
  revealed: boolean
  /** Current 1-based rank of the mystery tile; null while hidden or if a mod removed it. */
  rank: number | null
  /** Label of the mystery tile; null while hidden. */
  label: string | null
  /** True when this player found the mystery tile. */
  found: boolean
  /** Bonus the tile is worth; null while hidden (it would give away the share). */
  bonus: number | null
  /** Bonus this player earned (0 unless found). */
  earned: number
  /** True on the guess response whose guess just found the mystery tile. */
  justFound: boolean
  /** True on the finish response: `earned` was added to the final score. */
  final: boolean
  /** True when a moderator removed the mystery tile from the board. */
  removed: boolean
  /** Players who have found today's mystery tile; null while hidden. */
  finders: number | null
}

/** GET api/f/mystery-tile/status. `mystery` is null when the board has no mystery tile. */
export type MysteryTileStatusRsp = {
  postDay: number
  status: 'none' | 'playing' | 'won' | 'lost'
  mystery: MysteryTileExtras | null
}

/** Runtime shape check for extras arriving from the server. */
export function isMysteryTileExtras(v: unknown): v is MysteryTileExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<MysteryTileExtras>
  return (
    typeof x.hint === 'string' &&
    typeof x.revealed === 'boolean' &&
    typeof x.found === 'boolean' &&
    typeof x.earned === 'number' &&
    (x.rank === null || typeof x.rank === 'number')
  )
}

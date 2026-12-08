// Tile breakdown (feature "tile-breakdown"): once a player's game is over, tapping a tile shows the
// spellings the crowd typed that were merged into that answer. Contract for
// GET api/f/tile-breakdown/board.

export const TileBreakdownEndpoint = {
  Board: 'api/f/tile-breakdown/board',
} as const

/** Most spellings listed per tile. */
export const TILE_BREAKDOWN_TOP = 10
/** A spelling needs this many players to be listed (one troll cannot put text on screen). */
export const TILE_BREAKDOWN_MIN_COUNT = 2

export type TileSpelling = {text: string; count: number}

export type TileBreakdownTile = {
  /** 1-based rank on the board as the player sees it. */
  rank: number
  label: string
  /** Answers recorded for this tile. */
  total: number
  /** Different spellings recorded (listed or not). */
  distinct: number
  spellings: TileSpelling[]
  /** Answers not listed (rare spellings or past the top list). */
  others: number
}

export type TileBreakdownView = {
  /** Day whose answers built the board. */
  boardDay: number
  /** False when no spellings were recorded (seeded board, or built before this feature). */
  available: boolean
  tiles: TileBreakdownTile[]
}

export type TileBreakdownRsp = {breakdown: TileBreakdownView}

/** "3 spellings" / "1 spelling". */
export function spellingsLabel(n: number): string {
  return `${n} spelling${n === 1 ? '' : 's'}`
}

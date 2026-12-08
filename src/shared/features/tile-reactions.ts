// Tile reactions (feature "tile-reactions"): after finishing a game, players react to revealed
// tiles with one of five emojis (one reaction per tile per player, changeable or removable).
// Contract for POST api/f/tile-reactions/react, GET api/f/tile-reactions/summary and the extras
// payload in StateRsp.extras['tile-reactions'] / GuessRsp.extras['tile-reactions'].

export const TileReactionsEndpoint = {
  React: 'api/f/tile-reactions/react',
  Summary: 'api/f/tile-reactions/summary',
} as const

export type TileReactionId = 'laugh' | 'mindblown' | 'clap' | 'think' | 'skull'

export type TileReactionDef = {
  id: TileReactionId
  emoji: string
  /** Accessible name, e.g. "Funny". */
  label: string
}

/** The five reactions in display order. */
export const TILE_REACTIONS: readonly TileReactionDef[] = [
  {id: 'laugh', emoji: '😂', label: 'Funny'},
  {id: 'mindblown', emoji: '🤯', label: 'Mind-blowing'},
  {id: 'clap', emoji: '👏', label: 'Well played'},
  {id: 'think', emoji: '🤔', label: 'Hmm'},
  {id: 'skull', emoji: '💀', label: 'Dead'},
]

export const TILE_REACTION_IDS: readonly TileReactionId[] = TILE_REACTIONS.map(
  r => r.id,
)

export function isTileReactionId(v: unknown): v is TileReactionId {
  return (
    typeof v === 'string' &&
    (TILE_REACTION_IDS as readonly string[]).includes(v)
  )
}

export function tileReactionDef(id: TileReactionId): TileReactionDef {
  return (
    TILE_REACTIONS.find(r => r.id === id) ??
    (TILE_REACTIONS[0] as TileReactionDef)
  )
}

export type TileReactionCounts = Record<TileReactionId, number>

export function emptyTileReactionCounts(): TileReactionCounts {
  return {laugh: 0, mindblown: 0, clap: 0, think: 0, skull: 0}
}

/** One revealed tile with the crowd's reactions. */
export type TileReactionTile = {
  /** 1-based rank on the board, as in GuessView.tiles. */
  rank: number
  label: string
  /** Whole-number percent of answers, as on the board. */
  share: number
  /** True when this player found the tile. */
  found: boolean
  counts: TileReactionCounts
  /** Sum of counts. */
  total: number
  /** This player's reaction, or null. */
  mine: TileReactionId | null
}

/** StateRsp.extras['tile-reactions'] / GuessRsp.extras['tile-reactions'] (only once the game is over). */
export type TileReactionsExtras = {
  /** True when this player may react (finished the game on this post). */
  canReact: boolean
  tiles: TileReactionTile[]
  /** All reactions on visible tiles. */
  totalReactions: number
}

export type TileReactReq = {
  /** 1-based rank of the tile, as shown. */
  rank: number
  /** The tile's label as shown, so a board changed by mods meanwhile is detected. */
  label?: string
  /** The reaction to set, or null to clear it. */
  reaction: TileReactionId | null
}

export type TileReactRsp = {extras: TileReactionsExtras}
export type TileReactionsSummaryRsp = {extras: TileReactionsExtras}

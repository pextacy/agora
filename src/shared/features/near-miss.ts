// Feature "near-miss": answers that just missed the board (ranks 9–40 of a real board).
// Contract for StateRsp.extras['near-miss'], GuessRsp.extras['near-miss'] and the
// api/f/near-miss/* endpoints.

export const NearMissEndpoint = {
  /** GET: long tail of the viewed post's board. The player's game must be over (mods: always). */
  List: 'api/f/near-miss/list',
  /** POST {key} — moderators only: hides one long-tail answer for the viewed post's board. */
  Remove: 'api/f/near-miss/remove',
} as const

/** Lowest rank kept in the long tail (inclusive). */
export const NEAR_MISS_MAX_RANK = 40

/** Summary shown with every state / guess response. */
export type NearMissState = {
  /** Day whose answers built the board (post day - 1). */
  boardDay: number
  /** True for seeded boards: they never have a long tail. */
  seeded: boolean
  /** Number of visible long-tail answers stored for this board (0 = nothing to show). */
  count: number
  /** First rank of the long tail (normally boardSize + 1). Null when count is 0. */
  fromRank: number | null
}

/** A miss that matched a long-tail answer. */
export type NearMissHit = {
  rank: number
  label: string
  /** Whole-number percent of all valid answers (0 means under 1%). */
  share: number
  count: number
}

/** GuessRsp.extras['near-miss']: the state summary plus the near miss of this guess, if any. */
export type NearMissGuessExtras = NearMissState & {close: NearMissHit | null}

export type NearMissEntry = {
  rank: number
  /** Cluster key (used by moderators to remove an entry). */
  key: string
  label: string
  count: number
  share: number
  /** True when one of this player's misses matched this answer. */
  guessed: boolean
}

export type NearMissListRsp = {
  boardDay: number
  prompt: string
  seeded: boolean
  /** Valid answers the board was built from (denominator of shares). */
  total: number
  /** Number of tiles on the board (ranks 1..boardTiles). */
  boardTiles: number
  entries: NearMissEntry[]
  /** Answers hidden by moderators (count only). */
  removed: number
  isMod: boolean
}

export type NearMissRemoveReq = {key: string}
export type NearMissRemoveRsp = {ok: true; removed: number; count: number}

/** "3%" or "<1%" for a whole-number share. */
export function nearMissShareText(share: number, count: number): string {
  if (share <= 0 && count > 0) return '<1%'
  return `${Math.max(0, Math.round(share))}%`
}

// Author impact (feature "author-impact"): for a player whose answer to yesterday's prompt became a
// tile on today's board, how many players have found that tile so far. Contract for
// GET api/f/author-impact/me and StateRsp.extras / GuessRsp.extras['author-impact'].

export const AuthorImpactEndpoint = {
  Me: 'api/f/author-impact/me',
} as const

export type AuthorImpact = {
  /** 1-based rank of the tile your answer built. */
  rank: number
  label: string
  /** Your own answer as you typed it (display-cleaned). */
  answer: string
  /** Other players whose answers landed in the same group. */
  coAuthors: number
  /** Players who found the tile so far. */
  finds: number
  /** True when you found your own tile in today's game. */
  youFound: boolean
}

/** Extras payload: null when your answer is not on the board (or the game is not over). */
export type AuthorImpactExtras = {impact: AuthorImpact | null}
export type AuthorImpactRsp = AuthorImpactExtras

/** Pure: the headline sentence. */
export function impactHeadline(i: AuthorImpact): string {
  const players = i.finds === 1 ? 'player' : 'players'
  return `Your answer built tile #${i.rank}. ${i.finds} ${players} found it so far.`
}

/** Pure: the detail line under the headline. */
export function impactDetail(i: AuthorImpact): string {
  const others =
    i.coAuthors === 0
      ? 'You were the only one to write it.'
      : `You and ${i.coAuthors} other${i.coAuthors === 1 ? '' : 's'} wrote it.`
  const own = i.youFound
    ? 'You found it today too.'
    : 'You did not find it today.'
  return `${others} ${own}`
}

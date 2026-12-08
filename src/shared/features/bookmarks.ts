// Bookmarks (feature "bookmarks"): contract for GET api/f/bookmarks/list,
// POST api/f/bookmarks/add, POST api/f/bookmarks/remove and StateRsp.extras.bookmarks.
// A bookmark points at a post day: the guess board played on that day (its prompt is the
// question asked the day before).

export const BookmarksEndpoint = {
  List: 'api/f/bookmarks/list',
  Add: 'api/f/bookmarks/add',
  Remove: 'api/f/bookmarks/remove',
} as const

/** Most bookmarks one player can keep. */
export const BOOKMARKS_MAX = 100

/** One bookmarked board as the player sees it. */
export type BookmarkView = {
  /** Post day the board was played on. */
  day: number
  /** The question the board answers. */
  prompt: string
  /** True when the board was built from pre-written seed data. */
  seeded: boolean
  /** The player's final score that day, or null if unknown (not finished, or expired). */
  score: number | null
  /** Epoch ms when the bookmark was made. */
  at: number
  /** Link to that day's post, or null if unknown. */
  postUrl: string | null
}

/** StateRsp.extras.bookmarks (logged-in players on a post with a board). */
export type BookmarksExtras = {
  day: number
  bookmarked: boolean
  count: number
  max: number
}

/** POST bodies for add/remove; `day` defaults to the requesting post's day. */
export type BookmarkReq = {day?: number}

export type BookmarksListRsp = {bookmarks: BookmarkView[]; max: number}

export type BookmarkAddRsp = {
  bookmark: BookmarkView
  count: number
  max: number
  /** False when the board was already bookmarked (idempotent add). */
  added: boolean
}

export type BookmarkRemoveRsp = {
  day: number
  /** False when there was nothing to remove. */
  removed: boolean
  count: number
  max: number
}

/** Valid post day for a bookmark: a positive safe integer. */
export function isBookmarkDay(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

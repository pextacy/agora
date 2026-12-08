// Archive + practice mode (feature "archive"): contract for GET api/f/archive/list and
// POST api/f/archive/practice. Archive entries are keyed by the day the question was
// asked (the board's day); that board was played on the post of day + 1.
import type {GuessResult, GuessView} from '../api.ts'

export const ArchiveEndpoint = {
  List: 'api/f/archive/list',
  Practice: 'api/f/archive/practice',
} as const

/** Archive entries per page. */
export const ARCHIVE_PAGE_SIZE = 10

/** The player's real (non-practice) game on the post that played this board. */
export type ArchiveRealStatus =
  /** Logged out, or the player never guessed on that post. */
  | 'none'
  /** Started on that post but not finished. */
  | 'playing'
  /** Finished (won or lost); `myScore` holds the leaderboard score. */
  | 'finished'

export type ArchiveDay = {
  /** Day the question was asked (the board's day). */
  day: number
  /** Day of the post that played this board (day + 1). */
  postDay: number
  prompt: string
  /** Built from pre-written seed answers, not real votes. Must be labelled. */
  seeded: boolean
  /** Valid answers the board was built from. */
  totalAnswers: number
  /** Tiles on the board (after mod removals). */
  tiles: number
  /** Players on that post's leaderboard; null when the records have expired. */
  players: number | null
  /** The player's leaderboard score for that board; null if not played (or logged out). */
  myScore: number | null
  realStatus: ArchiveRealStatus
  /** Permalink of the post that played this board, if known. */
  postUrl: string | null
  /**
   * False while that post still earns weekly / all-time credit (yesterday's board):
   * practice reveals answers, so it opens after the next rollover.
   */
  practiceOpen: boolean
}

export type ArchiveListRsp = {
  signedIn: boolean
  currentDay: number
  days: ArchiveDay[]
  /** Pass as `before` to load the next (older) page; null when there is nothing older. */
  nextBefore: number | null
}

/**
 * Practice progress. Held by the client (practice is stateless on the server and
 * has no streak/leaderboard effects); the server re-validates it on every call.
 */
export type PracticeState = {
  /** Keys of the tiles found, in order. */
  found: string[]
  /** Wrong guesses as typed (trimmed). */
  misses: string[]
  history: ('hit' | 'miss')[]
  /** True once the player chose "Reveal the board". */
  gaveUp: boolean
}

export type PracticeReq = {
  /** Board day (ArchiveDay.day). */
  day: number
  /** Progress so far; omit/null to start fresh. */
  state?: PracticeState | null
  /** A guess to apply. Omit to just load the board. */
  guess?: string
  /** Ends the practice game and reveals the board. */
  giveUp?: boolean
}

export type PracticeRsp = {
  day: number
  postDay: number
  /** Outcome of `guess`; null when no guess was sent. */
  result: GuessResult | null
  /** Visible tile index of a hit / repeated hit. */
  tileIndex: number | null
  /** The practice board (strikesMax = the standard strikes; hidden tiles null while playing). */
  view: GuessView
  /** Store this and send it back with the next call. */
  state: PracticeState
  myScore: number | null
  realStatus: ArchiveRealStatus
  postUrl: string | null
}

// Hall of Quotes (feature "hall-of-quotes"): moderators feature up to HALL_MAX_PER_DAY standout
// rare answers from the day that just closed. Featured answers are shown anonymously in a header
// card on the post where that day's board is played, and in a hub archive.
// Contract for the api/f/hall-of-quotes/* endpoints and StateRsp.extras['hall-of-quotes'].

export const HALL_OF_QUOTES_ID = 'hall-of-quotes'

export const HallOfQuotesEndpoint = {
  /** GET (mods only) -> HallCandidatesRsp for the day that just closed. */
  Candidates: 'api/f/hall-of-quotes/candidates',
  /** POST HallFeatureReq (mods only) -> HallActionRsp */
  Feature: 'api/f/hall-of-quotes/feature',
  /** POST HallFeatureReq (mods only) -> HallActionRsp */
  Unfeature: 'api/f/hall-of-quotes/unfeature',
  /** GET ?offset=N -> HallArchiveRsp (public, newest day first). */
  Archive: 'api/f/hall-of-quotes/archive',
} as const

/** Most answers a moderator may feature for one day. */
export const HALL_MAX_PER_DAY = 3
/** An answer group qualifies as "rare" when at most this many players gave it. */
export const HALL_RARE_MAX_COUNT = 2
/** Most candidates listed to a moderator (rarest first). */
export const HALL_CANDIDATES_MAX = 300
/** Days per archive page. */
export const HALL_ARCHIVE_PAGE = 10
/** Longest candidate id (cluster key) accepted from a client. */
export const HALL_ID_MAX = 120

/** One featured answer, shown without any author. */
export type HallQuoteView = {
  /** Stable id within the day (send back to unfeature). */
  id: string
  text: string
}

/** Featured answers of one closed day. */
export type HallDayView = {
  /** Day whose answers these are (played as a board on day + 1). */
  day: number
  prompt: string
  quotes: HallQuoteView[]
}

/** StateRsp.extras['hall-of-quotes']. */
export type HallOfQuotesExtras = {
  /** Answers day of the board shown on the viewed post (postDay - 1). */
  day: number
  prompt: string
  quotes: HallQuoteView[]
  /** The requester moderates the subreddit (UI hint only; routes re-check). */
  isMod: boolean
  /** Viewing today's post, so the quotes shown here can still be curated. */
  canCurate: boolean
}

/** A rare answer a moderator can feature. */
export type HallCandidateView = {
  id: string
  text: string
  /** Players who gave this answer (1 = unique). */
  count: number
  featured: boolean
}

export type HallCandidatesRsp = {
  day: number
  prompt: string
  /** Valid answers that day. */
  totalAnswers: number
  candidates: HallCandidateView[]
  /** Rare answers that exist beyond the listed ones. */
  more: number
  featured: HallQuoteView[]
  max: number
}

export type HallFeatureReq = {day: number; id: string}
export type HallActionRsp = {
  day: number
  featured: HallQuoteView[]
  max: number
}

export type HallArchiveRsp = {
  days: HallDayView[]
  /** Days with featured quotes in total. */
  total: number
  /** Offset for the next page, or null at the end. */
  nextOffset: number | null
}

function isQuote(v: unknown): v is HallQuoteView {
  if (!v || typeof v !== 'object') return false
  const x = v as Record<string, unknown>
  return typeof x.id === 'string' && typeof x.text === 'string'
}

export function isHallDay(v: unknown): v is HallDayView {
  if (!v || typeof v !== 'object') return false
  const x = v as Record<string, unknown>
  return (
    typeof x.day === 'number' &&
    Number.isInteger(x.day) &&
    x.day > 0 &&
    typeof x.prompt === 'string' &&
    Array.isArray(x.quotes) &&
    x.quotes.every(isQuote)
  )
}

export function isHallOfQuotesExtras(v: unknown): v is HallOfQuotesExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Record<string, unknown>
  return (
    typeof x.day === 'number' &&
    typeof x.prompt === 'string' &&
    Array.isArray(x.quotes) &&
    x.quotes.every(isQuote) &&
    typeof x.isMod === 'boolean' &&
    typeof x.canCurate === 'boolean'
  )
}

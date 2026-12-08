// My answers (feature "answer-history"): contract for GET api/f/answer-history/list,
// POST api/f/answer-history/remove, POST api/f/answer-history/clear and the extras payload in
// StateRsp.extras['answer-history']. Every answer the player submitted, newest first, with where
// it ranked once that day closed.

export const AnswerHistoryEndpoint = {
  /** GET ?before=<day>&limit=<n>: one page, newest first. */
  List: 'api/f/answer-history/list',
  /** POST {day}: forget one entry. */
  Remove: 'api/f/answer-history/remove',
  /** POST {confirm: true}: forget every entry. */
  Clear: 'api/f/answer-history/clear',
} as const

/** Entries per page when the client does not ask for a size. */
export const ANSWER_HISTORY_PAGE_SIZE = 10
/** Largest page a client may ask for. */
export const ANSWER_HISTORY_MAX_PAGE = 30
/** Entries kept per player (oldest are dropped beyond this). */
export const ANSWER_HISTORY_MAX_ENTRIES = 120

/**
 * How an answer did.
 * - pending: the day is still open (results after the rollover).
 * - ranked: its group got a rank among all groups (and maybe a tile on the board).
 * - seeded: too few people answered that day, so the board used pre-written answers.
 * - unranked: its group did not make the ranking (too rare, or removed by moderators).
 * - unknown: the day closed but its result is no longer available.
 */
export type AnswerOutcome =
  | {status: 'pending'}
  | {
      status: 'ranked'
      /** Label of the group the answer fell into. */
      label: string
      /** 1-based rank among all groups (live: mod tile removals applied). */
      rank: number
      /** Whole-number percent of all answers that day. */
      share: number
      /** True when that group made the top board. */
      onBoard: boolean
    }
  | {status: 'seeded'}
  | {status: 'unranked'}
  | {status: 'unknown'}

export type AnswerHistoryItem = {
  day: number
  prompt: string
  answer: string
  /** Epoch ms the answer was accepted. */
  at: number
  outcome: AnswerOutcome
}

export type AnswerHistoryListRsp = {
  items: AnswerHistoryItem[]
  /** Entries stored for this player (all pages). */
  total: number
  /** Pass as `before` to get the next (older) page; null on the last page. */
  nextBefore: number | null
  currentDay: number
}

export type AnswerHistoryRemoveReq = {day: number}
export type AnswerHistoryRemoveRsp = {removed: boolean; total: number}
export type AnswerHistoryClearReq = {confirm: true}
export type AnswerHistoryClearRsp = {cleared: number}

/** StateRsp.extras['answer-history'] (logged-in players only). */
export type AnswerHistoryExtras = {
  /** Entries stored for this player. */
  count: number
  /** True when a newer result came in since the player last opened "My answers". */
  unseen: boolean
}

/** "#3 of all answers · 11%" style one-liner for an outcome (pure; shared by client and tests). */
export function outcomeText(o: AnswerOutcome): string {
  switch (o.status) {
    case 'pending':
      return 'Results after the day closes'
    case 'ranked': {
      const where = o.onBoard ? 'on the board' : 'off the board'
      const same = o.label.trim() !== '' ? ` as “${o.label}”` : ''
      return `#${o.rank}${same} · ${o.share}% · ${where}`
    }
    case 'seeded':
      return 'Too few answers that day for a ranking'
    case 'unranked':
      return 'Didn’t make the ranking'
    default:
      return 'Result no longer available'
  }
}

/** Short badge text for the outcome chip. */
export function outcomeBadge(o: AnswerOutcome): string {
  switch (o.status) {
    case 'pending':
      return 'Open'
    case 'ranked':
      return `#${o.rank}`
    case 'seeded':
      return 'Seeded'
    case 'unranked':
      return 'Unranked'
    default:
      return 'Unavailable'
  }
}

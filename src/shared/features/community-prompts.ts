// Community prompts (feature "community-prompts"): players suggest future questions, vote on
// them, and moderators approve the best ones into the prompt queue. Contract for the
// api/f/community-prompts/* endpoints and StateRsp.extras['community-prompts'].

export const CommunityPromptsEndpoint = {
  List: 'api/f/community-prompts/list',
  Submit: 'api/f/community-prompts/submit',
  Vote: 'api/f/community-prompts/vote',
  Withdraw: 'api/f/community-prompts/withdraw',
  Approve: 'api/f/community-prompts/approve',
  Remove: 'api/f/community-prompts/remove',
} as const

/** Longest suggestion accepted (same as a mod-queued prompt). */
export const PROMPT_SUGGESTION_MAX = 80
/** Shortest suggestion accepted (characters after cleaning). */
export const PROMPT_SUGGESTION_MIN = 10
/** Suggestions per list page. */
export const PROMPT_PAGE_SIZE = 10
/** Deepest offset a list can be paged to. */
export const PROMPT_MAX_OFFSET = 100

/** Imperative openers accepted for suggestions that do not end with "?". */
export const PROMPT_IMPERATIVES: readonly string[] = [
  'name',
  'list',
  'pick',
  'choose',
  'describe',
  'finish',
  'complete',
  'tell',
  'share',
  'guess',
  'give',
  'recommend',
  'suggest',
]

/**
 * Shape check shared by client (live hint) and server (enforced): a question ending
 * with "?" or an imperative such as "Name something you…". Returns an error message or null.
 */
export function promptShapeError(text: string): string | null {
  const t = text.trim()
  if ([...t].length < PROMPT_SUGGESTION_MIN)
    return `Make it at least ${PROMPT_SUGGESTION_MIN} characters.`
  if ([...t].length > PROMPT_SUGGESTION_MAX)
    return `Keep it to ${PROMPT_SUGGESTION_MAX} characters or fewer.`
  if (t.split(/\s+/u).filter(w => w.length > 0).length < 3)
    return 'Use at least three words.'
  if (/[?？]\s*$/u.test(t)) return null
  const first = (t.split(/\s+/u)[0] ?? '').toLowerCase().replace(/[^a-z]/gu, '')
  if (PROMPT_IMPERATIVES.includes(first)) return null
  return 'End with a question mark, or start with “Name …”.'
}

export type PromptSort = 'top' | 'new'
export type PromptStatus = 'open' | 'approved'

export type PromptSuggestionView = {
  id: string
  text: string
  /** Reddit username of the author (no u/ prefix). */
  author: string
  /** Epoch ms when it was suggested. */
  createdAt: number
  votes: number
  /** True if the viewer upvoted it. */
  voted: boolean
  /** True if the viewer wrote it. */
  mine: boolean
  status: PromptStatus
  /** Approved only: the game day it was asked on, once it was. */
  askedDay: number | null
  /** Approved only: true while it is still waiting in the prompt queue. */
  queued: boolean
}

export type PromptListRsp = {
  sort: PromptSort
  offset: number
  items: PromptSuggestionView[]
  /** Offset of the next page, or null at the end. */
  nextOffset: number | null
  /** Open suggestions in total. */
  total: number
  /** Recently approved suggestions (newest first, max 5). */
  approved: PromptSuggestionView[]
  me: PromptViewerInfo
}

export type PromptViewerInfo = {
  loggedIn: boolean
  isMod: boolean
  /** False once the viewer suggested today (one per game day). */
  canSubmit: boolean
  /** The viewer's suggestion for today, if any (open or approved). */
  todays: PromptSuggestionView | null
  /** Epoch ms when the viewer may suggest again (next rollover), if blocked by the daily limit. */
  nextAt: number | null
}

export type PromptSubmitReq = {text: string}
export type PromptSubmitRsp = {suggestion: PromptSuggestionView}

export type PromptVoteReq = {id: string}
export type PromptVoteRsp = {id: string; votes: number; voted: boolean}

export type PromptWithdrawReq = {id: string}
export type PromptWithdrawRsp = {id: string; removed: boolean}

export type PromptApproveReq = {id: string}
export type PromptApproveRsp = {
  id: string
  /** 1-based position in the prompt queue. */
  position: number
  text: string
}

export type PromptRemoveReq = {id: string}
export type PromptRemoveRsp = {id: string; removed: boolean; unqueued: boolean}

/** Credit for a community-written question. */
export type PromptCredit = {day: number; prompt: string; author: string}

/** StateRsp.extras['community-prompts']. */
export type CommunityPromptsExtras = {
  /** Credit for the question asked on this post (ask card). */
  ask: PromptCredit | null
  /** Credit for the question whose answers built this post's board. */
  board: PromptCredit | null
  /** Open suggestions right now. */
  open: number
  isMod: boolean
}

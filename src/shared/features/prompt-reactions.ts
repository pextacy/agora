// Prompt reactions (feature "prompt-reactions"): players who answered today's question rate the
// question itself with 👍 / 👎 (one vote each, changeable or clearable while answers are open).
// Contract for POST api/f/prompt-reactions/vote, GET api/f/prompt-reactions/summary (mods only)
// and the extras payload in StateRsp.extras['prompt-reactions'].

export const PromptReactionsEndpoint = {
  Vote: 'api/f/prompt-reactions/vote',
  Summary: 'api/f/prompt-reactions/summary',
} as const

/** A player's reaction to a prompt. */
export type Reaction = 'up' | 'down'

/** Days (prompts) the moderator summary covers: the current day and the ones before it. */
export const SUMMARY_DAYS = 30

/** Up/down tallies for one prompt. */
export type ReactionTally = {
  up: number
  down: number
  total: number
  /** Whole-number percent of votes that are 👍; null with no votes. */
  percent: number | null
}

/** StateRsp.extras['prompt-reactions']. */
export type PromptReactionsExtras = ReactionTally & {
  /** Day of the prompt (the ask side of the viewed post). */
  day: number
  /** This player's vote, or null when not voted / logged out. */
  mine: Reaction | null
  /** True while the prompt's answers are open (votes can be cast or changed). */
  open: boolean
  /** UI hint only: the server re-checks on the summary route. */
  isMod: boolean
}

/** `vote: null` clears the player's vote. */
export type PromptReactionsVoteReq = {vote: Reaction | null}
export type PromptReactionsVoteRsp = {extras: PromptReactionsExtras}

/** One prompt in the moderator summary. */
export type PromptReactionsRow = ReactionTally & {
  day: number
  prompt: string
  /** Seed prompt id, or '' for a mod-queued / community prompt. */
  promptId: string
}

export type PromptReactionsSummaryRsp = {
  currentDay: number
  /** Most approved first; prompts without votes last (newest first among them). */
  prompts: PromptReactionsRow[]
  /** Totals over every listed prompt. */
  overall: ReactionTally
}

/** True for 'up' or 'down'. */
export function isReaction(v: unknown): v is Reaction {
  return v === 'up' || v === 'down'
}

/** Builds a tally; negative / non-finite counts read as 0. */
export function tallyOf(up: number, down: number): ReactionTally {
  const clean = (n: number) =>
    typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  const u = clean(up)
  const d = clean(down)
  const total = u + d
  return {
    up: u,
    down: d,
    total,
    percent: total > 0 ? Math.round((u / total) * 100) : null,
  }
}

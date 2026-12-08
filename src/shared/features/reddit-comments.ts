// Feature "reddit-comments": shared contract.
// 1. At rollover the app posts a results comment on the new day's post (yesterday's board, top
//    players, today's question), distinguished + stickied. It doubles as the "reply here with your
//    result" thread.
// 2. "Post my result": the player chooses to comment their result on the post, on their own
//    account (runAs USER). Score-only results are replies to the pinned comment (top level when the
//    results comment setting is off); with a personal message they go top level (Reddit's
//    game-score comment guidance).

export const REDDIT_COMMENTS_ID = 'reddit-comments'

export const RedditCommentsEndpoint = {
  /** GET: RedditCommentsPayload for the requesting user on this post. */
  Status: 'api/f/reddit-comments/status',
  /** POST RedditCommentsShareReq -> RedditCommentsShareRsp. */
  Share: 'api/f/reddit-comments/share',
  /** Moderator menu: post (or link to) today's results comment. */
  MenuPostResults: 'internal/f/reddit-comments/menu/post-results',
} as const

/** Subreddit setting names (see reddit-comments.devvit.json). */
export const RedditCommentsSetting = {
  Results: 'redditCommentsResults',
  PlayerShare: 'redditCommentsPlayerShare',
} as const

/** Longest optional personal message added to a result comment. */
export const REDDIT_COMMENTS_MESSAGE_MAX = 200

/** The player's result comment on a post. */
export type RedditCommentsShared = {
  /** Epoch ms when it was posted. */
  at: number
  /** Link to the comment, when Reddit returned one. */
  url: string | null
  /** True when posted as a reply to the pinned results comment (no personal message). */
  asReply: boolean
}

/** StateRsp.extras['reddit-comments'], GuessRsp.extras['reddit-comments'] (on finish), and Status. */
export type RedditCommentsPayload = {
  postDay: number
  /** Mods allow "Post my result" on this subreddit. */
  enabled: boolean
  /** Exact comment text that would be posted (null while playing or logged out). */
  preview: string | null
  /** This player's comment on this post, if already posted (one per player per post). */
  shared: RedditCommentsShared | null
  /** A pinned results / reply-here comment exists on this post. */
  pinned: boolean
  /**
   * Score-only results go in the pinned results thread (the mods' results comment setting is
   * on). When false, every result is a top-level comment and the app never comments itself.
   */
  threaded: boolean
}

export type RedditCommentsShareReq = {
  /** Optional personal message (≤ REDDIT_COMMENTS_MESSAGE_MAX chars, filtered). */
  message?: string
  /** Use the colour-blind squares (🟦/🟧) like the player's share text. */
  colorblind?: boolean
}

export type RedditCommentsShareRsp = {
  shared: RedditCommentsShared
  /** The text that was posted. */
  text: string
  /** True when the player had already posted on this post (nothing new was submitted). */
  already: boolean
}

/** Colour-blind emoji mapping, identical on client preview and server comment. */
export function redditCommentsColorblind(text: string): string {
  return text.replaceAll('🟩', '🟦').replaceAll('🟥', '🟧')
}

export function isRedditCommentsPayload(
  v: unknown,
): v is RedditCommentsPayload {
  if (typeof v !== 'object' || v === null) return false
  const p = v as RedditCommentsPayload
  return (
    typeof p.postDay === 'number' &&
    typeof p.enabled === 'boolean' &&
    typeof p.pinned === 'boolean' &&
    typeof p.threaded === 'boolean' &&
    (p.preview === null || typeof p.preview === 'string')
  )
}

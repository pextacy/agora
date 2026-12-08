// Loading skeletons (feature "loading-skeletons"): placeholder shapes while the first state loads
// and a clearer message when it fails. Client only; these helpers are pure.

export const LOADING_SKELETONS_ID = 'loading-skeletons'
/** Placeholder tiles drawn on the board skeleton (the usual board size). */
export const SKELETON_TILES = 8
/** Placeholder rows in the leaderboard skeleton. */
export const SKELETON_ROWS = 4

export type FailureText = {title: string; hint: string}

/** Headline and hint for a failed first load, by error code and connection state. */
export function failureText(
  code: string | undefined,
  online: boolean,
): FailureText {
  if (!online) {
    return {
      title: 'You are offline',
      hint: 'Connect to the internet, then try again.',
    }
  }
  switch (code) {
    case 'login_required':
      return {title: 'Log in to play', hint: 'Agora needs a Reddit account.'}
    case 'not_found':
      return {
        title: 'This post has no game',
        hint: 'Open today’s Agora post from the subreddit.',
      }
    default:
      return {
        title: 'Couldn’t load the game',
        hint: 'Reddit may be busy. Your progress is saved. Try again in a moment.',
      }
  }
}

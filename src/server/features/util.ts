// Small helpers shared by server feature modules.
import {FeatureError, type FeatureReq} from '../hooks.ts'

/** The signed-in user's id, or a 401 login_required "Log in to <action>." error. */
export function requireUser(req: FeatureReq, action: string): string {
  if (!req.userId) {
    throw new FeatureError(401, 'login_required', `Log in to ${action}.`)
  }
  return req.userId
}

/** Like requireUser, but the username must be known too. */
export function requireNamedUser(
  req: FeatureReq,
  action: string,
): {userId: string; username: string} {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', `Log in to ${action}.`)
  }
  return {userId: req.userId, username: req.username}
}

/** Link to a post on reddit.com (accepts ids with or without the t3_ prefix). */
export function postUrl(subreddit: string, postId: string): string {
  return `https://www.reddit.com/r/${subreddit}/comments/${postId.replace(/^t3_/, '')}/`
}

/** A day number from client input (number or digit string), or null when not a whole day >= 0. */
export function parseDay(v: unknown): number | null {
  const n =
    typeof v === 'number'
      ? v
      : typeof v === 'string' && /^\d{1,9}$/.test(v)
        ? Number(v)
        : Number.NaN
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

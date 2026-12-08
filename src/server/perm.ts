// Moderator check shared by feature modules. Cached in Redis for 10 minutes per user; concurrent
// lookups for the same user share one in-flight request, and failed lookups are remembered
// briefly in memory so a Reddit API outage does not turn every request into several API calls.
import {context, reddit, redis} from '@devvit/web/server'

const TTL_SECONDS = 600
/** A failed lookup answers `false` without retrying for this long. */
const FAILURE_BACKOFF_MS = 60_000
/** Bound on the in-memory failure map (one entry per username). */
const FAILURE_MAP_MAX = 1000

/** subreddit:username -> pending lookup. Deleted as soon as it settles. */
const inFlight = new Map<string, Promise<boolean>>()
/** subreddit:username -> time until which lookups short-circuit to false. */
const failedUntil = new Map<string, number>()

async function lookup(
  name: string,
  key: string,
  memo: string,
): Promise<boolean> {
  try {
    const cached = await redis.get(key)
    if (cached !== undefined && cached !== null) return cached === '1'
    const mods = await reddit
      .getModerators({subredditName: context.subredditName, username: name})
      .all()
    const yes = mods.some(m => m.username.toLowerCase() === name.toLowerCase())
    await redis.set(key, yes ? '1' : '0')
    await redis.expire(key, TTL_SECONDS)
    failedUntil.delete(memo)
    return yes
  } catch (err) {
    console.error(`isModerator(${name}) failed`, err)
    if (failedUntil.size >= FAILURE_MAP_MAX) failedUntil.clear()
    failedUntil.set(memo, Date.now() + FAILURE_BACKOFF_MS)
    return false
  }
}

/** True if `username` (default: the requesting user) moderates this subreddit. Never throws. */
export async function isModerator(username?: string | null): Promise<boolean> {
  const name = username ?? context.username
  if (!name) return false
  const lower = name.toLowerCase()
  const key = `agora:mod:${lower}`
  const memo = `${context.subredditName ?? ''}:${lower}`
  const until = failedUntil.get(memo)
  if (until !== undefined) {
    if (until > Date.now()) return false
    failedUntil.delete(memo)
  }
  const pending = inFlight.get(memo)
  if (pending !== undefined) return pending
  const p = lookup(name, key, memo).finally(() => inFlight.delete(memo))
  inFlight.set(memo, p)
  return p
}

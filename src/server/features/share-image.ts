// Feature "share-image" server side. The image itself is drawn on the client; the server only
// supplies the numbers the client must not make up: the caller's final score as stored on the
// post leaderboard (after hints / hard mode adjustments) and their rank among the players who
// finished. Read-only and bounded (zScore + zRank + zCard), for finished games only.
import {redis} from '@devvit/web/server'
import {
  SHARE_IMAGE_ID,
  type ShareImageCardRsp,
  ShareImageEndpoint,
  type ShareImageExtras,
} from '../../shared/features/share-image.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'

/** Card reads allowed per user per minute. */
export const CARD_READS_PER_MINUTE = 30
const RATE_TTL_SECONDS = 120

export const SK = {
  /** string counter with TTL: per-minute card read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:share-image:rl:${userId}:${minute}`,
}

/**
 * Leaderboard numbers for one player on one post. `knownScore` (the finish hook's score) avoids
 * a re-read and stands in when the entry is missing. Rank matches the core leaderboard
 * (players - ascending index).
 */
export async function readSummary(
  postDay: number,
  userId: string,
  knownScore?: number,
): Promise<ShareImageExtras> {
  const key = K.leaderboard(postDay)
  const [score, ascRank, players] = await Promise.all([
    knownScore === undefined
      ? redis.zScore(key, userId)
      : Promise.resolve<number | undefined>(knownScore),
    redis.zRank(key, userId),
    redis.zCard(key),
  ])
  const finite = score !== undefined && Number.isFinite(score)
  const onBoard = ascRank !== undefined && ascRank !== null && players > 0
  return {
    day: postDay,
    finalScore: finite ? Math.max(0, Math.round(score)) : null,
    rank: onBoard ? Math.max(1, players - ascRank) : null,
    players: Math.max(0, players),
  }
}

/** Fixed-window per-minute limit; true when the caller is over it. */
async function overLimit(userId: string): Promise<boolean> {
  const key = SK.rate(userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, RATE_TTL_SECONDS)
  return n > CARD_READS_PER_MINUTE
}

onStateExtras(SHARE_IMAGE_ID, async c => {
  if (!c.userId || !c.guess || c.guess.status === 'playing') return undefined
  try {
    return await readSummary(c.postDay, c.userId)
  } catch (err) {
    console.error('share-image: state summary failed', err)
    return undefined
  }
})

onFinish(SHARE_IMAGE_ID, async c => {
  try {
    return await readSummary(c.postDay, c.userId, c.score)
  } catch (err) {
    console.error('share-image: finish summary failed', err)
    return undefined
  }
})

registerRoute(ShareImageEndpoint.Card, 'GET', async req => {
  if (!req.userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to share your result.',
    )
  }
  if (await overLimit(req.userId)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Slow down a little and try again.',
    )
  }
  const out: ShareImageCardRsp = await readSummary(req.postDay, req.userId)
  if (out.finalScore === null || out.rank === null) {
    throw new FeatureError(
      404,
      'not_found',
      'Finish the game to share your result.',
    )
  }
  return out
})

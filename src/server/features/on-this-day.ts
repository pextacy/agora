// Feature "on-this-day": GET card returns the real (non-seeded) boards from 7 and 30 game days
// ago with their top answers, only when those boards are fully public (isBoardPublic). Seeded
// boards are skipped: "r/sub said" must be true. Two board reads per call, no writes beyond the
// rate-limit counter.
import {redis} from '@devvit/web/server'
import {
  isBoardPublic,
  ON_THIS_DAY_ID,
  ON_THIS_DAY_OFFSETS,
  ON_THIS_DAY_TILES,
  OnThisDayEndpoint,
  type OnThisDayEntry,
  type OnThisDayRsp,
} from '../../shared/features/on-this-day.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {visibleTiles} from '../guess.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'

const ID = ON_THIS_DAY_ID
export const READS_PER_MINUTE = 30
const ANON_READS_PER_MINUTE = 240

/** Pure: the card entry for a board, or null when it must not be shown. */
export function entryFor(
  board: StoredBoard | null,
  ago: number,
  currentDay: number,
): OnThisDayEntry | null {
  if (!board || board.seeded || !isBoardPublic(board.day, currentDay)) {
    return null
  }
  const tiles = visibleTiles(board)
  if (tiles.length === 0) return null
  return {
    ago,
    day: board.day,
    prompt: board.prompt,
    totalAnswers: board.total,
    tileCount: tiles.length,
    tiles: tiles.slice(0, ON_THIS_DAY_TILES).map((t, i) => ({
      rank: i + 1,
      label: t.label,
      share: t.share,
    })),
  }
}

async function rateLimit(req: FeatureReq): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const key = req.userId
    ? `agora:f:${ID}:rl:${req.userId}:${minute}`
    : `agora:f:${ID}:rl:anon:${req.postId ?? 'none'}:${minute}`
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > (req.userId ? READS_PER_MINUTE : ANON_READS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

registerRoute(OnThisDayEndpoint.Card, 'GET', async req => {
  await rateLimit(req)
  const current = req.currentDay
  const days = ON_THIS_DAY_OFFSETS.map(ago => ({ago, day: current - ago}))
  const boards = await Promise.all(
    days.map(d => (d.day >= 0 ? getBoard(d.day) : Promise.resolve(null))),
  )
  const entries: OnThisDayEntry[] = []
  for (const [i, d] of days.entries()) {
    const e = entryFor(boards[i] ?? null, d.ago, current)
    if (e) entries.push(e)
  }
  const rsp: OnThisDayRsp = {subreddit: req.subreddit, entries}
  return rsp
})

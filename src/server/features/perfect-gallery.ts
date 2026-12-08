// Feature "perfect-gallery": the finish hook records every board the player perfected (all
// tiles found) in a per-player hash keyed by post day, so a repeated finish overwrites rather
// than duplicates. The hash is capped at GALLERY_MAX entries (oldest days dropped) and expires
// userDataTtlSeconds after the player's last perfect board. Read-only route for the hub panel.
import {redis} from '@devvit/web/server'
import {
  GALLERY_MAX,
  GALLERY_PROMPT_MAX,
  type GalleryEntry,
  isGalleryEntry,
  isPerfectGame,
  PerfectGalleryEndpoint,
  type PerfectGalleryFinishExtras,
  type PerfectGalleryRsp,
  type PerfectGalleryStateExtras,
} from '../../shared/features/perfect-gallery.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'

const ID = 'perfect-gallery'
export const READS_PER_MINUTE = 30

export const PGK = {
  /** hash: postDay -> JSON GalleryEntry. TTL userDataTtlSeconds. */
  gallery: (userId: string) => `agora:f:perfect-gallery:u:${userId}`,
  rate: (userId: string, minute: number) =>
    `agora:f:perfect-gallery:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

export function parseEntry(raw: string | undefined): GalleryEntry | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    return isGalleryEntry(v) ? v : null
  } catch {
    return null
  }
}

/** Entries newest first (by day); junk is dropped. */
export function parseGallery(raw: Record<string, string>): GalleryEntry[] {
  const out: GalleryEntry[] = []
  for (const v of Object.values(raw)) {
    const e = parseEntry(v)
    if (e) out.push(e)
  }
  return out.sort((a, b) => b.day - a.day || b.at - a.at)
}

/** Hash fields (post days) to drop so at most `max` remain, oldest first. */
export function overflow(fields: readonly string[], max: number): string[] {
  const days = fields
    .map(f => ({f, d: Number.parseInt(f, 10)}))
    .sort((a, b) => (a.d || 0) - (b.d || 0))
  const extra = days.length - max
  return extra > 0 ? days.slice(0, extra).map(x => x.f) : []
}

// ------------------------------------------------------------------ redis

export async function record(
  userId: string,
  entry: GalleryEntry,
): Promise<number> {
  const key = PGK.gallery(userId)
  await redis.hSet(key, {[String(entry.day)]: JSON.stringify(entry)})
  await redis.expire(key, userDataTtlSeconds)
  const fields = Object.keys((await redis.hGetAll(key)) ?? {})
  const drop = overflow(fields, GALLERY_MAX)
  if (drop.length > 0) await redis.hDel(key, drop)
  return fields.length - drop.length
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = PGK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

// ------------------------------------------------------------------ routes

registerRoute(PerfectGalleryEndpoint.List, 'GET', async req => {
  if (!req.userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to see your perfect boards.',
    )
  }
  if (await rateLimited(req.userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const entries = parseGallery(
    (await redis.hGetAll(PGK.gallery(req.userId))) ?? {},
  )
  const rsp: PerfectGalleryRsp = {
    entries,
    flawless: entries.filter(e => e.strikes === 0).length,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  if (!isPerfectGame(c.view)) return undefined
  const added: GalleryEntry = {
    day: c.postDay,
    prompt: c.view.prompt.slice(0, GALLERY_PROMPT_MAX),
    at: Date.now(),
    strikes: Math.max(0, Math.floor(c.view.strikes)),
    strikesMax: Math.max(0, Math.floor(c.view.strikesMax)),
    score: Number.isFinite(c.score) ? Math.max(0, Math.round(c.score)) : 0,
    tiles: c.view.tiles.length,
    seeded: c.view.seeded,
  }
  const count = await record(c.userId, added)
  const out: PerfectGalleryFinishExtras = {count, added}
  return out
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const count = await redis.hLen(PGK.gallery(c.userId))
  const out: PerfectGalleryStateExtras = {count: Math.min(count, GALLERY_MAX)}
  return out
})

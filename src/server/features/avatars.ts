// Feature "avatars": each player may pick one emoji avatar from a curated Greek-themed set
// (src/shared/features/avatars.ts). The avatar id is stored per (lower-cased) username so any
// feature can show avatars next to names via GET api/f/avatars/lookup?users=a,b (max 50).
// StateRsp.extras.avatars carries the requesting player's own pick for the header greeting.
// No user-written text is stored (only ids from the fixed set), so no moderation pass is needed.
import {redis} from '@devvit/web/server'
import {
  AVATAR_LOOKUP_MAX,
  AVATARS_ID,
  type AvatarId,
  type AvatarLookupEntry,
  type AvatarLookupRsp,
  type AvatarSetRsp,
  type AvatarsExtras,
  avatarDef,
  isAvatarId,
} from '../../shared/features/avatars.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = AVATARS_ID
/** Avatar changes allowed per user per minute. */
export const AVATAR_WRITES_PER_MINUTE = 10

export const AVK = {
  /** string: JSON StoredAvatar for a lower-cased username. TTL userDataTtlSeconds. */
  user: (username: string) => `agora:f:avatars:u:${username}`,
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:avatars:rl:${userId}:${minute}`,
} as const

export type StoredAvatar = {
  /** Avatar id from the curated set. */
  a: AvatarId
  /** Reddit user id that picked it (guards against a recycled username). */
  u: string
  /** When it was picked, epoch ms. */
  at: number
}

// ------------------------------------------------------------------ pure helpers

const USERNAME = /^[A-Za-z0-9_-]{1,20}$/

/**
 * Canonical username for storage and lookup: trims, strips a leading "u/" or "/u/", lower-cases.
 * Returns null for anything that is not a valid Reddit username.
 */
export function normaliseUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim().replace(/^\/?u\//i, '')
  return USERNAME.test(s) ? s.toLowerCase() : null
}

/** Parses a stored record; null for missing, corrupt or no-longer-offered avatars. */
export function parseStored(
  raw: string | null | undefined,
): StoredAvatar | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredAvatar> | null
    if (!v || typeof v !== 'object') return null
    if (!isAvatarId(v.a) || typeof v.u !== 'string' || !v.u) return null
    const at = typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0
    return {a: v.a, u: v.u, at}
  } catch {
    return null
  }
}

/**
 * Splits the `users` query (comma/space separated, may repeat the param) into unique canonical
 * usernames in request order. Throws a 400 FeatureError for none or more than AVATAR_LOOKUP_MAX.
 * Invalid names are dropped silently (they can have no avatar).
 */
export function parseLookupQuery(query: URLSearchParams): string[] {
  const parts = query
    .getAll('users')
    .flatMap(v => v.split(/[\s,]+/))
    .filter(s => s.length > 0)
  if (parts.length === 0) {
    throw new FeatureError(400, 'empty', 'Name at least one username.')
  }
  if (parts.length > AVATAR_LOOKUP_MAX) {
    throw new FeatureError(
      400,
      'too_long',
      `Look up at most ${AVATAR_LOOKUP_MAX} usernames at a time.`,
    )
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of parts) {
    const n = normaliseUsername(p)
    if (n && !seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  return out
}

// ------------------------------------------------------------------ redis helpers

async function readAvatar(username: string): Promise<StoredAvatar | null> {
  return parseStored(await redis.get(AVK.user(username)))
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`avatars: expire ${key} failed`, err)
  }
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = AVK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > AVATAR_WRITES_PER_MINUTE
}

function requireUser(req: FeatureReq): {userId: string; username: string} {
  const username = normaliseUsername(req.username)
  if (!req.userId || !username) {
    throw new FeatureError(401, 'login_required', 'Log in to pick an avatar.')
  }
  return {userId: req.userId, username}
}

/** The avatar `userId` owns under `username`, or null (also for a recycled username). */
export async function avatarFor(
  userId: string,
  username: string,
): Promise<AvatarId | null> {
  const name = normaliseUsername(username)
  if (!name) return null
  const rec = await readAvatar(name)
  return rec && rec.u === userId ? rec.a : null
}

// ------------------------------------------------------------------ routes

registerRoute('api/f/avatars/set', 'POST', async req => {
  const {userId, username} = requireUser(req)
  const raw = req.body.avatar
  if (raw !== null && !isAvatarId(raw)) {
    throw new FeatureError(400, 'empty', 'Pick one of the listed avatars.')
  }
  const now = Date.now()
  if (await rateLimited(userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many avatar changes. Try again in a minute.',
    )
  }
  const key = AVK.user(username)
  if (raw === null) {
    // Only clear a record this user owns; a stale one from a recycled name just expires.
    const rec = parseStored(await redis.get(key))
    if (rec && rec.u === userId) await redis.del(key)
    const rsp: AvatarSetRsp = {avatar: null}
    return rsp
  }
  const rec: StoredAvatar = {a: raw, u: userId, at: now}
  // A plain overwrite is atomic: the last pick wins, which is what the player meant.
  await redis.set(key, JSON.stringify(rec))
  await expireSafe(key)
  const rsp: AvatarSetRsp = {avatar: raw}
  return rsp
})

registerRoute('api/f/avatars/lookup', 'GET', async req => {
  const names = parseLookupQuery(req.query)
  const avatars: {[username: string]: AvatarLookupEntry} = {}
  if (names.length > 0) {
    const values = await redis.mGet(names.map(n => AVK.user(n)))
    names.forEach((name, i) => {
      const rec = parseStored(values[i])
      const def = rec ? avatarDef(rec.a) : null
      if (def) avatars[name] = {id: def.id, emoji: def.emoji}
    })
  }
  const rsp: AvatarLookupRsp = {avatars}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  const empty: AvatarsExtras = {avatar: null}
  if (!c.userId || !c.username) return empty
  const name = normaliseUsername(c.username)
  if (!name) return empty
  try {
    const rec = await readAvatar(name)
    if (!rec || rec.u !== c.userId) return empty
    // Active players keep their avatar: re-arm the TTL (EXPIRE never races a concurrent pick).
    await expireSafe(AVK.user(name))
    const out: AvatarsExtras = {avatar: rec.a}
    return out
  } catch (err) {
    console.error('avatars: state extras failed', err)
    return empty
  }
})

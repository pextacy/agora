// Feature "mod-announcements": a moderator posts one short announcement at a time (text run
// through the core moderation filter, an optional reddit.com-only link, expiry 1-7 days). It is
// stored as one Redis string whose own expiration matches the announcement, so it disappears on
// its own; a new post replaces the old one. Clearing writes a short-lived tombstone with a
// compare-and-set on the id, so a mod clearing a stale banner never wipes a newer one. State
// extras carry the active announcement + an isMod UI hint; every mod route re-checks.
import {redis} from '@devvit/web/server'
import {
  ANNOUNCEMENT_DAYS_MAX,
  ANNOUNCEMENT_DAYS_MIN,
  ANNOUNCEMENT_ID_RE,
  ANNOUNCEMENT_TEXT_MAX,
  ANNOUNCEMENT_TEXT_MIN,
  type ModAnnouncementClearRsp,
  type ModAnnouncementPostRsp,
  ModAnnouncementsEndpoint,
  type ModAnnouncementsExtras,
  type ModAnnouncementView,
  normaliseRedditLink,
} from '../../shared/features/mod-announcements.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'

const ID = 'mod-announcements'
const P = `agora:f:${ID}`
/** Post/clear actions allowed per moderator per minute. */
export const MOD_ACTIONS_PER_MINUTE = 6
/** A cleared announcement's tombstone lives this long (enough to reject stale clears). */
export const TOMBSTONE_SECONDS = 60 * 60
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_TX_ATTEMPTS = 3
/** Raw input longer than this is rejected before any parsing work. */
const RAW_TEXT_HARD_MAX = 2000

export const AK = {
  /** string: JSON StoredAnnouncement; Redis expiration = expiresAt (or tombstone TTL once cleared). */
  current: `${P}:current`,
  /** string counter with TTL: per-minute mod action bucket. */
  rate: (userId: string, minute: number) => `${P}:rl:${userId}:${minute}`,
} as const

export type StoredAnnouncement = {
  id: string
  text: string
  link: string | null
  createdBy: string
  createdAt: number
  expiresAt: number
  /** Set when a moderator cleared it early. */
  clearedAt: number | null
}

// ------------------------------------------------------------------ pure helpers

export function parseAnnouncement(
  raw: string | null | undefined,
): StoredAnnouncement | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredAnnouncement>
    if (
      !v ||
      typeof v.id !== 'string' ||
      !ANNOUNCEMENT_ID_RE.test(v.id) ||
      typeof v.text !== 'string' ||
      typeof v.expiresAt !== 'number' ||
      !Number.isFinite(v.expiresAt)
    ) {
      return null
    }
    const link =
      typeof v.link === 'string' && normaliseRedditLink(v.link) === v.link
        ? v.link
        : null
    return {
      id: v.id,
      text: v.text,
      link,
      createdBy: typeof v.createdBy === 'string' ? v.createdBy : '',
      createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
      expiresAt: v.expiresAt,
      clearedAt: typeof v.clearedAt === 'number' ? v.clearedAt : null,
    }
  } catch (err) {
    console.error('mod-announcements: bad JSON in redis', err)
    return null
  }
}

/** True while players should see it: not cleared and not expired. */
export function isLive(
  a: StoredAnnouncement | null,
  now: number,
): a is StoredAnnouncement {
  return !!a && a.clearedAt === null && a.expiresAt > now
}

export function toView(a: StoredAnnouncement): ModAnnouncementView {
  return {
    id: a.id,
    text: a.text,
    link: a.link,
    createdAt: a.createdAt,
    expiresAt: a.expiresAt,
  }
}

export function newAnnouncementId(now: number): string {
  const rand = Math.floor(Math.random() * 36 ** 4)
    .toString(36)
    .padStart(4, '0')
  return `${Math.max(0, Math.floor(now)).toString(36).padStart(4, '0')}-${rand}`
}

/** Validates + moderates a post request. Throws FeatureError on any problem. */
export function parsePostBody(body: Record<string, unknown>): {
  text: string
  link: string | null
  days: number
} {
  const raw = body.text
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new FeatureError(400, 'empty', 'Type the announcement first.')
  }
  if (raw.length > RAW_TEXT_HARD_MAX) {
    throw new FeatureError(
      400,
      'too_long',
      `Keep the announcement to ${ANNOUNCEMENT_TEXT_MAX} characters or fewer.`,
    )
  }
  const f = filterAnswer(raw, ANNOUNCEMENT_TEXT_MAX)
  if (!f.ok) {
    if (f.code === 'too_long') {
      throw new FeatureError(
        400,
        'too_long',
        `Keep the announcement to ${ANNOUNCEMENT_TEXT_MAX} characters or fewer.`,
      )
    }
    if (f.code === 'empty') {
      throw new FeatureError(400, 'empty', 'Type the announcement first.')
    }
    throw new FeatureError(
      400,
      'blocked',
      `The announcement is not allowed: ${f.reason} Put a reddit.com link in the link field instead.`,
    )
  }
  if ([...f.clean].length < ANNOUNCEMENT_TEXT_MIN) {
    throw new FeatureError(
      400,
      'empty',
      `The announcement needs at least ${ANNOUNCEMENT_TEXT_MIN} characters.`,
    )
  }
  const link = normaliseRedditLink(body.link)
  if (link === 'invalid') {
    throw new FeatureError(
      400,
      'blocked',
      'Links must point to reddit.com (for example https://www.reddit.com/r/yoursub/).',
    )
  }
  const days = body.days
  if (
    typeof days !== 'number' ||
    !Number.isInteger(days) ||
    days < ANNOUNCEMENT_DAYS_MIN ||
    days > ANNOUNCEMENT_DAYS_MAX
  ) {
    throw new FeatureError(
      400,
      'empty',
      `Pick an expiry between ${ANNOUNCEMENT_DAYS_MIN} and ${ANNOUNCEMENT_DAYS_MAX} days.`,
    )
  }
  return {text: f.clean, link, days}
}

// ------------------------------------------------------------------ redis helpers

async function readCurrent(): Promise<{
  raw: string | undefined
  a: StoredAnnouncement | null
}> {
  const raw = (await redis.get(AK.current)) ?? undefined
  return {raw, a: parseAnnouncement(raw)}
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = AK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) {
    try {
      await redis.expire(key, 120)
    } catch (err) {
      console.error('mod-announcements: expire rate key failed', err)
    }
  }
  return n > MOD_ACTIONS_PER_MINUTE
}

/**
 * Compare-and-set of the current key (WATCH/MULTI/EXEC). The write carries its own expiration.
 * Falls back to compare-then-set when no transaction is available.
 */
async function casCurrent(
  before: string | undefined,
  next: string,
  expiration: Date,
): Promise<boolean> {
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(AK.current)
  } catch (err) {
    console.error(
      'mod-announcements: watch failed; using compare-then-set',
      err,
    )
    if (((await redis.get(AK.current)) ?? undefined) !== before) return false
    await redis.set(AK.current, next, {expiration})
    return true
  }
  try {
    if (((await redis.get(AK.current)) ?? undefined) !== before) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(AK.current, next, {expiration})
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('mod-announcements: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('mod-announcements: discard failed', discardErr)
    }
    return false
  }
}

// ------------------------------------------------------------------ guards

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can post announcements.',
    )
  }
  return req.userId
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )
const busy = () =>
  new FeatureError(
    429,
    'rate_limited',
    'That collided with another change. Please try again.',
  )

// ------------------------------------------------------------------ routes

registerRoute(ModAnnouncementsEndpoint.Current, 'GET', async req => {
  const {a} = await readCurrent()
  const isMod = req.username ? await isModerator(req.username) : false
  const rsp: ModAnnouncementsExtras = {
    announcement: isLive(a, Date.now()) ? toView(a) : null,
    isMod,
  }
  return rsp
})

registerRoute(ModAnnouncementsEndpoint.Post, 'POST', async req => {
  const userId = await requireMod(req)
  const now = Date.now()
  if (await rateLimited(userId, now)) throw tooMany()
  const {text, link, days} = parsePostBody(req.body)
  const a: StoredAnnouncement = {
    id: newAnnouncementId(now),
    text,
    link,
    createdBy: req.username ?? '',
    createdAt: now,
    expiresAt: now + days * DAY_MS,
    clearedAt: null,
  }
  // A new announcement replaces the old one; SET with an expiration is a single atomic write.
  await redis.set(AK.current, JSON.stringify(a), {
    expiration: new Date(a.expiresAt),
  })
  const rsp: ModAnnouncementPostRsp = {announcement: toView(a)}
  return rsp
})

registerRoute(ModAnnouncementsEndpoint.Clear, 'POST', async req => {
  const userId = await requireMod(req)
  const id = req.body.id
  if (typeof id !== 'string' || !ANNOUNCEMENT_ID_RE.test(id)) {
    throw new FeatureError(400, 'empty', 'Missing announcement id.')
  }
  const now = Date.now()
  if (await rateLimited(userId, now)) throw tooMany()
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const {raw, a} = await readCurrent()
    if (!isLive(a, now) || a.id !== id) {
      throw new FeatureError(
        409,
        'closed',
        'That announcement is no longer showing.',
      )
    }
    const tomb: StoredAnnouncement = {...a, clearedAt: now}
    const expiration = new Date(now + TOMBSTONE_SECONDS * 1000)
    if (!(await casCurrent(raw, JSON.stringify(tomb), expiration))) continue
    const rsp: ModAnnouncementClearRsp = {cleared: true}
    return rsp
  }
  throw busy()
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  const {a} = await readCurrent()
  const live = isLive(a, Date.now()) ? toView(a) : null
  let isMod = false
  if (c.userId) {
    try {
      isMod = await c.isMod()
    } catch (err) {
      console.error('mod-announcements: mod check failed', err)
    }
  }
  const out: ModAnnouncementsExtras = {announcement: live, isMod}
  return out
})

// Feature "mod-audit-log": storage and the logModAction() helper. Kept free of route
// registrations so core modules (src/server/mod.ts) and other features can import it cheaply.
// Entries name moderators and their targets, so they follow the user-data retention window.
import {context, redis} from '@devvit/web/server'
import {
  MOD_LOG_DETAIL_MAX,
  MOD_LOG_MAX,
  MOD_LOG_TARGET_MAX,
  type ModLogEntry,
} from '../../shared/features/mod-audit-log.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, type FeatureReq} from '../hooks.ts'
import {isModerator} from '../perm.ts'

export const MALK = {
  /** zset: JSON ModLogEntry -> epoch ms. Capped at MOD_LOG_MAX; TTL userDataTtlSeconds. */
  log: 'agora:f:mod-audit-log:log',
} as const

/** Oldest entries inspected per write for age pruning (keeps writes cheap). */
const PRUNE_SCAN = 10

/** Single-line, control-free, length-capped text. */
export function cleanLogText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
  )
}

/** snake_case action name, or 'other'. */
export function cleanAction(raw: unknown): string {
  if (typeof raw !== 'string') return 'other'
  const a = raw.trim().toLowerCase()
  return /^[a-z][a-z0-9_]{0,31}$/.test(a) ? a : 'other'
}

function cleanSource(raw: unknown): string {
  if (typeof raw !== 'string') return 'core'
  const s = raw.trim().toLowerCase()
  return /^[a-z0-9-]{1,40}$/.test(s) ? s : 'core'
}

/** Parses one stored entry; null for anything malformed. */
export function parseEntry(raw: string | null | undefined): ModLogEntry | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<ModLogEntry> | null
    if (!v || typeof v !== 'object') return null
    if (typeof v.at !== 'number' || !Number.isFinite(v.at)) return null
    if (typeof v.id !== 'string' || typeof v.action !== 'string') return null
    return {
      id: v.id,
      at: v.at,
      mod: typeof v.mod === 'string' ? v.mod : '',
      action: v.action,
      source: typeof v.source === 'string' ? v.source : 'core',
      target: typeof v.target === 'string' ? v.target : '',
      detail: typeof v.detail === 'string' ? v.detail : '',
    }
  } catch {
    return null
  }
}

function currentUsername(): string {
  try {
    return context.username ?? ''
  } catch {
    return ''
  }
}

export type ModActionInput = {
  action: string
  target?: string | null
  detail?: string | null
  /** Moderator username; defaults to the requesting user. */
  mod?: string | null
  /** Feature id the action came from; defaults to 'core'. */
  source?: string
  /** Epoch ms; defaults to now. */
  at?: number
}

/**
 * Appends one moderator action to the shared log. Never throws: a logging failure must not
 * undo or block the action itself.
 */
export async function logModAction(input: ModActionInput): Promise<void> {
  try {
    const at =
      typeof input.at === 'number' && Number.isFinite(input.at)
        ? input.at
        : Date.now()
    const entry: ModLogEntry = {
      id: `${at.toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      at,
      mod: cleanLogText(input.mod ?? currentUsername(), 32).replace(
        /^u\//i,
        '',
      ),
      action: cleanAction(input.action),
      source: cleanSource(input.source),
      target: cleanLogText(input.target, MOD_LOG_TARGET_MAX),
      detail: cleanLogText(input.detail, MOD_LOG_DETAIL_MAX),
    }
    // Entries written in the same millisecond keep their write order: a per-log counter adds a
    // sub-millisecond tiebreak (ties would otherwise sort by member text).
    const seq = await redis.incrBy(`${MALK.log}:seq`, 1)
    const score = at + (seq % 100) / 100
    await redis.zAdd(MALK.log, {member: JSON.stringify(entry), score})
    await prune(at)
    await redis.expire(MALK.log, userDataTtlSeconds)
    await redis.expire(`${MALK.log}:seq`, userDataTtlSeconds)
  } catch (err) {
    console.error('mod-audit-log: write failed', err)
  }
}

/** Drops entries past the retention window (oldest few) and beyond the cap. */
async function prune(now: number): Promise<void> {
  const cutoff = now - userDataTtlSeconds * 1000
  const oldest = await redis.zRange(MALK.log, 0, PRUNE_SCAN - 1, {by: 'rank'})
  const stale = oldest.filter(r => r.score < cutoff).map(r => r.member)
  if (stale.length > 0) await redis.zRem(MALK.log, stale)
  const n = await redis.zCard(MALK.log)
  if (n > MOD_LOG_MAX) {
    const extra = await redis.zRange(MALK.log, 0, n - MOD_LOG_MAX - 1, {
      by: 'rank',
    })
    if (extra.length > 0)
      await redis.zRem(
        MALK.log,
        extra.map(r => r.member),
      )
  }
}

/** Newest first. Entries past the retention window are skipped even if not pruned yet. */
export async function readModLog(
  offset: number,
  count: number,
  now = Date.now(),
): Promise<{entries: ModLogEntry[]; total: number}> {
  const [rows, total] = await Promise.all([
    redis.zRange(MALK.log, offset, offset + count - 1, {
      by: 'rank',
      reverse: true,
    }),
    redis.zCard(MALK.log),
  ])
  const cutoff = now - userDataTtlSeconds * 1000
  const entries: ModLogEntry[] = []
  for (const r of rows) {
    const e = parseEntry(r.member)
    if (e && e.at >= cutoff) entries.push(e)
  }
  return {entries, total}
}

/** Throws unless the requester is a logged-in moderator. Returns their username. */
export async function requireModUser(
  req: FeatureReq,
  what = 'this',
): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      `Only moderators of this community can use ${what}.`,
    )
  }
  return req.username
}

/** Per-user, per-minute bucket; throws 429 past `max`. Bucket keys expire after two minutes. */
export async function modRateLimit(
  feature: string,
  userId: string,
  max: number,
): Promise<void> {
  const key = `agora:f:${feature}:rl:${userId}:${Math.floor(Date.now() / 60_000)}`
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > max) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

// Feature "client-errors": counts client-side errors reported by the web view. Per UTC day, one
// hash holds '_total', 'c:<sig>' counts and 'm:<sig>' JSON {k, m, t} (kind, message, top frame).
// No user id or username is ever stored; the rate-limit bucket keys use the user id only for two
// minutes. Distinct signatures are capped per day; overflow counts under '_other'.
import {redis} from '@devvit/web/server'
import {
  CLIENT_ERRORS_ID,
  type ClientErrorKind,
  type ClientErrorRsp,
  ClientErrorsEndpoint,
  ERROR_DAYS_KEPT,
  ERROR_MSG_MAX,
  ERROR_TOP_MAX,
  type ErrorSummary,
  type ErrorTotals,
  errorSignature,
  isClientErrorKind,
  isNoise,
  SIGNATURES_PER_DAY,
  sanitizeErrorText,
  utcStamp,
} from '../../shared/features/client-errors.ts'
import {toPosInt} from '../../shared/util.ts'
import {FeatureError, registerRoute} from '../hooks.ts'

const ID = CLIENT_ERRORS_ID
/** Reports accepted per user (or per anonymous bucket) per minute. */
export const REPORTS_PER_MINUTE = 10
/** All anonymous reports share one bucket. */
export const ANON_REPORTS_PER_MINUTE = 60
const dayMs = 86_400_000

export const CEK = {
  day: (stamp: string) => `agora:f:${ID}:d:${stamp}`,
  rate: (who: string, minute: number) => `agora:f:${ID}:rl:${who}:${minute}`,
  /** string counter: new signatures one reporter added today (expires with the day). */
  fresh: (who: string, stamp: string) => `agora:f:${ID}:new:${who}:${stamp}`,
} as const

/**
 * New error signatures one reporter may add per UTC day. A real bug shows up for many players,
 * so this keeps one account from filling the day's list with made-up messages.
 */
export const NEW_SIGNATURES_PER_REPORTER = 3

type StoredMeta = {k: ClientErrorKind; m: string; t: string}

function parseMeta(raw: string | undefined): StoredMeta | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredMeta> | null
    if (!v || !isClientErrorKind(v.k) || typeof v.m !== 'string') return null
    return {k: v.k, m: v.m, t: typeof v.t === 'string' ? v.t : ''}
  } catch {
    return null
  }
}

/** Pure: totals and the top errors from day hashes (newest day first). */
export function summarize(
  days: readonly Record<string, string>[],
  limit = 5,
): ErrorTotals {
  const counts = new Map<string, number>()
  const metas = new Map<string, StoredMeta>()
  let week = 0
  days.forEach(h => {
    week += toPosInt(h._total)
    for (const [field, value] of Object.entries(h)) {
      if (field.startsWith('c:')) {
        const sig = field.slice(2)
        counts.set(sig, (counts.get(sig) ?? 0) + toPosInt(value))
      } else if (field.startsWith('m:')) {
        const sig = field.slice(2)
        const m = parseMeta(value)
        if (m && !metas.has(sig)) metas.set(sig, m)
      }
    }
  })
  const top: ErrorSummary[] = []
  for (const [sig, count] of counts) {
    const m = metas.get(sig)
    if (!m || count <= 0) continue
    top.push({sig, kind: m.k, message: m.m, top: m.t, count})
  }
  top.sort((a, b) => b.count - a.count || (a.sig < b.sig ? -1 : 1))
  return {today: toPosInt(days[0]?._total), week, top: top.slice(0, limit)}
}

/** Totals for today and the last ERROR_DAYS_KEPT UTC days, plus the most frequent errors. */
export async function readErrorTotals(
  now = Date.now(),
  limit = 5,
): Promise<ErrorTotals> {
  const days = await Promise.all(
    Array.from({length: ERROR_DAYS_KEPT}, (_, i) =>
      redis.hGetAll(CEK.day(utcStamp(now - i * dayMs))).then(h => h ?? {}),
    ),
  )
  return summarize(days, limit)
}

async function overLimit(
  who: string,
  max: number,
  now: number,
): Promise<boolean> {
  const key = CEK.rate(who, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

/** Counts one sanitized report. */
export async function recordError(
  kind: ClientErrorKind,
  message: string,
  top: string,
  now = Date.now(),
  reporter: string | null = null,
): Promise<void> {
  const stamp = utcStamp(now)
  const key = CEK.day(stamp)
  const sig = errorSignature(kind, message, top)
  await redis.hIncrBy(key, '_total', 1)
  const known = (await redis.hGet(key, `m:${sig}`)) !== undefined
  if (!known && reporter) {
    const freshKey = CEK.fresh(reporter, stamp)
    const added = await redis.incrBy(freshKey, 1)
    if (added === 1) await redis.expire(freshKey, 86_400)
    if (added > NEW_SIGNATURES_PER_REPORTER) {
      await redis.hIncrBy(key, '_other', 1)
      await redis.expire(key, (ERROR_DAYS_KEPT + 1) * 86_400)
      return
    }
  }
  if (!known) {
    // Each signature uses two fields, plus '_total' (and '_other' once overflowing).
    const fields = await redis.hLen(key)
    if (fields >= SIGNATURES_PER_DAY * 2 + 1) {
      await redis.hIncrBy(key, '_other', 1)
      await redis.expire(key, (ERROR_DAYS_KEPT + 1) * 86_400)
      return
    }
    const meta: StoredMeta = {k: kind, m: message, t: top}
    await redis.hSetNX(key, `m:${sig}`, JSON.stringify(meta))
  }
  await redis.hIncrBy(key, `c:${sig}`, 1)
  await redis.expire(key, (ERROR_DAYS_KEPT + 1) * 86_400)
}

registerRoute(ClientErrorsEndpoint.Report, 'POST', async req => {
  const now = Date.now()
  const limited = req.userId
    ? await overLimit(req.userId, REPORTS_PER_MINUTE, now)
    : await overLimit('anon', ANON_REPORTS_PER_MINUTE, now)
  if (limited) {
    throw new FeatureError(429, 'rate_limited', 'Too many error reports.')
  }
  const kind = req.body.kind
  if (!isClientErrorKind(kind)) {
    throw new FeatureError(400, 'empty', 'Unknown error kind.')
  }
  if (typeof req.body.message !== 'string') {
    throw new FeatureError(400, 'empty', 'Send an error message.')
  }
  if (req.body.message.length > 2000) {
    throw new FeatureError(400, 'too_long', 'The error message is too long.')
  }
  const message = sanitizeErrorText(req.body.message, ERROR_MSG_MAX)
  const top =
    typeof req.body.top === 'string'
      ? sanitizeErrorText(req.body.top.slice(0, 1000), ERROR_TOP_MAX)
      : ''
  if (isNoise(message)) {
    const out: ClientErrorRsp = {ok: true, counted: false}
    return out
  }
  await recordError(kind, message, top, now, req.userId ?? 'anon')
  const out: ClientErrorRsp = {ok: true, counted: true}
  return out
})

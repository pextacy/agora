// Feature "faq": FAQ and house rules. Players read the list from the hub; moderators replace it
// with their own entries or restore the defaults. Text is plain (cleaned and length-capped on
// write, rendered with textContent on the client). The stored list is community config, not
// per-user data, so it has no TTL.
import {redis} from '@devvit/web/server'
import {
  DEFAULT_FAQ,
  FaqEndpoint,
  type FaqEntry,
  type FaqRsp,
  validateFaq,
} from '../../shared/features/faq.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {isModerator} from '../perm.ts'
import {logModAction} from './mod-audit-log-store.ts'

const ID = 'faq'
/** Edits (save or reset) allowed per moderator per minute. */
export const FAQ_EDITS_PER_MINUTE = 6
/** Reads allowed per logged-in user per minute. */
export const FAQ_READS_PER_MINUTE = 30
/** Raw request bodies past this many characters are rejected before validation. */
const RAW_BODY_MAX = 12_000

export const QK = {
  /** string: JSON StoredFaq written by moderators; absent means the defaults. */
  entries: `agora:f:${ID}:entries`,
  /** string counter with TTL: per-minute bucket for `kind` ('edit' | 'read'). */
  rate: (kind: 'edit' | 'read', userId: string, minute: number) =>
    `agora:f:${ID}:rl:${kind}:${userId}:${minute}`,
} as const

export type StoredFaq = {v: 1; entries: FaqEntry[]; by: string; at: number}

// ------------------------------------------------------------------ pure helpers

/** Parses the stored list; null (use defaults) for anything malformed or empty. */
export function parseStoredFaq(
  raw: string | null | undefined,
): StoredFaq | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredFaq> | null
    if (!v || typeof v !== 'object' || v.v !== 1) return null
    const checked = validateFaq(v.entries)
    if (!checked.ok) return null
    return {
      v: 1,
      entries: checked.entries,
      by: typeof v.by === 'string' ? v.by : '',
      at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
    }
  } catch {
    return null
  }
}

export function toRsp(stored: StoredFaq | null, isMod: boolean): FaqRsp {
  return stored
    ? {
        entries: stored.entries,
        custom: true,
        isMod,
        updatedAt: stored.at || null,
      }
    : {
        entries: DEFAULT_FAQ.map(e => ({...e})),
        custom: false,
        isMod,
        updatedAt: null,
      }
}

// ------------------------------------------------------------------ redis + guards

async function readStored(): Promise<StoredFaq | null> {
  return parseStoredFaq(await redis.get(QK.entries))
}

async function rateLimited(
  kind: 'edit' | 'read',
  userId: string,
  now: number,
  max: number,
): Promise<boolean> {
  const key = QK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) {
    try {
      await redis.expire(key, 120)
    } catch (err) {
      console.error('faq: expire rate key failed', err)
    }
  }
  return n > max
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can edit the FAQ.',
    )
  }
  if (await rateLimited('edit', req.userId, Date.now(), FAQ_EDITS_PER_MINUTE)) {
    throw tooMany()
  }
  return req.userId
}

// ------------------------------------------------------------------ routes

registerRoute(FaqEndpoint.List, 'GET', async req => {
  // Logged-out readers have no id to rate-limit; the list is small and public anyway.
  if (
    req.userId &&
    (await rateLimited('read', req.userId, Date.now(), FAQ_READS_PER_MINUTE))
  ) {
    throw tooMany()
  }
  const [stored, isMod] = await Promise.all([
    readStored(),
    req.username ? isModerator(req.username) : Promise.resolve(false),
  ])
  return toRsp(stored, isMod)
})

registerRoute(FaqEndpoint.Save, 'POST', async req => {
  await requireMod(req)
  let size = 0
  try {
    size = JSON.stringify(req.body).length
  } catch {
    size = RAW_BODY_MAX + 1
  }
  if (size > RAW_BODY_MAX) {
    throw new FeatureError(400, 'too_long', 'That FAQ is too long.')
  }
  const checked = validateFaq(req.body.entries)
  if (!checked.ok) throw new FeatureError(400, 'empty', checked.error)
  const stored: StoredFaq = {
    v: 1,
    entries: checked.entries,
    by: req.username ?? '',
    at: Date.now(),
  }
  await redis.set(QK.entries, JSON.stringify(stored))
  await logModAction({
    action: 'faq_saved',
    source: 'faq',
    detail: `${checked.entries.length} entries`,
  })
  return toRsp(stored, true)
})

registerRoute(FaqEndpoint.Reset, 'POST', async req => {
  await requireMod(req)
  await redis.del(QK.entries)
  await logModAction({action: 'faq_reset', source: 'faq'})
  return toRsp(null, true)
})

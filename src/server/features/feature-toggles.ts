// Feature "feature-toggles": moderators switch off "✦ More" hub features for the whole
// subreddit. The switched-off ids live in one Redis hash (subreddit config, so no TTL) and reach
// every client through StateRsp.extras['feature-toggles']; the client hides the hub tiles and
// the feature's cards. Only the hub and card visibility change: feature routes keep working, so
// switching a feature back on never loses its data.
import {redis} from '@devvit/web/server'
import {
  cleanDisabled,
  type FeatureTogglesExtras,
  type FeatureTogglesRsp,
  isFeatureId,
  isSwitchable,
  MAX_DISABLED,
  PROTECTED_FEATURES,
} from '../../shared/features/feature-toggles.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {isModerator} from '../perm.ts'
import {logModAction} from './mod-audit-log-store.ts'

const ID = 'feature-toggles'
/** Switch changes allowed per mod per minute. */
export const CHANGES_PER_MINUTE = 30

export const FTK = {
  /** hash: feature id -> epoch ms it was switched off. Subreddit config: no TTL. */
  off: 'agora:f:feature-toggles:off',
  /** string counter with TTL: per-minute write bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:feature-toggles:rl:${userId}:${minute}`,
} as const

export async function readDisabled(): Promise<string[]> {
  const raw = (await redis.hGetAll(FTK.off)) ?? {}
  return cleanDisabled(Object.keys(raw))
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = FTK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > CHANGES_PER_MINUTE
}

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can switch features.',
    )
  }
  if (await rateLimited(req.userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many changes. Try again in a minute.',
    )
  }
  return req.userId
}

/** Validates a set request body; throws FeatureError on anything malformed. */
export function parseSetBody(body: Record<string, unknown>): {
  id: string
  enabled: boolean
} {
  const {id, enabled} = body
  if (!isFeatureId(id) || typeof enabled !== 'boolean') {
    throw new FeatureError(400, 'empty', 'Send a feature id and on or off.')
  }
  if (PROTECTED_FEATURES.includes(id) || !isSwitchable(id)) {
    throw new FeatureError(
      400,
      'blocked',
      'That feature cannot be switched off.',
    )
  }
  return {id, enabled}
}

registerRoute('api/f/feature-toggles/set', 'POST', async req => {
  await requireMod(req)
  const {id, enabled} = parseSetBody(req.body)
  if (enabled) {
    await redis.hDel(FTK.off, [id])
  } else {
    const current = await readDisabled()
    if (!current.includes(id) && current.length >= MAX_DISABLED) {
      throw new FeatureError(400, 'blocked', 'Too many features switched off.')
    }
    await redis.hSet(FTK.off, {[id]: String(Date.now())})
  }
  await logModAction({
    action: enabled ? 'feature_on' : 'feature_off',
    source: ID,
    target: id,
  })
  const rsp: FeatureTogglesRsp = {disabled: await readDisabled()}
  return rsp
})

registerRoute('api/f/feature-toggles/reset', 'POST', async req => {
  await requireMod(req)
  await redis.del(FTK.off)
  await logModAction({action: 'features_reset', source: ID})
  const rsp: FeatureTogglesRsp = {disabled: []}
  return rsp
})

onStateExtras(ID, async c => {
  const [disabled, isMod] = await Promise.all([
    readDisabled(),
    c.username ? c.isMod() : Promise.resolve(false),
  ])
  // Most subreddits never switch anything off: skip the payload for regular players.
  if (disabled.length === 0 && !isMod) return undefined
  const out: FeatureTogglesExtras = {disabled, isMod}
  return out
})

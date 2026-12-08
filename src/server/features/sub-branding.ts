// Feature "sub-branding": moderators choose an accent colour from a fixed palette (every colour
// passes WCAG AA contrast in light and dark, see src/shared/features/sub-branding.ts) and an
// optional one-line subtitle under the game title, filtered like answers. Stored as one Redis
// string with no user data. StateRsp.extras carries it to every viewer once set (and always to
// moderators, with an isMod UI hint); the client applies it through CSS variables.
import {redis} from '@devvit/web/server'
import {
  cleanSubtitle,
  DEFAULT_ACCENT,
  isAccentId,
  SUB_BRANDING_ID,
  SubBrandingEndpoint,
  type SubBrandingExtras,
  type SubBrandingSaveRsp,
  type SubBrandingView,
  subtitleError,
} from '../../shared/features/sub-branding.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {logModAction} from './mod-audit-log-store.ts'

const P = `agora:f:${SUB_BRANDING_ID}`
/** Saves per moderator per minute. */
export const MOD_ACTIONS_PER_MINUTE = 10
const RAW_MAX = 500

export const SBK = {
  /** string: JSON SubBrandingView (no user data, no expiry). */
  config: `${P}:config`,
  /** string counter with TTL: per-minute save bucket. */
  rate: (userId: string, minute: number) => `${P}:rl:${userId}:${minute}`,
} as const

export const DEFAULT_BRANDING: Readonly<SubBrandingView> = {
  accent: DEFAULT_ACCENT,
  subtitle: '',
}

// ------------------------------------------------------------------ pure helpers

/** Stored config -> view; anything malformed falls back to the defaults field by field. */
export function parseBranding(raw: string | null | undefined): SubBrandingView {
  if (!raw) return {...DEFAULT_BRANDING}
  try {
    const v = JSON.parse(raw) as Partial<SubBrandingView> | null
    const subtitle = cleanSubtitle(v?.subtitle)
    return {
      accent: isAccentId(v?.accent) ? v.accent : DEFAULT_ACCENT,
      subtitle: subtitleError(subtitle) ? '' : subtitle,
    }
  } catch {
    return {...DEFAULT_BRANDING}
  }
}

export function isDefault(b: SubBrandingView): boolean {
  return b.accent === DEFAULT_ACCENT && b.subtitle === ''
}

/** Validates a save body; throws a 400 FeatureError with a readable reason. */
export function validateBranding(
  body: Record<string, unknown>,
): SubBrandingView {
  if (!isAccentId(body.accent))
    throw new FeatureError(400, 'empty', 'Pick one of the listed colours.')
  const raw = body.subtitle ?? ''
  if (typeof raw !== 'string' || raw.length > RAW_MAX)
    throw new FeatureError(
      400,
      'too_long',
      subtitleError('x'.repeat(RAW_MAX)) ?? '',
    )
  const subtitle = cleanSubtitle(raw)
  const shape = subtitleError(subtitle)
  if (shape) throw new FeatureError(400, 'too_long', shape)
  if (subtitle) {
    const res = filterAnswer(subtitle, Number.MAX_SAFE_INTEGER)
    if (!res.ok)
      throw new FeatureError(
        400,
        'blocked',
        res.reason.startsWith('Personal info')
          ? 'Links, emails and usernames are not allowed in the subtitle.'
          : 'Part of that subtitle is not allowed. Please reword it.',
      )
  }
  return {accent: body.accent, subtitle}
}

export async function readBranding(): Promise<SubBrandingView> {
  return parseBranding(await redis.get(SBK.config))
}

// ------------------------------------------------------------------ routes

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username)
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can change the look.',
    )
  const key = SBK.rate(req.userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > MOD_ACTIONS_PER_MINUTE)
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many changes. Try again in a minute.',
    )
  return req.userId
}

registerRoute(SubBrandingEndpoint.Save, 'POST', async req => {
  await requireMod(req)
  const branding = validateBranding(req.body)
  if (isDefault(branding)) await redis.del(SBK.config)
  else await redis.set(SBK.config, JSON.stringify(branding))
  await logModAction({
    action: 'branding_saved',
    source: SUB_BRANDING_ID,
    detail: JSON.stringify(branding),
  })
  const rsp: SubBrandingSaveRsp = {branding}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(SUB_BRANDING_ID, async c => {
  const [branding, isMod] = await Promise.all([
    readBranding(),
    c.userId ? c.isMod() : Promise.resolve(false),
  ])
  if (isDefault(branding) && !isMod) return undefined
  const out: SubBrandingExtras = {...branding, isMod}
  return out
})

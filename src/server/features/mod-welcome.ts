// Feature "mod-welcome": moderators write a short plain-text welcome (filtered like answers, so no
// links, handles or slurs) shown once to first-time players. "First-time" means the player has no
// streak record (never finished a game in the retention window) and has not dismissed the welcome
// before; the dismissal is a per-user key with the user-data TTL. Logged-out viewers get the text
// too and the client remembers the dismissal on the device. The welcome itself is one Redis string
// with no user data; saving replaces it, clearing deletes it.
import {redis} from '@devvit/web/server'
import {
  cleanWelcomeText,
  MOD_WELCOME_ID,
  type ModWelcomeClearRsp,
  ModWelcomeEndpoint,
  type ModWelcomeExtras,
  type ModWelcomeSaveRsp,
  type ModWelcomeView,
  WELCOME_TEXT_MAX,
  welcomeShapeError,
} from '../../shared/features/mod-welcome.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {logModAction} from './mod-audit-log-store.ts'

const P = `agora:f:${MOD_WELCOME_ID}`
/** Save/clear actions per moderator per minute. */
export const MOD_ACTIONS_PER_MINUTE = 10
/** "Seen" writes per player per minute. */
export const SEEN_PER_MINUTE = 10
/** Raw input longer than this is rejected before any parsing. */
const RAW_MAX = 4000

export const MWK = {
  /** string: JSON ModWelcomeView (no user data, no expiry). */
  current: `${P}:current`,
  /** string '1': the player dismissed the welcome. TTL userDataTtlSeconds. */
  seen: (userId: string) => `${P}:seen:${userId}`,
  /** string counter with TTL: per-minute bucket. */
  rate: (kind: 'mod' | 'seen', userId: string, minute: number) =>
    `${P}:rl:${kind}:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

export function parseWelcome(
  raw: string | null | undefined,
): ModWelcomeView | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<ModWelcomeView> | null
    if (
      !v ||
      typeof v.id !== 'string' ||
      typeof v.text !== 'string' ||
      v.text === '' ||
      typeof v.updatedAt !== 'number'
    )
      return null
    return {id: v.id, text: v.text, updatedAt: v.updatedAt}
  } catch {
    return null
  }
}

/** Cleans and checks a welcome; throws a 400 FeatureError with a readable reason. */
export function validateWelcome(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > RAW_MAX) {
    throw new FeatureError(
      400,
      'too_long',
      `Keep it to ${WELCOME_TEXT_MAX} characters or fewer.`,
    )
  }
  const clean = cleanWelcomeText(raw)
  const shape = welcomeShapeError(clean)
  if (shape) {
    const long = [...clean].length > WELCOME_TEXT_MAX
    throw new FeatureError(400, long ? 'too_long' : 'empty', shape)
  }
  // Same filter as answers, run on the whole text as one line.
  const res = filterAnswer(clean.replace(/\n/gu, ' '), WELCOME_TEXT_MAX * 2)
  if (!res.ok) {
    throw new FeatureError(
      400,
      'blocked',
      res.reason.startsWith('Personal info')
        ? 'Links, emails, usernames and phone numbers are not allowed in the welcome.'
        : 'Part of that message is not allowed. Please reword it.',
    )
  }
  return clean
}

// ------------------------------------------------------------------ redis helpers

export async function readWelcome(): Promise<ModWelcomeView | null> {
  return parseWelcome(await redis.get(MWK.current))
}

async function overLimit(
  kind: 'mod' | 'seen',
  userId: string,
  max: number,
): Promise<boolean> {
  const key = MWK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

/** True when the player should see the welcome (no dismissal, no streak record). */
export async function isFirstTime(userId: string): Promise<boolean> {
  const [seen, played] = await Promise.all([
    redis.get(MWK.seen(userId)),
    redis.exists(K.streak(userId)),
  ])
  return !seen && played === 0
}

// ------------------------------------------------------------------ routes

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username)
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can edit the welcome.',
    )
  if (await overLimit('mod', req.userId, MOD_ACTIONS_PER_MINUTE))
    throw tooMany()
  return req.userId
}

registerRoute(ModWelcomeEndpoint.Save, 'POST', async req => {
  await requireMod(req)
  const text = validateWelcome(req.body.text)
  const now = Date.now()
  const welcome: ModWelcomeView = {
    id: `${now.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
    text,
    updatedAt: now,
  }
  await redis.set(MWK.current, JSON.stringify(welcome))
  await logModAction({
    action: 'welcome_saved',
    source: 'mod-welcome',
    detail: text,
  })
  const rsp: ModWelcomeSaveRsp = {welcome}
  return rsp
})

registerRoute(ModWelcomeEndpoint.Clear, 'POST', async req => {
  await requireMod(req)
  const had = (await redis.get(MWK.current)) != null
  if (had) {
    await redis.del(MWK.current)
    await logModAction({action: 'welcome_cleared', source: 'mod-welcome'})
  }
  const rsp: ModWelcomeClearRsp = {cleared: had}
  return rsp
})

registerRoute(ModWelcomeEndpoint.Seen, 'POST', async req => {
  if (!req.userId)
    throw new FeatureError(401, 'login_required', 'Log in to save this.')
  if (await overLimit('seen', req.userId, SEEN_PER_MINUTE)) throw tooMany()
  await redis.set(MWK.seen(req.userId), '1')
  await redis.expire(MWK.seen(req.userId), userDataTtlSeconds)
  return {ok: true}
})

// ------------------------------------------------------------------ hooks

onStateExtras(MOD_WELCOME_ID, async c => {
  const [current, isMod] = await Promise.all([
    readWelcome(),
    c.userId ? c.isMod() : Promise.resolve(false),
  ])
  if (!current && !isMod) return undefined
  let welcome: ModWelcomeView | null = null
  if (current) {
    // Moderators see it in their editor, not as a first-time card.
    welcome =
      isMod || (c.userId && !(await isFirstTime(c.userId))) ? null : current
  }
  const out: ModWelcomeExtras = {
    isMod,
    welcome,
    current: isMod ? current : null,
  }
  return out
})

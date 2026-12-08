// Feature "account-gate": subreddit settings for the minimum Reddit account age (days) and karma
// a player needs to submit answers (both default 0 = off). Enforced through onAnswerGate:
// - Settings are re-validated on every read (memoised for CONFIG_MEMO_MS); a failed read falls
//   back to the last good values, or to "off" if none were ever read (the default is off).
// - Account facts (created date, link + comment karma) come from reddit.getUserById and are
//   cached per user in Redis for PROFILE_TTL_SECONDS. Only the facts are cached, never the
//   verdict, so a threshold change applies at once. Concurrent lookups share one request.
// - A failed lookup refuses the answer with a retryable 'server' error (fail closed, like the
//   hook runner), so an API outage never bypasses the gate.
// - Moderators are never gated (checked only after an account fails, so it costs nothing usually).
// - Refused players are counted per day (distinct users) for the mod-only hub panel.
// StateRsp.extras: mods get the gate values; gated players get their eligibility up front.
import {reddit, redis, settings} from '@devvit/web/server'
import type {SettingsValidationResponse} from '@devvit/web/shared'
import type {ErrorCode} from '../../shared/api.ts'
import {
  ACCOUNT_GATE_ID,
  type AccountGateConfig,
  AccountGateEndpoint,
  type AccountGateExtras,
  type AccountGateRule,
  AccountGateSetting,
  type AccountGateStatusRsp,
  gateEnabled,
  gateRuleError,
  parseGateRule,
} from '../../shared/features/account-gate.ts'
import {pluralLocale} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getCurrentDay} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onAnswerGate,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {isModerator} from '../perm.ts'

const ID = ACCOUNT_GATE_ID

/** How long account facts are cached per user. */
export const PROFILE_TTL_SECONDS = 3600
/** How long settings are memoised in memory. */
const CONFIG_MEMO_MS = 30_000
/** Status reads allowed per moderator per minute. */
export const STATUS_PER_MINUTE = 30
const DAY_MS = 86_400_000
/** Bound on the in-flight lookup map. */
const IN_FLIGHT_MAX = 500

export const AGK = {
  /** string: JSON CachedProfile. TTL PROFILE_TTL_SECONDS. */
  profile: (userId: string) => `agora:f:${ID}:user:${userId}`,
  /** hash: userId -> epoch ms of the first refusal on `day`. TTL userDataTtlSeconds. */
  blocked: (day: number) => `agora:f:${ID}:blocked:${day}`,
  /** string counter with TTL: per-minute status reads. */
  rate: (userId: string, minute: number) =>
    `agora:f:${ID}:rl:${userId}:${minute}`,
} as const

const rules = Object.keys(AccountGateSetting) as AccountGateRule[]
export const GATE_OFF: Readonly<AccountGateConfig> = {
  minAgeDays: 0,
  minKarma: 0,
}

/** Reddit account facts the gate needs. */
export type AccountProfile = {
  /** Account creation, epoch ms. */
  createdAt: number
  /** Link + comment karma. */
  karma: number
}

export type GateVerdict = {ok: true} | {ok: false; message: string}

// ------------------------------------------------------------------ pure helpers

/**
 * Pure: whether an account meets the gate, with a friendly explanation when it does not.
 * Unmet requirements are all named in one message so the player knows the whole picture.
 */
export function evaluateGate(
  profile: AccountProfile,
  config: AccountGateConfig,
  now: number,
): GateVerdict {
  const reasons: string[] = []
  let wait: string | null = null
  if (config.minAgeDays > 0) {
    const ageMs = Math.max(0, now - profile.createdAt)
    const needMs = config.minAgeDays * DAY_MS
    if (ageMs < needMs) {
      reasons.push(
        `an account at least ${pluralLocale(config.minAgeDays, 'day', 'days', 'en-US')} old`,
      )
      const left = Math.ceil((needMs - ageMs) / DAY_MS)
      wait =
        left <= 1
          ? 'Yours gets there within a day.'
          : `Yours gets there in ${pluralLocale(left, 'day', 'days', 'en-US')}.`
    }
  }
  let karmaNote: string | null = null
  if (config.minKarma > 0 && profile.karma < config.minKarma) {
    reasons.push(
      `at least ${pluralLocale(config.minKarma, 'karma', 'karma', 'en-US')}`,
    )
    karmaNote = `You have ${pluralLocale(Math.max(0, profile.karma), 'karma', 'karma', 'en-US')} so far.`
  }
  if (reasons.length === 0) return {ok: true}
  const parts = [
    `To keep answers fair, this community asks for ${reasons.join(' and ')} to submit an answer.`,
    wait,
    karmaNote,
    "You can still play today's board.",
  ].filter((x): x is string => !!x)
  return {ok: false, message: parts.join(' ')}
}

/** Pure: a stored profile from Redis JSON, or null when missing/malformed. */
export function parseProfile(
  raw: string | null | undefined,
): AccountProfile | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<AccountProfile> | null
    if (
      !v ||
      typeof v.createdAt !== 'number' ||
      !Number.isFinite(v.createdAt) ||
      typeof v.karma !== 'number' ||
      !Number.isFinite(v.karma)
    )
      return null
    return {createdAt: v.createdAt, karma: v.karma}
  } catch {
    return null
  }
}

/** Pure: settings values -> validated config (invalid or missing values are 0 = off). */
export function configFromSettings(
  all: Record<string, unknown>,
): AccountGateConfig {
  const out: AccountGateConfig = {...GATE_OFF}
  for (const name of rules) {
    const raw = all[AccountGateSetting[name]]
    if (raw === undefined || raw === null || raw === '') continue
    const v = parseGateRule(name, raw)
    if (v === null) {
      console.warn(
        `${ID}: ignoring invalid ${AccountGateSetting[name]}=${JSON.stringify(raw)}`,
      )
      continue
    }
    out[name] = v
  }
  return out
}

// ------------------------------------------------------------------ settings

let memo: {config: AccountGateConfig; until: number} | null = null
let lastGood: AccountGateConfig | null = null

/** Test hook: forget memoised settings (and with `all`, the last good values and lookups). */
export function resetAccountGateCache(all = true): void {
  memo = null
  if (!all) return
  lastGood = null
  inFlight.clear()
}

/** Effective gate config. Never throws. */
export async function getGateConfig(fresh = false): Promise<AccountGateConfig> {
  const now = Date.now()
  if (!fresh && memo && memo.until > now) return {...memo.config}
  try {
    const values = await Promise.all(
      rules.map(name => settings.get(AccountGateSetting[name])),
    )
    const all: Record<string, unknown> = {}
    rules.forEach((name, i) => {
      all[AccountGateSetting[name]] = values[i]
    })
    const config = configFromSettings(all)
    memo = {config, until: now + CONFIG_MEMO_MS}
    lastGood = config
    return {...config}
  } catch (err) {
    console.error(`${ID}: reading settings failed`, err)
    // Keep enforcing what we last knew; the default (never read) is off.
    return {...(lastGood ?? GATE_OFF)}
  }
}

// ------------------------------------------------------------------ account lookup

const inFlight = new Map<string, Promise<AccountProfile>>()

async function fetchProfile(userId: string): Promise<AccountProfile> {
  const key = AGK.profile(userId)
  const cached = parseProfile(await redis.get(key))
  if (cached) return cached
  const user = await reddit.getUserById(userId as `t2_${string}`)
  if (!user) throw Error(`user ${userId} not found`)
  const createdAt = user.createdAt?.getTime()
  const karma = (user.linkKarma ?? 0) + (user.commentKarma ?? 0)
  if (createdAt === undefined || !Number.isFinite(createdAt))
    throw Error(`user ${userId} has no creation date`)
  if (!Number.isFinite(karma)) throw Error(`user ${userId} has no karma`)
  const profile: AccountProfile = {createdAt, karma}
  try {
    await redis.set(key, JSON.stringify(profile))
    await redis.expire(key, PROFILE_TTL_SECONDS)
  } catch (err) {
    console.error(`${ID}: caching profile failed`, err)
  }
  return profile
}

/** Cached account facts for `userId`; throws when Reddit cannot tell us. */
export async function getProfile(userId: string): Promise<AccountProfile> {
  if (!/^t2_[a-z0-9_]+$/i.test(userId)) throw Error(`bad user id ${userId}`)
  const pending = inFlight.get(userId)
  if (pending !== undefined) return pending
  if (inFlight.size >= IN_FLIGHT_MAX) return fetchProfile(userId)
  const p = fetchProfile(userId).finally(() => inFlight.delete(userId))
  inFlight.set(userId, p)
  return p
}

async function recordBlocked(day: number, userId: string, now: number) {
  const key = AGK.blocked(day)
  try {
    if ((await redis.hSetNX(key, userId, String(now))) === 1)
      await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`${ID}: recording refusal failed`, err)
  }
}

const lookupFailed: {code: ErrorCode; message: string} = {
  code: 'server',
  message:
    "We couldn't check your Reddit account just now. Please try again in a minute.",
}

// ------------------------------------------------------------------ hooks

onAnswerGate(ID, async c => {
  const config = await getGateConfig()
  if (!gateEnabled(config)) return null
  let profile: AccountProfile
  try {
    profile = await getProfile(c.userId)
  } catch (err) {
    console.error(`${ID}: account lookup for ${c.userId} failed`, err)
    // A moderator is never gated, even while Reddit is unreachable for the profile.
    if (c.username && (await isModerator(c.username))) return null
    return {...lookupFailed}
  }
  const now = Date.now()
  const verdict = evaluateGate(profile, config, now)
  if (verdict.ok) return null
  if (c.username && (await isModerator(c.username))) return null
  await recordBlocked(c.postDay, c.userId, now)
  return {code: 'blocked', message: verdict.message}
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const config = await getGateConfig()
  const enabled = gateEnabled(config)
  if (await c.isMod()) {
    const extras: AccountGateExtras = {isMod: true, config, enabled}
    return extras
  }
  if (!enabled) return undefined
  try {
    const verdict = evaluateGate(await getProfile(c.userId), config, Date.now())
    const extras: AccountGateExtras = verdict.ok
      ? {isMod: false, eligible: true, message: null}
      : {isMod: false, eligible: false, message: verdict.message}
    return extras
  } catch (err) {
    // The answer gate re-checks on submit; the state just goes without a heads-up.
    console.error(`${ID}: state lookup for ${c.userId} failed`, err)
    return undefined
  }
})

// ------------------------------------------------------------------ routes

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = AGK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > STATUS_PER_MINUTE
}

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username)
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(403, 'not_found', 'Moderators only.')
  if (await rateLimited(req.userId, Date.now()))
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  return req.userId
}

registerRoute(AccountGateEndpoint.Status, 'GET', async req => {
  await requireMod(req)
  const config = await getGateConfig(true)
  const day = req.currentDay || (await getCurrentDay())
  let blockedToday = 0
  try {
    blockedToday = await redis.hLen(AGK.blocked(day))
  } catch (err) {
    console.error(`${ID}: reading blocked count failed`, err)
  }
  const rsp: AccountGateStatusRsp = {
    config,
    enabled: gateEnabled(config),
    blockedToday,
    day,
    cacheSeconds: PROFILE_TTL_SECONDS,
    modsExempt: true,
  }
  return rsp
})

for (const name of rules) {
  registerRoute(
    AccountGateEndpoint.validate(name),
    'POST',
    async (req): Promise<SettingsValidationResponse> => {
      const error = gateRuleError(name, req.body.value)
      return error ? {success: false, error} : {success: true}
    },
  )
}

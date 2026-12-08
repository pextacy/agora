// Account gate (feature "account-gate"): subreddit settings for the minimum Reddit account age
// (days) and karma a player needs to submit answers. Both default to 0 (off). Players who do not
// qualify can still play the guess board; their answer is refused with code 'blocked' and a
// friendly message. Mods see the gate in a mod-only hub panel (GET api/f/account-gate/status).

export const ACCOUNT_GATE_ID = 'account-gate'

/** Names of the install settings (keys under settings.subreddit in the devvit fragment). */
export const AccountGateSetting = {
  minAgeDays: 'agoraAccountGateMinAgeDays',
  minKarma: 'agoraAccountGateMinKarma',
} as const

export type AccountGateRule = keyof typeof AccountGateSetting

/** Inclusive integer range each setting accepts (0 = off). */
export const AccountGateRange: Record<
  AccountGateRule,
  {min: number; max: number}
> = {
  minAgeDays: {min: 0, max: 3650},
  minKarma: {min: 0, max: 1_000_000},
}

export const AccountGateLabel: Record<AccountGateRule, string> = {
  minAgeDays: 'Minimum account age (days)',
  minKarma: 'Minimum karma',
}

export const AccountGateEndpoint = {
  /** GET, moderators only: current gate values and today's blocked count. */
  Status: 'api/f/account-gate/status',
  /** Settings validation endpoints (one per number setting). */
  validate: (name: AccountGateRule) =>
    `internal/f/account-gate/validate/${name}` as const,
} as const

export type AccountGateConfig = Record<AccountGateRule, number>

/** GET api/f/account-gate/status. */
export type AccountGateStatusRsp = {
  config: AccountGateConfig
  /** True when at least one threshold is above 0. */
  enabled: boolean
  /** Distinct players refused an answer on the current day's post. */
  blockedToday: number
  /** The day `blockedToday` counts. */
  day: number
  /** How long an account lookup is cached (seconds), so mods know when changes reach players. */
  cacheSeconds: number
  /** Moderators are never gated. */
  modsExempt: true
}

/**
 * StateRsp.extras['account-gate']. Mods get {isMod: true, config}; logged-in players get their
 * eligibility only while a gate is on (undefined otherwise, so most states carry nothing).
 */
export type AccountGateExtras =
  | {isMod: true; config: AccountGateConfig; enabled: boolean}
  | {isMod: false; eligible: boolean; message: string | null}

export function isAccountGateExtras(v: unknown): v is AccountGateExtras {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  if (o.isMod === true) {
    const c = o.config as Record<string, unknown> | null | undefined
    return (
      !!c &&
      typeof c === 'object' &&
      typeof c.minAgeDays === 'number' &&
      typeof c.minKarma === 'number' &&
      typeof o.enabled === 'boolean'
    )
  }
  return (
    o.isMod === false &&
    typeof o.eligible === 'boolean' &&
    (o.message === null || typeof o.message === 'string')
  )
}

export function isAccountGateStatusRsp(v: unknown): v is AccountGateStatusRsp {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  const c = o.config as Record<string, unknown> | null | undefined
  return (
    !!c &&
    typeof c === 'object' &&
    typeof c.minAgeDays === 'number' &&
    typeof c.minKarma === 'number' &&
    typeof o.enabled === 'boolean' &&
    typeof o.blockedToday === 'number' &&
    typeof o.day === 'number' &&
    typeof o.cacheSeconds === 'number'
  )
}

/**
 * Pure: a whole number within the rule's range, or null. Accepts numbers and numeric strings
 * (settings may come back as either) and one-element arrays.
 */
export function parseGateRule(
  name: AccountGateRule,
  raw: unknown,
): number | null {
  let n: number
  if (typeof raw === 'number') n = raw
  else if (typeof raw === 'string' && /^\s*-?\d+(\.0+)?\s*$/.test(raw))
    n = Number(raw)
  else if (Array.isArray(raw) && raw.length === 1)
    return parseGateRule(name, raw[0])
  else return null
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null
  const {min, max} = AccountGateRange[name]
  return n >= min && n <= max ? n : null
}

/** Pure: the validation error for a setting value, or null when valid (empty = off). */
export function gateRuleError(
  name: AccountGateRule,
  raw: unknown,
): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (parseGateRule(name, raw) !== null) return null
  const {min, max} = AccountGateRange[name]
  return `${AccountGateLabel[name]} must be a whole number from ${min} to ${max.toLocaleString('en-US')}.`
}

export const gateEnabled = (c: AccountGateConfig): boolean =>
  c.minAgeDays > 0 || c.minKarma > 0

/** Pure: one-line description of the gate, e.g. "Accounts 7+ days old with 50+ karma". */
export function describeGate(c: AccountGateConfig): string {
  const parts: string[] = []
  if (c.minAgeDays > 0)
    parts.push(
      `accounts at least ${c.minAgeDays} ${c.minAgeDays === 1 ? 'day' : 'days'} old`,
    )
  if (c.minKarma > 0)
    parts.push(`at least ${c.minKarma.toLocaleString('en-US')} karma`)
  if (parts.length === 0) return 'Off: every logged-in player can answer.'
  const text = parts.join(' with ')
  return `On: answers need ${text}.`
}

// Feature switches (feature "feature-toggles"): moderators switch off any "✦ More" hub feature
// for the whole subreddit. Switched-off features vanish from the hub and their cards stay
// hidden on the main screen. Contract for the mod routes and StateRsp.extras['feature-toggles'].

export const FeatureTogglesEndpoint = {
  /** POST {id, enabled} (mods only). */
  Set: 'api/f/feature-toggles/set',
  /** POST {} (mods only): switch everything back on. */
  Reset: 'api/f/feature-toggles/reset',
} as const

/**
 * Never switchable: the switch panel and the shells that host everything else, plus features
 * players rely on for safety, privacy or fairness (reporting a tile, their own data, the pause
 * notice, the account gate note) and the mod accountability tools.
 */
export const PROTECTED_FEATURES: readonly string[] = [
  'feature-toggles',
  'hub',
  'settings',
  'help',
  'faq',
  'reports',
  'my-data',
  'game-pause',
  'account-gate',
  'anti-cheat',
  'mod-dashboard',
  'mod-audit-log',
  'mod-health',
  'client-errors',
]

/** Upper bound on stored switches (there are about fifty hub features). */
export const MAX_DISABLED = 120

export type FeatureTogglesExtras = {
  /** Feature ids switched off in this subreddit, sorted. */
  disabled: string[]
  /** UI hint only; every mod route re-checks. */
  isMod: boolean
}

export type FeatureTogglesSetReq = {id: string; enabled: boolean}
export type FeatureTogglesRsp = {disabled: string[]}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

export function isFeatureId(v: unknown): v is string {
  return typeof v === 'string' && ID_RE.test(v)
}

export function isSwitchable(id: string): boolean {
  return isFeatureId(id) && !PROTECTED_FEATURES.includes(id)
}

/** Valid, switchable, unique ids, sorted and capped. */
export function cleanDisabled(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const set = new Set<string>()
  for (const v of raw) if (typeof v === 'string' && isSwitchable(v)) set.add(v)
  return [...set].sort().slice(0, MAX_DISABLED)
}

/**
 * The feature that owns a CSS class, by the project's `f-<id>` / `f-<id>-...` naming rule.
 * When ids nest ("mod" and "mod-polls") the longest match wins.
 */
export function classOwner(
  className: string,
  ids: readonly string[],
): string | null {
  if (!className.startsWith('f-')) return null
  const rest = className.slice(2)
  let best: string | null = null
  for (const id of ids) {
    if (rest !== id && !rest.startsWith(`${id}-`)) continue
    if (best === null || id.length > best.length) best = id
  }
  return best
}

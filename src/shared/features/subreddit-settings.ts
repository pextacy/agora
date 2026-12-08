// Subreddit settings (#41) + prompt schedule manager (#42): shared contract.
// - Install settings (devvit settings.subreddit) tune strikes, board size and board thresholds.
// - StateRsp.extras['subreddit-settings'] tells players which house rules are in effect.
// - Mods manage upcoming questions from the subreddit menu "Agora: Upcoming questions".

export const SUBREDDIT_SETTINGS_ID = 'subreddit-settings'

/** Names of the install settings (keys under settings.subreddit in the devvit fragment). */
export const HouseRuleSetting = {
  strikes: 'agoraStrikes',
  boardSize: 'agoraBoardSize',
  minAnswersForRealBoard: 'agoraMinAnswers',
  minClusterCount: 'agoraMinClusterCount',
} as const

export type HouseRuleName = keyof typeof HouseRuleSetting

/** Inclusive integer range each setting accepts. */
export const HouseRuleRange: Record<HouseRuleName, {min: number; max: number}> =
  {
    strikes: {min: 2, max: 5},
    boardSize: {min: 5, max: 10},
    minAnswersForRealBoard: {min: 5, max: 100},
    minClusterCount: {min: 1, max: 5},
  }

/** Human labels used in validation errors and the house-rules modal. */
export const HouseRuleLabel: Record<HouseRuleName, string> = {
  strikes: 'Strikes per game',
  boardSize: 'Tiles per board',
  minAnswersForRealBoard: 'Answers needed for a community board',
  minClusterCount: 'Answers needed for a tile',
}

export type HouseRules = Record<HouseRuleName, number>

/** StateRsp.extras['subreddit-settings']. */
export type SubredditSettingsExtras = {
  /** Effective values (settings validated, defaults for anything missing or invalid). */
  rules: HouseRules
  /** The app defaults (config/limits.json), so the client can show what changed. */
  defaults: HouseRules
  /** Names of the rules that differ from the defaults. */
  custom: HouseRuleName[]
}

export const SubredditSettingsEndpoint = {
  /** Settings validation endpoints (one per number setting). */
  validate: (name: HouseRuleName) =>
    `internal/f/subreddit-settings/validate/${name}` as const,
  MenuUpcoming: 'internal/f/subreddit-settings/menu/upcoming',
  FormUpcoming: 'internal/f/subreddit-settings/form/upcoming',
} as const

/** Form name of the "Upcoming questions" form (globally unique). */
export const UPCOMING_FORM = 'subredditSettingsUpcomingForm'

/**
 * Pure: an integer within the rule's range, or null if `raw` is not a whole number
 * in range. Accepts numbers and numeric strings (settings may come back as either).
 */
export function parseHouseRule(
  name: HouseRuleName,
  raw: unknown,
): number | null {
  let n: number
  if (typeof raw === 'number') n = raw
  else if (typeof raw === 'string' && /^\s*-?\d+(\.0+)?\s*$/.test(raw))
    n = Number(raw)
  else if (Array.isArray(raw) && raw.length === 1)
    return parseHouseRule(name, raw[0])
  else return null
  if (!Number.isFinite(n) || !Number.isInteger(n)) return null
  const {min, max} = HouseRuleRange[name]
  return n >= min && n <= max ? n : null
}

/** Pure: the validation error for a setting value, or null when valid (undefined/empty = use default). */
export function houseRuleError(
  name: HouseRuleName,
  raw: unknown,
): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (parseHouseRule(name, raw) !== null) return null
  const {min, max} = HouseRuleRange[name]
  return `${HouseRuleLabel[name]} must be a whole number from ${min} to ${max}.`
}

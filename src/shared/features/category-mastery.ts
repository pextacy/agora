// Feature "category-mastery": per-theme mastery. Every seed prompt in config/prompts.json carries a
// theme (home, food, internet...); when a player finishes a board built from a themed question the
// final score is recorded under that theme. The hub panel "Theme mastery" shows one bar per theme
// (average score + games played), plus the player's strongest and weakest theme.
// Contract for GET api/f/category-mastery/summary, POST api/f/category-mastery/reset,
// StateRsp.extras['category-mastery'] and GuessRsp.extras['category-mastery'] (finish).

export const CATEGORY_MASTERY_ID = 'category-mastery'

export const CategoryMasteryEndpoint = {
  Summary: 'api/f/category-mastery/summary',
  Reset: 'api/f/category-mastery/reset',
} as const

/** Games a theme needs before it can be named strongest or weakest. */
export const MASTERY_MIN_GAMES = 2
/** Recorded scores are clamped to 0..MASTERY_SCORE_CAP (boosted modes can exceed 100). */
export const MASTERY_SCORE_CAP = 300

export type MasteryTier = 'unplayed' | 'novice' | 'adept' | 'expert' | 'master'

/** Display data of a theme. */
export type MasteryCategoryRef = {id: string; label: string; emoji: string}

/** One theme's record for the player. */
export type MasteryCategoryStat = MasteryCategoryRef & {
  games: number
  /** Average final score, one decimal; 0 when unplayed. */
  average: number
  best: number
  wins: number
  tier: MasteryTier
}

/** GET summary response. */
export type MasterySummaryRsp = {
  /** Every theme of the seed prompts, in display order (unplayed ones included). */
  categories: MasteryCategoryStat[]
  strongest: MasteryCategoryStat | null
  weakest: MasteryCategoryStat | null
  totalGames: number
  minGames: number
  /** Theme of the board on the viewed post, if it has one. */
  current: MasteryCategoryRef | null
}

export type MasteryResetReq = {confirm: true}
export type MasteryResetRsp = {cleared: boolean}

/** StateRsp.extras['category-mastery']: theme of the board being played, and (after the game) your record in it. */
export type MasteryStateExtras = {
  category: MasteryCategoryRef | null
  /** Your record in that theme once your game on this post is over (null while playing / logged out). */
  stat: MasteryCategoryStat | null
}

/** GuessRsp.extras['category-mastery'] when a game just finished on a themed board. */
export type MasteryFinishExtras = {
  category: MasteryCategoryRef
  /** Score recorded for this game (clamped). */
  score: number
  stat: MasteryCategoryStat
  /** Average before this game; null if it was the first game in the theme. */
  previousAverage: number | null
  newBest: boolean
}

const KNOWN: Readonly<Record<string, {label: string; emoji: string}>> = {
  home: {label: 'Home', emoji: '🏠'},
  food: {label: 'Food', emoji: '🍕'},
  internet: {label: 'Internet', emoji: '🌐'},
  work: {label: 'Work', emoji: '💼'},
  school: {label: 'School', emoji: '🎒'},
  travel: {label: 'Travel', emoji: '✈️'},
  hobbies: {label: 'Hobbies', emoji: '🎨'},
  reddit: {label: 'Reddit', emoji: '👽'},
  nostalgia: {label: 'Nostalgia', emoji: '📼'},
  weekend: {label: 'Weekend', emoji: '🌤️'},
}

/** Display order of the known themes; unknown ones follow alphabetically. */
export const MASTERY_KNOWN_ORDER: readonly string[] = Object.keys(KNOWN)

/** Valid theme id (lower-case slug), as stored in config/prompts.json. */
export function isMasteryCategoryId(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(v)
}

/** Label + emoji for a theme id; unknown ids get a capitalised label and a generic mark. */
export function masteryCategoryRef(id: string): MasteryCategoryRef {
  const k = KNOWN[id]
  if (k) return {id, ...k}
  const label = id
    .split('-')
    .filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
  return {id, label: label || id, emoji: '✦'}
}

/** Tier from games played and average score. */
export function masteryTier(games: number, average: number): MasteryTier {
  if (!(games > 0)) return 'unplayed'
  if (games >= 5 && average >= 70) return 'master'
  if (games >= 3 && average >= 50) return 'expert'
  if (average >= 30) return 'adept'
  return 'novice'
}

export function masteryTierLabel(t: MasteryTier): string {
  switch (t) {
    case 'master':
      return 'Master'
    case 'expert':
      return 'Expert'
    case 'adept':
      return 'Adept'
    case 'novice':
      return 'Novice'
    default:
      return 'Not played'
  }
}

/** Strongest and weakest themes among those with at least `minGames` games (distinct; weakest null with one). */
export function pickExtremes(
  stats: readonly MasteryCategoryStat[],
  minGames: number = MASTERY_MIN_GAMES,
): {
  strongest: MasteryCategoryStat | null
  weakest: MasteryCategoryStat | null
} {
  const ranked = stats
    .filter(s => s.games >= Math.max(1, minGames))
    .slice()
    .sort(
      (a, b) =>
        b.average - a.average || b.games - a.games || a.id.localeCompare(b.id),
    )
  const strongest = ranked[0] ?? null
  // Weakest: lowest average; on ties, the one with more games is the surer weakness.
  const last = ranked.length > 1 ? ranked[ranked.length - 1] : undefined
  const minAvg = last?.average
  const weakest =
    last && minAvg !== undefined && strongest && minAvg < strongest.average
      ? (ranked
          .filter(s => s.average === minAvg)
          .sort((a, b) => b.games - a.games || a.id.localeCompare(b.id))[0] ??
        null)
      : null
  return {strongest, weakest}
}

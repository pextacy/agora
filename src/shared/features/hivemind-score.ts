// Hive-mind score (feature "hivemind-score"): contract for GET api/f/hivemind-score/history,
// POST api/f/hivemind-score/reset and the extras payload in StateRsp.extras['hivemind-score'].
// Every day you answered is scored at rollover: was your answer's group on the top board
// ("in sync with the crowd"), and what share of the subreddit gave it.

export const HivemindEndpoint = {
  /** GET ?before=<day>&limit=<n>: one page of scored days, newest first. */
  History: 'api/f/hivemind-score/history',
  /** POST {confirm: true}: forget every scored day and the lifetime totals. */
  Reset: 'api/f/hivemind-score/reset',
} as const

/** Days per page when the client does not ask for a size. */
export const HIVEMIND_PAGE_SIZE = 10
/** Largest page a client may ask for. */
export const HIVEMIND_MAX_PAGE = 30
/** Scored days kept per player for the history list (lifetime totals keep counting). */
export const HIVEMIND_MAX_DAYS = 60
/** Scored days needed before the hive-mind title means anything. */
export const HIVEMIND_MIN_DAYS_FOR_TITLE = 3

/**
 * How one answer did against the crowd.
 * - sync: its group made the top board (in sync with the crowd).
 * - off: its group got a rank, but below the board.
 * - unranked: no group matched it (a one-off answer).
 * - hidden: its group was removed from the board by moderators.
 */
export type HivemindOutcome = 'sync' | 'off' | 'unranked' | 'hidden'

export type HivemindDay = {
  day: number
  prompt: string
  /** The player's own answer, display-cleaned. */
  answer: string
  outcome: HivemindOutcome
  /** Label of the group the answer fell into (null when unranked or removed by mods). */
  label: string | null
  /** 1-based tile rank on the live board when in sync, else null. */
  rank: number | null
  /** Percent of that day's answers in the same group, one decimal (0 when unranked). */
  share: number
  /** Percent of that day's answerers who were in sync (null when unknown). */
  crowdSync: number | null
}

/** Lifetime totals. */
export type HivemindSummary = {
  /** Days scored (answered on a day with a real, non-seeded board). */
  days: number
  /** Days the answer was in sync. */
  inSync: number
  /** Whole-number percent of days in sync (0 when no days). */
  syncPct: number
  /** Average share of the player's groups, one decimal. */
  avgShare: number
  /** Consecutive most recent answered days in sync (a skipped day ends it). */
  streak: number
}

/** StateRsp.extras['hivemind-score'] (logged-in players only). */
export type HivemindExtras = {
  summary: HivemindSummary
  /** Most recent scored day, or null before the first one. */
  last: HivemindDay | null
}

export type HivemindHistoryRsp = {
  summary: HivemindSummary
  items: HivemindDay[]
  /** Scored days kept in the history list (all pages). */
  total: number
  /** Pass as `before` to get the next (older) page; null on the last page. */
  nextBefore: number | null
}

export type HivemindResetReq = {confirm: true}
export type HivemindResetRsp = {cleared: number; summary: HivemindSummary}

export const emptyHivemindSummary = (): HivemindSummary => ({
  days: 0,
  inSync: 0,
  syncPct: 0,
  avgShare: 0,
  streak: 0,
})

/** "12.5%" / "40%" (drops a trailing .0). */
export function formatShare(pct: number): string {
  if (!Number.isFinite(pct)) return '0%'
  const r = Math.round(pct * 10) / 10
  return `${Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1)}%`
}

/** Playful title for a hive-mind percentage (pure; shared by client and tests). */
export function hivemindTitle(s: HivemindSummary): string {
  if (s.days < HIVEMIND_MIN_DAYS_FOR_TITLE) return 'Warming up'
  if (s.syncPct >= 80) return 'Queen of the hive'
  if (s.syncPct >= 60) return 'Worker bee'
  if (s.syncPct >= 40) return 'Drifting with the swarm'
  if (s.syncPct >= 20) return 'Free thinker'
  return 'Lone wolf'
}

/** One-line description of a scored day's outcome. */
export function hivemindOutcomeText(d: HivemindDay): string {
  switch (d.outcome) {
    case 'sync': {
      const where = d.rank !== null ? `#${d.rank} on the board` : 'on the board'
      return `In sync · ${where} · ${formatShare(d.share)} said it too`
    }
    case 'off':
      return `Off the board · ${formatShare(d.share)} said it too`
    case 'hidden':
      return 'Removed from the board by moderators'
    default:
      return 'A one-off: nobody else said it'
  }
}

/** Short chip text for an outcome. */
export function hivemindOutcomeBadge(o: HivemindOutcome): string {
  switch (o) {
    case 'sync':
      return 'In sync'
    case 'off':
      return 'Off board'
    case 'hidden':
      return 'Removed'
    default:
      return 'One-off'
  }
}

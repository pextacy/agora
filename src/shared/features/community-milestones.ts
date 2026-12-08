// Community milestones (feature "community-milestones"): subreddit-wide counters (answers, games
// finished, perfect boards, unique players) with milestone thresholds 100, 500, 1000, 5000 ...
// Contract for GET api/f/community-milestones/overview, POST api/f/community-milestones/dismiss,
// StateRsp.extras['community-milestones'] and GuessRsp.extras['community-milestones'] (finish).

export const CommunityMilestonesEndpoint = {
  Overview: 'api/f/community-milestones/overview',
  Dismiss: 'api/f/community-milestones/dismiss',
} as const

export const MILESTONE_METRICS = [
  'answers',
  'games',
  'perfect',
  'players',
] as const
export type MilestoneMetric = (typeof MILESTONE_METRICS)[number]

/** How long a freshly reached milestone is celebrated in the header banner. */
export const BANNER_WINDOW_MS = 24 * 60 * 60 * 1000

/** Display copy per metric: tile label, unit noun (singular/plural) and icon. */
export const METRIC_INFO: Readonly<
  Record<MilestoneMetric, {label: string; one: string; many: string}>
> = {
  answers: {
    label: 'Answers given',
    one: 'answer',
    many: 'answers',
  },
  games: {
    label: 'Games finished',
    one: 'game finished',
    many: 'games finished',
  },
  perfect: {
    label: 'Perfect boards',
    one: 'perfect board',
    many: 'perfect boards',
  },
  players: {
    label: 'Players',
    one: 'player',
    many: 'players',
  },
}

/** Largest threshold ever generated (keeps the ladder finite). */
export const MILESTONE_CAP = 1_000_000_000

/** 100, 500, 1000, 5000, 10000, 50000 ... up to MILESTONE_CAP. */
export const MILESTONE_LADDER: readonly number[] = (() => {
  const out: number[] = []
  for (let base = 100; base <= MILESTONE_CAP; base *= 10) {
    out.push(base)
    if (base * 5 <= MILESTONE_CAP) out.push(base * 5)
  }
  return out
})()

export function isMetric(v: unknown): v is MilestoneMetric {
  return (
    typeof v === 'string' &&
    (MILESTONE_METRICS as readonly string[]).includes(v)
  )
}

/** Stable id of a milestone, e.g. "games:1000". */
export function milestoneId(
  metric: MilestoneMetric,
  threshold: number,
): string {
  return `${metric}:${threshold}`
}

/** Parses "games:1000" back; null unless it names a real metric and ladder step. */
export function parseMilestoneId(
  id: unknown,
): {metric: MilestoneMetric; threshold: number} | null {
  if (typeof id !== 'string' || id.length > 40) return null
  const m = /^([a-z]+):(\d{1,10})$/.exec(id)
  if (!m) return null
  const metric = m[1]
  const threshold = Number(m[2])
  if (!isMetric(metric) || !MILESTONE_LADDER.includes(threshold)) return null
  return {metric, threshold}
}

/** Thresholds in (before, after]; empty when nothing was crossed. */
export function crossedThresholds(before: number, after: number): number[] {
  if (!Number.isFinite(before) || !Number.isFinite(after) || after <= before) {
    return []
  }
  return MILESTONE_LADDER.filter(t => t > before && t <= after)
}

/** Next threshold strictly above `value`, or null past the cap. */
export function nextThreshold(value: number): number | null {
  return MILESTONE_LADDER.find(t => t > value) ?? null
}

/** Highest threshold reached by `value` (0 when none). */
export function previousThreshold(value: number): number {
  let prev = 0
  for (const t of MILESTONE_LADDER) {
    if (t <= value) prev = t
    else break
  }
  return prev
}

/** 0..1 progress from the previous threshold (or 0) to the next one. */
export function progressToNext(value: number): number {
  const next = nextThreshold(value)
  if (next === null) return 1
  const prev = previousThreshold(value)
  const span = next - prev
  if (span <= 0) return 0
  return Math.max(0, Math.min(1, (value - prev) / span))
}

/** "1,000", "50,000"; also used for the counters. */
export function formatCount(n: number): string {
  if (!Number.isFinite(n)) return '0'
  return Math.max(0, Math.floor(n)).toLocaleString('en-US')
}

/** "1,000 games finished". */
export function describeMilestone(
  metric: MilestoneMetric,
  threshold: number,
): string {
  const info = METRIC_INFO[metric]
  return `${formatCount(threshold)} ${threshold === 1 ? info.one : info.many}`
}

/** One reached milestone. */
export type MilestoneView = {
  id: string
  metric: MilestoneMetric
  threshold: number
  /** Game day on which it was reached. */
  day: number
  /** Epoch ms when it was reached. */
  at: number
}

export type MetricView = {
  metric: MilestoneMetric
  value: number
  /** Next target, or null past the last ladder step. */
  next: number | null
  /** Previous step reached (0 when none). */
  prev: number
  /** 0..1 progress from prev to next. */
  progress: number
}

/** GET overview response. */
export type CommunityMilestonesOverviewRsp = {
  subreddit: string
  metrics: MetricView[]
  /** Every milestone reached, newest first. */
  reached: MilestoneView[]
  /** Newest milestone reached within BANNER_WINDOW_MS that this user has not dismissed. */
  banner: MilestoneView | null
}

export type CommunityMilestonesDismissReq = {id: string}
export type CommunityMilestonesDismissRsp = {dismissed: string}

/** StateRsp.extras['community-milestones']. */
export type CommunityMilestonesExtras = {
  banner: MilestoneView | null
}

/** GuessRsp.extras['community-milestones'] when this player's finish crossed milestones. */
export type CommunityMilestonesFinishExtras = {
  crossed: MilestoneView[]
}

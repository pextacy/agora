// Mod analytics (feature "mod-analytics"): contract for GET api/f/mod-analytics/summary and the
// StateRsp.extras['mod-analytics'] payload, plus pure helpers shared by server, client and tests
// (per-day stat maths, CSV export and line-chart geometry). Every endpoint re-checks moderator
// rights on the server; the isMod flag only decides whether the hub tile is shown.

export const MOD_ANALYTICS_ID = 'mod-analytics'

export const ModAnalyticsEndpoint = {
  /** GET ?days=N (ANALYTICS_DAYS_MIN..ANALYTICS_DAYS_MAX, default ANALYTICS_DAYS_MAX) -> ModAnalyticsRsp */
  Summary: 'api/f/mod-analytics/summary',
} as const

/** Longest window the panel can show (and how long daily counters are kept, plus a margin). */
export const ANALYTICS_DAYS_MAX = 30
export const ANALYTICS_DAYS_MIN = 7
/** Window choices offered in the panel. */
export const ANALYTICS_WINDOWS = [7, 14, 30] as const

/** StateRsp.extras['mod-analytics'] (only sent to logged-in users). */
export type ModAnalyticsExtras = {isMod: boolean}

/** Raw counters kept per game day (all integers). */
export type DayCounters = {
  /** Distinct players who finished the guess game of that day's post. */
  finishers: number
  /** Of those, players who won. */
  wins: number
  /** Sum of their final (server-computed) scores. */
  scoreSum: number
  /** Answers accepted for that day's prompt (live counter). */
  submitted: number
  /** Answers held when the day closed (set at rollover; null while open). */
  answersFinal: number | null
  /** Finishers of this day who also finished the previous day's game. */
  retained: number
}

/** One day of the summary, oldest first. */
export type DayStat = {
  day: number
  /** UTC date the day started (YYYY-MM-DD), or null if unknown. */
  date: string | null
  finishers: number
  answers: number
  /** Mean final score, one decimal; null with no finishers. */
  avgScore: number | null
  /** Percent of finishers who won, one decimal; null with no finishers. */
  winRate: number | null
  /** Players who finished both this day and the previous one. */
  retained: number
  /** retained as a percent of the previous day's finishers, one decimal; null if none. */
  retentionRate: number | null
}

export type AnalyticsTotals = {
  finishers: number
  answers: number
  avgScore: number | null
  winRate: number | null
  /** Mean of the defined daily retention rates, one decimal. */
  retentionRate: number | null
  /** Days in the window with at least one finisher or answer. */
  activeDays: number
}

export type ModAnalyticsRsp = {
  currentDay: number
  /** Window size actually used. */
  window: number
  days: DayStat[]
  totals: AnalyticsTotals
  generatedAt: number
}

// ------------------------------------------------------------------ pure helpers

const round1 = (n: number) => Math.round(n * 10) / 10

/** Non-negative integer from a stored counter value; junk reads as 0. */
export function counterOf(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

/** Parses a stored counters hash (missing/garbled fields read as zero). */
export function parseCounters(
  raw: Record<string, string> | null | undefined,
): DayCounters {
  const r = raw ?? {}
  const finishers = counterOf(r.finishers)
  return {
    finishers,
    wins: Math.min(counterOf(r.wins), finishers),
    scoreSum: counterOf(r.scoreSum),
    submitted: counterOf(r.submitted),
    answersFinal:
      r.answersFinal === undefined ? null : counterOf(r.answersFinal),
    retained: Math.min(counterOf(r.retained), finishers),
  }
}

/** UTC YYYY-MM-DD of an epoch-ms time, or null for 0/invalid. */
export function isoDate(ms: number | null | undefined): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  return new Date(ms).toISOString().slice(0, 10)
}

/** Derived stats of one day; `prevFinishers` is the previous day's finisher count. */
export function toDayStat(
  day: number,
  c: DayCounters,
  prevFinishers: number,
  date: string | null,
): DayStat {
  const answers = c.answersFinal ?? c.submitted
  return {
    day,
    date,
    finishers: c.finishers,
    answers,
    avgScore: c.finishers > 0 ? round1(c.scoreSum / c.finishers) : null,
    winRate: c.finishers > 0 ? round1((100 * c.wins) / c.finishers) : null,
    retained: c.retained,
    retentionRate:
      prevFinishers > 0
        ? round1((100 * Math.min(c.retained, prevFinishers)) / prevFinishers)
        : null,
  }
}

/** Window totals (score and win rate weighted by finishers). */
export function totalsOf(days: readonly DayStat[]): AnalyticsTotals {
  let finishers = 0
  let answers = 0
  let scoreSum = 0
  let wins = 0
  let activeDays = 0
  const rates: number[] = []
  for (const d of days) {
    finishers += d.finishers
    answers += d.answers
    if (d.avgScore !== null) scoreSum += d.avgScore * d.finishers
    if (d.winRate !== null) wins += (d.winRate / 100) * d.finishers
    if (d.retentionRate !== null) rates.push(d.retentionRate)
    if (d.finishers > 0 || d.answers > 0) activeDays++
  }
  return {
    finishers,
    answers,
    avgScore: finishers > 0 ? round1(scoreSum / finishers) : null,
    winRate: finishers > 0 ? round1((100 * wins) / finishers) : null,
    retentionRate:
      rates.length > 0
        ? round1(rates.reduce((a, b) => a + b, 0) / rates.length)
        : null,
    activeDays,
  }
}

/** Clamps a requested window (query string or number) to the allowed range. */
export function clampWindow(raw: unknown): number {
  const n =
    typeof raw === 'number' ? raw : Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n)) return ANALYTICS_DAYS_MAX
  return Math.max(
    ANALYTICS_DAYS_MIN,
    Math.min(ANALYTICS_DAYS_MAX, Math.floor(n)),
  )
}

export const CSV_HEADER = [
  'day',
  'date',
  'players',
  'answers',
  'avg_score',
  'win_rate_pct',
  'retained',
  'retention_pct',
] as const

function csvCell(v: string | number | null): string {
  if (v === null) return ''
  const s = String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** CSV (header + one line per day, oldest first, "\n" line ends; empty cells for n/a). */
export function analyticsCsv(days: readonly DayStat[]): string {
  const lines = [CSV_HEADER.join(',')]
  for (const d of days) {
    lines.push(
      [
        d.day,
        d.date,
        d.finishers,
        d.answers,
        d.avgScore,
        d.winRate,
        d.retained,
        d.retentionRate,
      ]
        .map(csvCell)
        .join(','),
    )
  }
  return `${lines.join('\n')}\n`
}

export type ChartPoint = {x: number; y: number; value: number}

/**
 * Line-chart geometry: values (null = gap) mapped into a width x height box with `pad` inset.
 * The y axis runs from 0 to max(values, minMax). Returns the points and an SVG path ("M..L..")
 * that breaks at gaps.
 */
export function chartGeometry(
  values: readonly (number | null)[],
  width: number,
  height: number,
  pad = 4,
  minMax = 1,
): {points: (ChartPoint | null)[]; path: string; max: number} {
  const defined = values.filter(
    (v): v is number => v !== null && Number.isFinite(v),
  )
  const max = Math.max(minMax, ...defined)
  const n = values.length
  const innerW = Math.max(0, width - 2 * pad)
  const innerH = Math.max(0, height - 2 * pad)
  const fx = (i: number) => pad + (n <= 1 ? innerW / 2 : (i * innerW) / (n - 1))
  const fy = (v: number) => pad + innerH - (Math.max(0, v) / max) * innerH
  const r2 = (v: number) => Math.round(v * 100) / 100
  const points = values.map((v, i) =>
    v === null || !Number.isFinite(v)
      ? null
      : {x: r2(fx(i)), y: r2(fy(v)), value: v},
  )
  let path = ''
  let pen = false
  for (const p of points) {
    if (!p) {
      pen = false
      continue
    }
    path += `${pen ? 'L' : 'M'}${p.x} ${p.y}`
    pen = true
  }
  return {points, path, max}
}

export function isModAnalyticsExtras(v: unknown): v is ModAnalyticsExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as {isMod?: unknown}).isMod === 'boolean'
  )
}

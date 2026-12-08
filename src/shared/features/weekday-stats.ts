// Weekday stats (feature "weekday-stats"): your own results by day of the week and time of day.
// The server keeps counts per UTC hour of the week (0 = Sunday 00:00 UTC); the client shifts them
// to the player's time zone, so weekday and hour buckets are both local. Contract for
// GET api/f/weekday-stats/me and POST api/f/weekday-stats/reset.

export const WeekdayStatsEndpoint = {
  Me: 'api/f/weekday-stats/me',
  Reset: 'api/f/weekday-stats/reset',
} as const

export const HOURS_PER_WEEK = 168

/** Per UTC hour of week: games, summed final score, wins. Arrays of HOURS_PER_WEEK. */
export type WeekdayStatsRsp = {
  games: number[]
  scores: number[]
  wins: number[]
}
export type WeekdayStatsResetReq = {confirm: true}
export type WeekdayStatsResetRsp = {ok: true}

export type StatsBar = {
  label: string
  games: number
  /** Average final score; null with no games. */
  avg: number | null
  wins: number
}

export type WeekdayStatsView = {
  /** Monday first. */
  weekdays: StatsBar[]
  /** Six 4-hour local buckets from midnight. */
  hours: StatsBar[]
  total: number
  /** Index into weekdays / hours with the best average (needs MIN_GAMES_FOR_BEST games). */
  bestWeekday: number | null
  bestHours: number | null
}

export const MIN_GAMES_FOR_BEST = 2

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const
export const WEEKDAY_NAMES = [
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
  'Sunday',
] as const
export const HOUR_BUCKETS = [
  '0-4h',
  '4-8h',
  '8-12h',
  '12-16h',
  '16-20h',
  '20-24h',
] as const
export const HOUR_BUCKET_NAMES = [
  'midnight to 4 am',
  '4 am to 8 am',
  '8 am to noon',
  'noon to 4 pm',
  '4 pm to 8 pm',
  '8 pm to midnight',
] as const

/** Pure: UTC hour of the week (0..167, Sunday 00:00 UTC = 0) for an epoch ms. */
export function hourOfWeek(ms: number): number {
  const d = new Date(ms)
  return d.getUTCDay() * 24 + d.getUTCHours()
}

/** Pure: whole-hour shift for a UTC offset in minutes (east positive), clamped to -12..14. */
export function shiftHours(offsetMinutes: number): number {
  if (!Number.isFinite(offsetMinutes)) return 0
  return Math.max(-12, Math.min(14, Math.round(offsetMinutes / 60)))
}

function cell(a: readonly number[], i: number): number {
  const v = a[i]
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

function best(bars: readonly StatsBar[]): number | null {
  let idx: number | null = null
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]
    if (!b || b.avg === null || b.games < MIN_GAMES_FOR_BEST) continue
    const cur = idx === null ? null : bars[idx]
    if (!cur || cur.avg === null || b.avg > cur.avg) idx = i
  }
  return idx
}

/**
 * Pure: folds UTC hour-of-week cells into local weekday and 4-hour buckets. `offsetMinutes` is the
 * local offset east of UTC (the negation of Date#getTimezoneOffset).
 */
export function aggregate(
  rsp: WeekdayStatsRsp,
  offsetMinutes: number,
): WeekdayStatsView {
  const shift = shiftHours(offsetMinutes)
  const wd = WEEKDAYS.map(() => ({g: 0, s: 0, w: 0}))
  const hr = HOUR_BUCKETS.map(() => ({g: 0, s: 0, w: 0}))
  let total = 0
  for (let utc = 0; utc < HOURS_PER_WEEK; utc++) {
    const g = cell(rsp.games, utc)
    if (g === 0) continue
    const s = cell(rsp.scores, utc)
    const w = Math.min(g, cell(rsp.wins, utc))
    const local =
      (((utc + shift) % HOURS_PER_WEEK) + HOURS_PER_WEEK) % HOURS_PER_WEEK
    const sundayFirst = Math.floor(local / 24)
    const day = wd[(sundayFirst + 6) % 7]
    const bucket = hr[Math.floor((local % 24) / 4)]
    for (const t of [day, bucket]) {
      if (!t) continue
      t.g += g
      t.s += s
      t.w += w
    }
    total += g
  }
  const bar = (label: string, t: {g: number; s: number; w: number}) => ({
    label,
    games: t.g,
    avg: t.g > 0 ? Math.round(t.s / t.g) : null,
    wins: t.w,
  })
  const weekdays = wd.map((t, i) => bar(WEEKDAYS[i] ?? '', t))
  const hours = hr.map((t, i) => bar(HOUR_BUCKETS[i] ?? '', t))
  return {
    weekdays,
    hours,
    total,
    bestWeekday: best(weekdays),
    bestHours: best(hours),
  }
}

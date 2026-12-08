// Feature "holiday-prompts": dated special questions (config/holiday-prompts.json). On a matching
// UTC date the rollover asks one instead of the next seed question, unless a moderator or the
// community queued a question. Contract for GET api/f/holiday-prompts/calendar and
// StateRsp.extras['holiday-prompts']. Pure date helpers live here so the client and tests share them.

export const HOLIDAY_PROMPTS_ID = 'holiday-prompts'

export const HolidayPromptsEndpoint = {
  Calendar: 'api/f/holiday-prompts/calendar',
} as const

/** Fixed date ({month, day}) or the nth weekday of a month (weekday 0 = Sunday, nth 1..5 or -1 = last). */
export type HolidayWhen =
  | {month: number; day: number}
  | {month: number; weekday: number; nth: number}

/** One entry of the calendar. The question itself stays a surprise until the day opens. */
export type HolidayDay = {
  id: string
  name: string
  emoji: string
  /** Next date (UTC, YYYY-MM-DD) on or after today. */
  next: string
  /** Whole days from today (UTC) to `next`; 0 = today. */
  inDays: number
}

export type HolidayCalendarRsp = {
  /** False when moderators turned special questions off. */
  enabled: boolean
  days: HolidayDay[]
}

/** StateRsp.extras['holiday-prompts']: present when the post's question is a special one. */
export type HolidayExtras = {
  /** Special day of the question asked on this post. */
  ask: {id: string; name: string; emoji: string} | null
}

export function isHolidayExtras(v: unknown): v is HolidayExtras {
  if (!v || typeof v !== 'object') return false
  const a = (v as {ask?: unknown}).ask
  if (a === null) return true
  return (
    !!a &&
    typeof a === 'object' &&
    typeof (a as {name?: unknown}).name === 'string' &&
    typeof (a as {emoji?: unknown}).emoji === 'string'
  )
}

const dayMs = 24 * 60 * 60 * 1000

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
}

/** Day of the month of the nth `weekday` (0 = Sunday) in `month` (1-12); nth -1 = last. Null if none. */
export function nthWeekday(
  year: number,
  month: number,
  weekday: number,
  nth: number,
): number | null {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (nth === -1) {
    const lastDow = new Date(Date.UTC(year, month - 1, last)).getUTCDay()
    return last - ((lastDow - weekday + 7) % 7)
  }
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
  const day = 1 + ((weekday - firstDow + 7) % 7) + (nth - 1) * 7
  return day <= last ? day : null
}

/** True when `when` is a well-formed rule. */
export function isHolidayWhen(v: unknown): v is HolidayWhen {
  if (!v || typeof v !== 'object') return false
  const w = v as Record<string, unknown>
  const int = (x: unknown, lo: number, hi: number) =>
    typeof x === 'number' && Number.isInteger(x) && x >= lo && x <= hi
  if (!int(w.month, 1, 12)) return false
  if ('day' in w) return int(w.day, 1, 31)
  return int(w.weekday, 0, 6) && (w.nth === -1 || int(w.nth, 1, 5))
}

/** Day of the month the rule falls on in `year`, or null (e.g. 29 Feb in a common year). */
export function dayInYear(when: HolidayWhen, year: number): number | null {
  if ('day' in when) {
    const last = new Date(Date.UTC(year, when.month, 0)).getUTCDate()
    return when.day <= last ? when.day : null
  }
  return nthWeekday(year, when.month, when.weekday, when.nth)
}

/** True when the UTC date of `ms` matches the rule. */
export function matchesDate(when: HolidayWhen, ms: number): boolean {
  const d = new Date(ms)
  if (d.getUTCMonth() + 1 !== when.month) return false
  return dayInYear(when, d.getUTCFullYear()) === d.getUTCDate()
}

export function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** Midnight UTC of the next date on or after `fromMs` that matches the rule (searches 8 years). */
export function nextOccurrence(when: HolidayWhen, fromMs: number): number {
  const from = new Date(fromMs)
  const today = Date.UTC(
    from.getUTCFullYear(),
    from.getUTCMonth(),
    from.getUTCDate(),
  )
  for (let y = from.getUTCFullYear(); y < from.getUTCFullYear() + 8; y++) {
    const day = dayInYear(when, y)
    if (day === null) continue
    const at = Date.UTC(y, when.month - 1, day)
    if (at >= today) return at
  }
  return Number.POSITIVE_INFINITY
}

/** Whole UTC days from the date of `fromMs` to midnight `atMs`. */
export function daysUntil(atMs: number, fromMs: number): number {
  const from = new Date(fromMs)
  const today = Date.UTC(
    from.getUTCFullYear(),
    from.getUTCMonth(),
    from.getUTCDate(),
  )
  return Math.round((atMs - today) / dayMs)
}

/** "Today", "Tomorrow", "In 12 days". */
export function inDaysText(n: number): string {
  if (n <= 0) return 'Today'
  if (n === 1) return 'Tomorrow'
  return `In ${n} days`
}

/** "31 Oct" for a YYYY-MM-DD date (UTC, locale-free so server and client agree). */
export function shortDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) return iso
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ]
  return `${Number(m[3])} ${months[Number(m[2]) - 1] ?? ''}`.trim()
}

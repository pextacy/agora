// Monthly recap (feature "monthly-recap"): "Your month in the Agora" for the previous UTC month
// (days played, answers found, best day, favourite theme, best streak), available from the 1st,
// with spoiler-free share text. Contract for GET api/f/monthly-recap/recap and
// StateRsp.extras['monthly-recap'].
import {plural} from '../util.ts'

export const MonthlyRecapEndpoint = {
  Recap: 'api/f/monthly-recap/recap',
} as const

/** The hub tile shows "New" during the first days of a month. */
export const RECAP_NEW_DAYS = 7

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

const pad = (n: number) => String(n).padStart(2, '0')

/** "2026-12" (UTC). */
export function monthKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`
}

/** The UTC month before the one containing `ms`. */
export function previousMonthKey(ms: number): string {
  const d = new Date(ms)
  return monthKey(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1))
}

export function isMonthKey(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v)
}

/** "November 2026". */
export function monthLabel(key: string): string {
  if (!isMonthKey(key)) return key
  const [y, m] = key.split('-')
  return `${MONTHS[Number(m) - 1]} ${y}`
}

/** "2026-12-08" (UTC). */
export function dateKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

/** "8 December" from "2026-12-08". */
export function dayLabel(date: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!m) return date
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] ?? ''}`.trim()
}

export type RecapTheme = {
  id: string
  label: string
  emoji: string
  games: number
}

export type MonthlyRecap = {
  month: string
  label: string
  daysPlayed: number
  games: number
  tilesFound: number
  totalScore: number
  perfect: number
  /** Day with the highest total score. */
  bestDay: {date: string; score: number; tiles: number} | null
  favouriteTheme: RecapTheme | null
  /** Longest streak seen at a finish during the month. */
  bestStreak: number
}

export type MonthlyRecapRsp = {
  /** Last month's recap; null when the player did not finish a game in it. */
  previous: MonthlyRecap | null
  /** This month so far; null before the first finish. */
  current: MonthlyRecap | null
}

export type MonthlyRecapExtras = {
  /** Previous month key. */
  month: string
  available: boolean
}

/** Spoiler-free: numbers and the theme only, never prompts or answers. */
export function recapShareText(r: MonthlyRecap, subreddit: string): string {
  const sub = subreddit ? ` in r/${subreddit}` : ''
  const lines = [
    `🏛️ My ${r.label} in the Agora${sub}`,
    `${plural(r.daysPlayed, 'day', 'days')} played · ${plural(r.tilesFound, 'answer', 'answers')} found`,
  ]
  if (r.perfect > 0)
    lines.push(`${plural(r.perfect, 'perfect board', 'perfect boards')}`)
  if (r.bestStreak > 1) lines.push(`Best streak: ${r.bestStreak} days`)
  if (r.favouriteTheme) {
    lines.push(
      `Favourite theme: ${r.favouriteTheme.emoji} ${r.favouriteTheme.label}`,
    )
  }
  return lines.join('\n')
}

export function isMonthlyRecapExtras(v: unknown): v is MonthlyRecapExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    isMonthKey((v as MonthlyRecapExtras).month) &&
    typeof (v as MonthlyRecapExtras).available === 'boolean'
  )
}

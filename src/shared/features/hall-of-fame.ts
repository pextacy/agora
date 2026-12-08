// Hall of Fame (feature "hall-of-fame"): contract for GET api/f/hall-of-fame/records,
// POST api/f/hall-of-fame/reset (moderators) and the finish payload in GuessRsp.extras['hall-of-fame'].
// Subreddit all-time records: highest single score, longest streak, most perfect boards, most
// games played and fastest perfect board (timed by this feature from the first counted guess).

export const HALL_OF_FAME_ID = 'hall-of-fame'

export const HallOfFameEndpoint = {
  Records: 'api/f/hall-of-fame/records',
  Reset: 'api/f/hall-of-fame/reset',
} as const

export const FAME_CATEGORIES = [
  'score',
  'streak',
  'perfect',
  'games',
  'fastest',
] as const
export type FameCategory = (typeof FAME_CATEGORIES)[number]

export function isFameCategory(v: unknown): v is FameCategory {
  return (
    typeof v === 'string' && (FAME_CATEGORIES as readonly string[]).includes(v)
  )
}

/** Display metadata per category (shared so toasts and cards say the same thing). */
export const FAME_META: Readonly<
  Record<FameCategory, {label: string; unit: string; lowerIsBetter: boolean}>
> = {
  score: {
    label: 'Highest score',
    unit: 'points',
    lowerIsBetter: false,
  },
  streak: {
    label: 'Longest streak',
    unit: 'days',
    lowerIsBetter: false,
  },
  perfect: {
    label: 'Most perfect boards',
    unit: 'perfect boards',
    lowerIsBetter: false,
  },
  games: {
    label: 'Most games played',
    unit: 'games',
    lowerIsBetter: false,
  },
  fastest: {
    label: 'Fastest perfect board',
    unit: '',
    lowerIsBetter: true,
  },
}

/** One record card. `holder` is null while nobody holds the record yet. */
export type FameRecordView = {
  category: FameCategory
  /** Raw value: points, days, count, or milliseconds for 'fastest'. Null when vacant. */
  value: number | null
  /** Human text for the value ("87", "1:05.2"). 'None' when vacant. */
  display: string
  /** Reddit username of the holder (without u/); null when vacant or unknown. */
  holder: string | null
  /** Post day the record was set on. */
  day: number | null
  /** Epoch ms the record was set. */
  at: number | null
  /** True when the requesting player holds it. */
  mine: boolean
}

export type FameMeView = {
  games: number
  perfect: number
  /** Categories the player currently holds. */
  held: FameCategory[]
}

export type FameRecordsRsp = {
  records: FameRecordView[]
  /** Null when logged out. */
  me: FameMeView | null
  /** True for subreddit moderators (may reset a record). */
  canModerate: boolean
}

export type FameResetReq = {category: FameCategory; confirm: true}

/** A record the player just set (announced with a "New record!" toast). */
export type FameNewRecord = {
  category: FameCategory
  value: number
  display: string
  /** Previous value and holder, or null when the record was vacant. */
  previous: {value: number; display: string; holder: string | null} | null
}

/** GuessRsp.extras['hall-of-fame'] when the finished game set at least one record. */
export type HallOfFameFinishExtras = {newRecords: FameNewRecord[]}

/** "8.4s", "1:05.2", "1:02:03" (tenths truncated). 'No time' for invalid input. */
export function formatFameDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'No time'
  const tenths = Math.floor(ms / 100)
  const totalSec = Math.floor(tenths / 10)
  const t = tenths % 10
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  if (mins > 0) return `${mins}:${String(secs).padStart(2, '0')}.${t}`
  return `${secs}.${t}s`
}

/** Display text for a category value. */
export function formatFameValue(category: FameCategory, value: number): string {
  if (category === 'fastest') return formatFameDuration(value)
  if (!Number.isFinite(value)) return 'None'
  return Math.round(value).toLocaleString('en-US')
}

/** Screen-reader text for a value ("87 points", "1 minute 5.2 seconds"). */
export function speakFameValue(category: FameCategory, value: number): string {
  if (category === 'fastest') {
    if (!Number.isFinite(value) || value < 0) return 'no time'
    const tenths = Math.floor(value / 100)
    const totalSec = Math.floor(tenths / 10)
    const hours = Math.floor(totalSec / 3600)
    const mins = Math.floor((totalSec % 3600) / 60)
    // Tenths only matter under an hour (mirrors formatFameDuration).
    const secs = (totalSec % 60) + (hours > 0 ? 0 : (tenths % 10) / 10)
    const parts: string[] = []
    if (hours > 0) parts.push(`${hours} ${hours === 1 ? 'hour' : 'hours'}`)
    if (mins > 0) parts.push(`${mins} ${mins === 1 ? 'minute' : 'minutes'}`)
    if (secs > 0 || parts.length === 0) {
      parts.push(`${secs} ${secs === 1 ? 'second' : 'seconds'}`)
    }
    return parts.join(' ')
  }
  if (!Number.isFinite(value)) return 'none'
  const n = Math.round(value)
  const unit = FAME_META[category].unit
  return `${n.toLocaleString('en-US')} ${n === 1 ? unit.replace(/s$/, '') : unit}`
}

export function isFameFinishExtras(v: unknown): v is HallOfFameFinishExtras {
  if (!v || typeof v !== 'object') return false
  const list = (v as {newRecords?: unknown}).newRecords
  return (
    Array.isArray(list) &&
    list.every(
      r =>
        !!r &&
        typeof r === 'object' &&
        isFameCategory((r as FameNewRecord).category) &&
        typeof (r as FameNewRecord).value === 'number' &&
        typeof (r as FameNewRecord).display === 'string',
    )
  )
}

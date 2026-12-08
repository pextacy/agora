// Answer timeline (feature "answer-timeline"): hourly answer-submission counts per ask day.
// Contract for GET api/f/answer-timeline/today, GET api/f/answer-timeline/history and the
// extras payload in StateRsp.extras['answer-timeline'] (present once the player has answered).

export const AnswerTimelineEndpoint = {
  /** Timeline of the viewed post's ask day; only for players who answered it. */
  Today: 'api/f/answer-timeline/today',
  /** Timelines of earlier (closed) ask days, newest first. */
  History: 'api/f/answer-timeline/history',
} as const

export const HOUR_MS = 60 * 60 * 1000
/** Most hourly buckets a day may have (a day runs at most ~30 h; extra hours fold into the last). */
export const TIMELINE_MAX_HOURS = 48
/** Default hours shown when a day's close time is unknown. */
export const TIMELINE_DEFAULT_HOURS = 24
/** Earlier days the history route returns at most. */
export const TIMELINE_HISTORY_DAYS = 14

/** One ask day's submissions bucketed by hour since the day started. */
export type TimelineView = {
  /** Ask day the answers belong to. */
  day: number
  /** Epoch ms of bucket 0 (the day's start); bucket i covers [start + i h, start + (i+1) h). */
  start: number
  /** Submissions per hour since `start` (length 1..TIMELINE_MAX_HOURS). */
  hours: number[]
  total: number
  /** Index of the busiest hour (earliest on ties); null when there are no answers. */
  peak: number | null
  /** True while the day still collects answers. */
  open: boolean
}

/** StateRsp.extras['answer-timeline'] and the Today route body. */
export type AnswerTimelineExtras = TimelineView

export type TimelineHistoryItem = TimelineView & {prompt: string}
export type AnswerTimelineHistoryRsp = {days: TimelineHistoryItem[]}

/** Index of the largest count, earliest on ties; null if all are zero. */
export function peakIndex(hours: readonly number[]): number | null {
  let best: number | null = null
  let max = 0
  hours.forEach((n, i) => {
    if (n > max) {
      max = n
      best = i
    }
  })
  return best
}

/** "1 answer" / "12 answers". */
export function answersText(n: number): string {
  return `${n} ${n === 1 ? 'answer' : 'answers'}`
}

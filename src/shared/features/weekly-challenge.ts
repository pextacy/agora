// Weekly challenge (feature "weekly-challenge"): one personal goal per ISO week (UTC), picked
// deterministically from a small pool, progressed by finished games and answers on the server.
// Contract for GET api/f/weekly-challenge/me, StateRsp.extras['weekly-challenge'] and
// GuessRsp.extras['weekly-challenge'] (finish). The ISO week helpers are shared with tile-bingo.

import type {GuessView} from '../api.ts'
import {fnv1aMixed, isoWeekStart} from '../util.ts'

export const WeeklyChallengeEndpoint = {
  Me: 'api/f/weekly-challenge/me',
} as const

/** Drachmas paid once when the week's challenge is completed. */
export const WEEKLY_REWARD_DRACHMAS = 30
/** Completed weeks listed in the panel. */
export const WEEKLY_HISTORY_MAX = 8
/** Score credited per game is capped so a boosted mode cannot finish a score goal in one go. */
export const WEEKLY_SCORE_CAP_PER_GAME = 150

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

// ------------------------------------------------------------------ ISO weeks (UTC)

/** ISO year and week number of `ms` (UTC). */
export function isoWeekOf(ms: number): {year: number; week: number} {
  const d = new Date(ms)
  const day = d.getUTCDay() || 7
  // Thursday of this week decides the ISO year.
  const thu = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() + 4 - day,
  )
  const year = new Date(thu).getUTCFullYear()
  const week = Math.floor((thu - Date.UTC(year, 0, 1)) / WEEK_MS) + 1
  return {year, week}
}

/** "2026-W50". */
export function isoWeekKey(ms: number): string {
  const {year, week} = isoWeekOf(ms)
  return `${year}-W${String(week).padStart(2, '0')}`
}

export function isWeekKey(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(v)
}

/** Next Monday 00:00 UTC (when the week's goal resets). */
export function isoWeekEnd(ms: number): number {
  return isoWeekStart(ms) + WEEK_MS
}

/** "3 days left", "1 day left", "Ends today". */
export function weekLeftText(now: number): string {
  const days = Math.floor((isoWeekEnd(now) - now) / DAY_MS)
  if (days <= 0) return 'Ends today'
  return `${days} ${days === 1 ? 'day' : 'days'} left`
}

/** 32-bit FNV-1a with a murmur finaliser: stable across runtimes. */
export {fnv1aMixed as hash32}

// ------------------------------------------------------------------ the pool

export type ChallengeMetric =
  | 'tiles'
  | 'clean'
  | 'top1'
  | 'games'
  | 'score'
  | 'clear'
  | 'last'
  | 'answers'

export type ChallengeDef = {
  id: string
  icon: string
  metric: ChallengeMetric
  target: number
}

export const CHALLENGE_POOL: readonly ChallengeDef[] = [
  {id: 'tiles-30', icon: '🔎', metric: 'tiles', target: 30},
  {id: 'clean-5', icon: '🛡️', metric: 'clean', target: 5},
  {id: 'top1-3', icon: '🥇', metric: 'top1', target: 3},
  {id: 'games-6', icon: '🏁', metric: 'games', target: 6},
  {id: 'score-400', icon: '📈', metric: 'score', target: 400},
  {id: 'clear-3', icon: '🏛️', metric: 'clear', target: 3},
  {id: 'last-3', icon: '🧭', metric: 'last', target: 3},
  {id: 'answers-5', icon: '✍️', metric: 'answers', target: 5},
]

export function challengeById(id: unknown): ChallengeDef | null {
  return CHALLENGE_POOL.find(c => c.id === id) ?? null
}

/** Monday 2024-01-01 00:00 UTC: week 0 of the rotation. */
const ROTATION_EPOCH = Date.UTC(2024, 0, 1)

/** Seeded shuffle of the pool indices for one rotation cycle. */
function cycleOrder(cycle: number): number[] {
  const order = CHALLENGE_POOL.map((_, i) => i)
  let seed = fnv1aMixed(`agora:weekly-challenge:${cycle}`)
  for (let i = order.length - 1; i > 0; i--) {
    seed = fnv1aMixed(`${seed}:${i}`)
    const j = seed % (i + 1)
    ;[order[i], order[j]] = [order[j] as number, order[i] as number]
  }
  return order
}

/** Pool index for rotation week `w`: each challenge once per cycle, never twice in a row. */
function pickIndex(w: number): number {
  const len = CHALLENGE_POOL.length
  const cycle = Math.floor(w / len)
  const pos = w - cycle * len
  const order = cycleOrder(cycle)
  const prevLast = cycleOrder(cycle - 1)[len - 1]
  if (order[0] === prevLast) {
    ;[order[0], order[1]] = [order[1] as number, order[0] as number]
  }
  return order[pos] as number
}

/** The challenge of the week containing `ms`. */
export function challengeFor(ms: number): ChallengeDef {
  const w = Math.floor((isoWeekStart(ms) - ROTATION_EPOCH) / WEEK_MS)
  return CHALLENGE_POOL[pickIndex(w)] as ChallengeDef
}

export function challengeLabel(def: ChallengeDef): string {
  const n = def.target
  switch (def.metric) {
    case 'tiles':
      return `Find ${n} answers this week`
    case 'clean':
      return `Clear ${n} boards with at most 1 strike`
    case 'top1':
      return `Find the #1 answer on ${n} boards`
    case 'games':
      return `Finish ${n} games this week`
    case 'score':
      return `Score ${n} points this week`
    case 'clear':
      return `Clear ${n} whole boards`
    case 'last':
      return `Find the last answer on ${n} boards`
    case 'answers':
      return `Answer ${n} daily prompts`
  }
}

/** Progress one finished game adds to `metric` (answers count through the answer hook). */
export function gameContribution(
  metric: ChallengeMetric,
  view: Pick<GuessView, 'status' | 'strikes' | 'tiles'>,
  score: number,
): number {
  const found = view.tiles.filter(t => t.found)
  const n = view.tiles.length
  const won = view.status === 'won'
  switch (metric) {
    case 'tiles':
      return found.length
    case 'clean':
      return won && view.strikes <= 1 ? 1 : 0
    case 'top1':
      return found.some(t => t.rank === 1) ? 1 : 0
    case 'games':
      return view.status === 'playing' ? 0 : 1
    case 'score':
      return Number.isFinite(score)
        ? Math.max(0, Math.min(WEEKLY_SCORE_CAP_PER_GAME, Math.round(score)))
        : 0
    case 'clear':
      return won ? 1 : 0
    case 'last':
      return n > 0 && found.some(t => t.rank === n) ? 1 : 0
    case 'answers':
      return 0
  }
}

// ------------------------------------------------------------------ contract

export type WeeklyChallengeView = {
  week: string
  id: string
  icon: string
  label: string
  target: number
  /** Clamped to target. */
  progress: number
  done: boolean
  completedAt: number | null
  reward: number
  rewardPaid: boolean
  /** Epoch ms of the next Monday 00:00 UTC. */
  endsAt: number
}

export type WeeklyChallengeHistoryEntry = {
  week: string
  icon: string
  label: string
  completedAt: number
}

export type WeeklyChallengeRsp = {
  current: WeeklyChallengeView
  history: WeeklyChallengeHistoryEntry[]
}

/** StateRsp extras (current only) and finish extras (with completedNow / gained). */
export type WeeklyChallengeExtras = {
  current: WeeklyChallengeView
  completedNow: boolean
  /** Drachmas credited by this request (0 when none). */
  gained: number
}

export function isWeeklyChallengeExtras(
  v: unknown,
): v is WeeklyChallengeExtras {
  if (!v || typeof v !== 'object') return false
  const c = (v as WeeklyChallengeExtras).current
  return (
    !!c &&
    typeof c === 'object' &&
    typeof c.label === 'string' &&
    typeof c.progress === 'number' &&
    typeof c.target === 'number'
  )
}

export {isoWeekStart}

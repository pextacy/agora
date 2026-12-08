// Game pause (feature "game-pause"): moderators pause the daily game for N days (holidays). The
// open day stays open (answers and its guess board still work) and its close time moves N days
// later; scheduled rollovers are held until then. A day held open by a pause never breaks a
// streak. Contract for the pause/resume routes and StateRsp.extras['game-pause'].

export const GAME_PAUSE_ID = 'game-pause'

export const GamePauseEndpoint = {
  /** POST {days} -> GamePauseRsp (moderators only). */
  Pause: 'api/f/game-pause/pause',
  /** POST {} -> GamePauseRsp (moderators only). */
  Resume: 'api/f/game-pause/resume',
} as const

export const PAUSE_DAYS_MIN = 1
export const PAUSE_DAYS_MAX = 14
export const PAUSE_DAY_CHOICES = [1, 2, 3, 7, 14] as const

/** StateRsp.extras['game-pause'], sent to everyone. */
export type GamePauseExtras = {
  paused: boolean
  /** Epoch ms the pause ends and the held day closes; null when not paused. */
  until: number | null
  /** The day being held open; null when not paused. */
  day: number | null
  isMod: boolean
}

export type GamePauseRsp = {
  paused: boolean
  until: number | null
  day: number
  /** The open day's close time after the change. */
  closesAt: number
}

export function isGamePauseExtras(v: unknown): v is GamePauseExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<GamePauseExtras>
  return (
    typeof x.paused === 'boolean' &&
    typeof x.isMod === 'boolean' &&
    (x.until === null || typeof x.until === 'number')
  )
}

/** Whole days 1..PAUSE_DAYS_MAX, or null for anything else. */
export function parsePauseDays(raw: unknown): number | null {
  const n = typeof raw === 'string' ? Number(raw) : raw
  if (typeof n !== 'number' || !Number.isInteger(n)) return null
  return n >= PAUSE_DAYS_MIN && n <= PAUSE_DAYS_MAX ? n : null
}

/** Pause end: the day's normal close moved `days` whole days later. */
export function pauseEnd(normalClose: number, days: number): number {
  return normalClose + days * 86_400_000
}

/** "Sat 13 Dec, 12:00" in the viewer's time zone. */
export function formatUntil(ms: number, locale?: string): string {
  const d = new Date(ms)
  const date = d.toLocaleDateString(locale ?? 'en-US', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  })
  const time = d.toLocaleTimeString(locale ?? 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
  })
  return `${date}, ${time}`
}

/** Banner line shown to players while the game is paused. */
export function bannerText(until: number, locale?: string): string {
  return `Agora is on a break until ${formatUntil(until, locale)}. Today’s question and board stay open, and streaks are safe.`
}

// Feature "seasons": monthly seasons (UTC calendar month). Season points = sum of the final
// scores of the games a player finished in that month. Contract for GET api/f/seasons/board, the
// StateRsp.extras.seasons / GuessRsp.extras.seasons payloads and the pure month helpers shared
// by src/server/features/seasons.ts and src/client/features/seasons.ts.

export const SeasonsEndpoint = {
  Board: 'api/f/seasons/board',
} as const

/** Rows on the season leaderboard. */
export const SEASON_TOP = 25
/** Past champions kept in the archive (newest first). */
export const SEASON_ARCHIVE_MAX = 12
/** Runners-up stored with each champion (podium = champion + this many). */
export const SEASON_PODIUM = 3

/** A season, e.g. {id: '2026-12', label: 'December 2026', startsAt, endsAt}. */
export type SeasonInfo = {
  /** 'YYYY-MM' (UTC). */
  id: string
  /** 'December 2026'. */
  label: string
  /** Epoch ms of the 1st 00:00 UTC. */
  startsAt: number
  /** Epoch ms of the next month's 1st 00:00 UTC (exclusive end). */
  endsAt: number
}

export type SeasonEntry = {
  rank: number
  username: string
  points: number
  games: number
}

/** The caller's standing in the current season. */
export type SeasonMe = {rank: number; points: number; games: number}

export type SeasonPodiumEntry = {username: string; points: number}

/** A finished season's champion, as stored in the archive. */
export type SeasonChampion = {
  season: string
  label: string
  username: string
  points: number
  games: number
  /** Players ranked in that season. */
  players: number
  /** Runners-up (2nd, 3rd), may be empty. */
  runnersUp: SeasonPodiumEntry[]
  /** Epoch ms when the season was closed. */
  crownedAt: number
}

/** GET api/f/seasons/board */
export type SeasonBoardRsp = {
  season: SeasonInfo
  /** Players ranked this season. */
  players: number
  /** Top SEASON_TOP players, best first. */
  entries: SeasonEntry[]
  /** Caller's standing; null when logged out or not ranked yet. */
  me: SeasonMe | null
  loggedIn: boolean
  /** Past champions, newest first (up to SEASON_ARCHIVE_MAX). */
  champions: SeasonChampion[]
  /** Server clock, so the client countdown does not depend on a skewed device clock. */
  now: number
}

/** StateRsp.extras.seasons */
export type SeasonStateExtras = {
  season: SeasonInfo
  players: number
  me: SeasonMe | null
  now: number
}

/** GuessRsp.extras.seasons when a game finishes. */
export type SeasonFinishExtras = {
  credited: boolean
  season: string
  /** Points this game added (0 when not credited). */
  gained: number
  me: SeasonMe | null
  players: number
}

// ------------------------------------------------------------------ month helpers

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
] as const

const SEASON_RE = /^(\d{4})-(0[1-9]|1[0-2])$/

export function isSeasonId(v: unknown): v is string {
  return typeof v === 'string' && SEASON_RE.test(v)
}

function parts(id: string): {year: number; month: number} | null {
  const m = SEASON_RE.exec(id)
  if (!m) return null
  return {year: Number(m[1]), month: Number(m[2]) - 1}
}

function idOf(year: number, month: number): string {
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`
}

/** Season id ('YYYY-MM') of the UTC month containing `ms`. */
export function seasonIdOf(ms: number): string {
  const d = new Date(Number.isFinite(ms) ? ms : 0)
  return idOf(d.getUTCFullYear(), d.getUTCMonth())
}

/** Epoch ms of the season's first instant (1st 00:00 UTC); NaN for a bad id. */
export function seasonStart(id: string): number {
  const p = parts(id)
  return p ? Date.UTC(p.year, p.month, 1) : Number.NaN
}

/** Epoch ms of the season's exclusive end (next month's 1st 00:00 UTC); NaN for a bad id. */
export function seasonEnd(id: string): number {
  const p = parts(id)
  return p ? Date.UTC(p.year, p.month + 1, 1) : Number.NaN
}

/** 'December 2026'; the raw id for a bad id. */
export function seasonLabel(id: string): string {
  const p = parts(id)
  return p ? `${MONTHS[p.month]} ${p.year}` : id
}

/** The season before `id` ('2027-01' -> '2026-12'). */
export function prevSeasonId(id: string): string {
  const p = parts(id)
  if (!p) return id
  return p.month === 0 ? idOf(p.year - 1, 11) : idOf(p.year, p.month - 1)
}

export function seasonInfo(ms: number): SeasonInfo {
  const id = seasonIdOf(ms)
  return {
    id,
    label: seasonLabel(id),
    startsAt: seasonStart(id),
    endsAt: seasonEnd(id),
  }
}

/** Countdown to season end: '12d 4h', '5h 20m', '12m', '<1m'. */
export function formatSeasonCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return '<1m'
  const totalMin = Math.floor(ms / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

/** Spoken form of the countdown for screen readers: '12 days 4 hours'. */
export function describeSeasonCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return 'less than a minute'
  const totalMin = Math.floor(ms / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  if (days > 0) return `${unit(days, 'day')} ${unit(hours, 'hour')}`
  if (hours > 0) return `${unit(hours, 'hour')} ${unit(mins, 'minute')}`
  return unit(mins, 'minute')
}

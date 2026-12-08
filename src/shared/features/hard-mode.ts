// Hard mode (#15) + game timer (#16): contract for POST api/f/hard-mode/toggle and the
// extras payload in StateRsp.extras['hard-mode'] / GuessRsp.extras['hard-mode'].

export const HARD_MODE_ID = 'hard-mode'

export const HardModeEndpoint = {
  Toggle: 'api/f/hard-mode/toggle',
} as const

/** Most strikes allowed in hard mode (one fewer than normal when the normal limit is lower). */
export const HARD_MODE_STRIKES = 2
/** Bonus added to the final score of a hard-mode game, in percent of the board score. */
export const HARD_MODE_BONUS_PCT = 25

/** POST api/f/hard-mode/toggle */
export type HardModeToggleReq = {on: boolean}
/** Response to the toggle: the fresh extras. */
export type HardModeToggleRsp = HardModeExtras

/** StateRsp.extras['hard-mode'] and GuessRsp.extras['hard-mode']. */
export type HardModeExtras = {
  signedIn: boolean
  /** Hard mode chosen for this game (locked in once the first guess is made). */
  hard: boolean
  /** True once the first guess fixed the game's rules; the toggle is gone after that. */
  locked: boolean
  /** True while the toggle may be shown: game not started, board exists. */
  canToggle: boolean
  /** Strikes a hard-mode game allows (actual when locked, planned before). */
  strikes: number
  /** Strikes a normal game allows here (for the toggle description). */
  normalStrikes: number
  bonusPct: number
  /** Points the hard-mode bonus added (finished hard games only), else null. */
  bonus: number | null
  /** Epoch ms of the first guess (server clock), null before it. */
  startedAt: number | null
  /** Epoch ms the game finished (server clock), null while playing. */
  endedAt: number | null
  /** endedAt - startedAt when both are known. */
  elapsedMs: number | null
  /** Server clock when this payload was built, so the client can correct clock skew. */
  serverNow: number
}

/** Pure: points a hard-mode game adds to a board score. */
export function hardModeBonus(score: number): number {
  return Math.max(0, Math.round((score * HARD_MODE_BONUS_PCT) / 100))
}

/** Pure: strikes allowed in hard mode given the normal strike limit. */
export function hardModeStrikes(normal: number): number {
  return Math.max(1, Math.min(HARD_MODE_STRIKES, Math.round(normal) - 1))
}

/** "0:07", "1:42", "12:05", "1:02:09". Negative / non-finite input reads as 0:00. */
export function formatElapsed(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const hrs = Math.floor(total / 3600)
  const ss = String(s).padStart(2, '0')
  if (hrs > 0) return `${hrs}:${String(m).padStart(2, '0')}:${ss}`
  return `${m}:${ss}`
}

/** Spoken form for screen readers: "1 minute 42 seconds". */
export function spokenElapsed(ms: number): string {
  const total = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0
  const s = total % 60
  const m = Math.floor(total / 60) % 60
  const hrs = Math.floor(total / 3600)
  const part = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`
  const parts: string[] = []
  if (hrs > 0) parts.push(part(hrs, 'hour'))
  if (m > 0) parts.push(part(m, 'minute'))
  if (s > 0 || parts.length === 0) parts.push(part(s, 'second'))
  return parts.join(' ')
}

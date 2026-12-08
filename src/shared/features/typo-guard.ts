// Typo guard (feature "typo-guard"): contract for POST api/f/typo-guard/report and the extras
// payload in StateRsp.extras['typo-guard']. The guard itself runs in the client (a capture-phase
// submit listener on the guess form); the server only keeps verified per-game and per-player
// tallies of the warnings shown and the ones the player chose to override.

export const TypoGuardEndpoint = {
  Report: 'api/f/typo-guard/report',
} as const

/**
 * Shortest guard key (normalised, spaces removed) that may match a miss with one edit.
 * Shorter words only match exactly: "cat" and "car" are rarely typos of each other.
 */
export const TYPO_GUARD_MIN_FUZZY_LENGTH = 4
/** Most edits between two guard keys that still count as "something like that". */
export const TYPO_GUARD_MAX_EDITS = 1
/** Warnings counted per game (the rest are accepted but not tallied). */
export const TYPO_GUARD_MAX_PER_GAME = 30

export type TypoGuardOutcome = 'warned' | 'overridden'

export function isTypoGuardOutcome(v: unknown): v is TypoGuardOutcome {
  return v === 'warned' || v === 'overridden'
}

/** How a guess relates to the earlier miss it duplicates. */
export type TypoGuardKind = 'same' | 'close'

export type TypoGuardReportReq = {guess: string; outcome: TypoGuardOutcome}

/** Warnings shown, warnings overridden, and duplicates prevented (warned - overridden). */
export type TypoGuardTally = {
  warned: number
  overridden: number
  prevented: number
}

/** StateRsp.extras['typo-guard'] (logged-in players only). */
export type TypoGuardExtras = {
  /** This post's game. */
  game: TypoGuardTally
  /** All games of this player (kept while the player is active). */
  total: TypoGuardTally
}

export type TypoGuardReportRsp = TypoGuardExtras & {
  /** False when the report was valid but not tallied (per-game cap reached). */
  counted: boolean
}

export function emptyTally(): TypoGuardTally {
  return {warned: 0, overridden: 0, prevented: 0}
}

/** Builds a consistent tally from raw counts (negative / non-finite values become 0). */
export function makeTally(
  warned: unknown,
  overridden: unknown,
): TypoGuardTally {
  const w = toCount(warned)
  const o = Math.min(w, toCount(overridden))
  return {warned: w, overridden: o, prevented: w - o}
}

function toCount(v: unknown): number {
  const n = typeof v === 'string' ? Number.parseInt(v, 10) : v
  return typeof n === 'number' && Number.isFinite(n) && n > 0
    ? Math.floor(n)
    : 0
}

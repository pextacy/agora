// First finders (feature "first-finders"): the first player to find each tile of a board is
// recorded (atomic set-if-not-exists on the server). Contract for GET api/f/first-finders/card
// and the extras payload in StateRsp.extras['first-finders'] / GuessRsp.extras['first-finders'].

export const FirstFindersEndpoint = {
  Card: 'api/f/first-finders/card',
} as const

/** A tile the requesting player was the very first to find (sent with the guess that did it). */
export type FirstFindNow = {
  /** 1-based rank of the tile on the board. */
  rank: number
  label: string
}

/** One row of the "First to find" card. */
export type FirstFinderTile = {
  rank: number
  label: string
  /** Reddit username of the first finder; null when nobody found it yet (or the name is unknown). */
  finder: string | null
  /** True when somebody found the tile (finder may still be null for an unknown name). */
  found: boolean
  /** Milliseconds between the board opening and the first find; null if unknown. */
  elapsedMs: number | null
  /** True when the requesting player is the first finder. */
  you: boolean
}

export type FirstFindersCard = {
  /** Epoch ms the board opened (the post day's start); null if unknown. */
  openedAt: number | null
  tiles: FirstFinderTile[]
  /** Tiles the requesting player was first to find. */
  yourFirsts: number
}

/**
 * StateRsp.extras['first-finders'] (only once the viewer's game is over) and
 * GuessRsp.extras['first-finders'] (when the guess was a first find, or finished the game).
 */
export type FirstFindersExtras = {
  firstNow: FirstFindNow | null
  /** Present once the requesting player's game is over (no spoilers while playing). */
  card: FirstFindersCard | null
}

export type FirstFindersCardRsp = {card: FirstFindersCard}

/** Compact elapsed time: "42s", "5m 03s", "2h 14m", "3d 4h". Empty for negative/invalid input. */
export function formatElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return ''
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  const hr = Math.floor(m / 60)
  if (hr < 24) return `${hr}h ${String(m % 60).padStart(2, '0')}m`
  const d = Math.floor(hr / 24)
  return `${d}d ${hr % 24}h`
}

/** Spoken form of formatElapsed for screen readers: "5 minutes 3 seconds". */
export function speakElapsed(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'unknown time'
  const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  const s = Math.floor(ms / 1000)
  if (s < 60) return unit(s, 'second')
  const m = Math.floor(s / 60)
  if (m < 60) {
    return s % 60
      ? `${unit(m, 'minute')} ${unit(s % 60, 'second')}`
      : unit(m, 'minute')
  }
  const hr = Math.floor(m / 60)
  if (hr < 24) {
    return m % 60
      ? `${unit(hr, 'hour')} ${unit(m % 60, 'minute')}`
      : unit(hr, 'hour')
  }
  const d = Math.floor(hr / 24)
  return hr % 24 ? `${unit(d, 'day')} ${unit(hr % 24, 'hour')}` : unit(d, 'day')
}

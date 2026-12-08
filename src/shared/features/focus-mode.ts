// Classic mode (feature "focus-mode"): one per-device switch that hides every secondary card on
// the main screen, leaving the board, the ask box, the results and the leaderboard. Nothing is
// unmounted: cards are hidden with CSS from html[data-classic], so switching back is instant.

export const CLASSIC_PREF = 'classicMode'

/**
 * Slot cards that stay visible in classic mode, by feature id. account-gate explains why a player
 * cannot answer and game-pause explains a paused game, so hiding them would make the core game
 * look broken.
 */
export const CLASSIC_KEEP: readonly string[] = [
  'account-gate',
  'focus-mode',
  'game-pause',
]

/** The main-screen slots whose direct children are treated as secondary cards. */
export const CLASSIC_SLOTS: readonly string[] = [
  'slot-header',
  'slot-guess-extra',
  'slot-results-extra',
  'slot-ask-extra',
  'slot-footer',
]

export function parseClassic(v: unknown): boolean {
  return v === true
}

/** The CSS that hides secondary cards while html[data-classic="on"]. */
export function classicCss(): string {
  const slots = CLASSIC_SLOTS.map(s => `#${s}`).join(', ')
  const keep = CLASSIC_KEEP.map(
    id => `.f-${id}, [class^="f-${id}-"], [class*=" f-${id}-"]`,
  ).join(', ')
  return `html[data-classic='on'] :is(${slots}) > :not(${keep}) { display: none !important; }`
}

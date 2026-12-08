// What's new (feature "whats-new"): a short changelog shown once per app version. The list lives
// here (client only, no server); newest entry first. Keep items short, factual and player-visible.

export const WHATS_NEW_ID = 'whats-new'

export type WhatsNewEntry = {
  /** Unique, sortable version label, e.g. '2026.12.08'. */
  version: string
  /** Human date shown in the panel. */
  date: string
  items: string[]
}

/** Newest first. The integrator finalises this list before shipping. */
export const WHATS_NEW: readonly WhatsNewEntry[] = [
  {
    version: '2026.12.08',
    date: '8 Dec 2026',
    items: [
      'Five practice games in More: Higher or lower, Reverse Agora, Rank order, Survival and Blitz.',
      'After a game, tap a tile to see every spelling the crowd used for it.',
      'Weekly challenge, tile bingo and a weekly goal you set yourself.',
      'An inbox for shout-outs, gifted streak freezes and duel challenges.',
      'More is grouped by topic, has a search box and lets you pin favourites.',
      'Classic mode hides the extras. Text size is in Settings.',
    ],
  },
]

export const WHATS_NEW_VERSION: string = WHATS_NEW[0]?.version ?? '0'

/** Most entries listed in the auto-shown modal (the hub panel lists them all). */
export const WHATS_NEW_AUTO_MAX = 2

/** The stored "seen" version, or null when missing or malformed. */
export function parseSeen(v: unknown): string | null {
  if (!v || typeof v !== 'object') return null
  const s = (v as {seen?: unknown}).seen
  return typeof s === 'string' && s.length > 0 && s.length <= 32 ? s : null
}

/**
 * Entries newer than `seen`, newest first. Unknown or missing `seen` counts as "saw nothing",
 * capped at `max` so a long list never floods the modal.
 */
export function unseenEntries(
  seen: string | null,
  entries: readonly WhatsNewEntry[] = WHATS_NEW,
  max = WHATS_NEW_AUTO_MAX,
): WhatsNewEntry[] {
  const idx = seen === null ? -1 : entries.findIndex(e => e.version === seen)
  const fresh = idx === -1 ? entries : entries.slice(0, idx)
  return fresh.slice(0, Math.max(0, max))
}

/**
 * Whether to open the modal on its own. First-time players (no onboarding record yet) never see
 * it: everything is new to them and the welcome tour comes first.
 */
export function shouldAutoShow(
  seen: string | null,
  current: string,
  firstVisit: boolean,
): boolean {
  if (firstVisit) return false
  return seen !== current
}

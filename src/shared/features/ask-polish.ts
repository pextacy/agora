// Shared types for the "ask-polish" feature (#45 live grouping preview, #46 answer streak + position).

export const ASK_POLISH_ID = 'ask-polish'

/** `GET api/f/ask-polish/me` — same payload as StateRsp.extras['ask-polish']. */
export const ASK_POLISH_ME_PATH = `api/f/${ASK_POLISH_ID}/me`

/**
 * The player's answer record for the day of the viewed post.
 * Absent (no extras) for logged-out players.
 */
export type AskPolishExtras = {
  /** Day of the post these numbers belong to. */
  day: number
  /** True if the player currently has an answer stored for `day`. */
  answered: boolean
  /** 1-based order in which the player's current answer arrived (withdrawn answers keep their number); null if unknown. */
  position: number | null
  /** Consecutive days answered, ending with `day` (0 when not answered or not tracked). */
  streak: number
  /** Consecutive days answered ending the day before `day` — what answering `day` would extend. */
  base: number
  /** Longest answer streak recorded for the player. */
  best: number
  /** True when `day` is the live day (streak talk only makes sense there). */
  live: boolean
}

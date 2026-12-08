// Anti-cheat review (feature "anti-cheat"). Contract for the mod-only api/f/anti-cheat/* endpoints
// and the StateRsp.extras['anti-cheat'] payload (sent to moderators only). The server watches
// guess timing and flags suspicious games; nothing happens to a flagged player until a moderator
// approves the game or bans the player from the leaderboard.

export const ANTI_CHEAT_ID = 'anti-cheat'

export const AntiCheatEndpoint = {
  /** GET -> AntiCheatPanelRsp (mods only). */
  Panel: 'api/f/anti-cheat/panel',
  /** POST AntiCheatDecideReq -> AntiCheatActionRsp (mods only). */
  Decide: 'api/f/anti-cheat/decide',
  /** POST AntiCheatUnbanReq -> AntiCheatActionRsp (mods only). */
  Unban: 'api/f/anti-cheat/unban',
} as const

/** A won game finished faster than this (first guess to last) is flagged. */
export const FAST_FINISH_MS = 8000
/** More counted guesses than this within one wall-clock second are flagged. */
export const MAX_GUESSES_PER_SECOND = 3
/** Longest moderator note kept with a decision. */
export const ANTI_CHEAT_NOTE_MAX = 120
/** Flags shown per panel list. */
export const ANTI_CHEAT_PAGE = 50

export type AntiCheatReasonCode = 'fast_finish' | 'guess_burst'

export type AntiCheatReason = {
  code: AntiCheatReasonCode
  /** Human-readable explanation, e.g. "Perfect board in 3.2s". */
  detail: string
  /** Epoch ms when the reason was recorded. */
  at: number
}

export type AntiCheatStatus = 'pending' | 'approved' | 'banned'

export type AntiCheatFlagView = {
  postDay: number
  userId: string
  /** Username at flag time ('' if unknown). */
  username: string
  reasons: AntiCheatReason[]
  status: AntiCheatStatus
  /** Final leaderboard score, when the game finished. */
  score: number | null
  /** Milliseconds from first to last guess, when the game finished. */
  elapsedMs: number | null
  /** Counted guesses seen by the timing hook. */
  guesses: number
  flaggedAt: number
  decidedBy: string | null
  decidedAt: number | null
  note: string
  /** True while this user is on the leaderboard ban list. */
  banned: boolean
}

export type AntiCheatBanView = {
  userId: string
  username: string
  by: string
  at: number
  /** Epoch ms when the ban lapses (user data is kept at most 30 days). */
  until: number
  reason: string
  postDay: number | null
}

/** StateRsp.extras['anti-cheat'] — only present for moderators. */
export type AntiCheatExtras = {isMod: true; pending: number}

export type AntiCheatPanelRsp = {
  pending: AntiCheatFlagView[]
  decided: AntiCheatFlagView[]
  bans: AntiCheatBanView[]
  thresholds: {fastFinishMs: number; maxGuessesPerSecond: number}
}

export type AntiCheatDecision = 'approve' | 'ban'
export type AntiCheatDecideReq = {
  postDay: number
  userId: string
  action: AntiCheatDecision
  note?: string
}
export type AntiCheatUnbanReq = {userId: string; note?: string}
export type AntiCheatActionRsp = {ok: true; panel: AntiCheatPanelRsp}

export function isAntiCheatExtras(v: unknown): v is AntiCheatExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    (v as AntiCheatExtras).isMod === true &&
    typeof (v as AntiCheatExtras).pending === 'number'
  )
}

/** "3.2s" / "12s" / "unknown" for a duration in ms. */
export function formatSeconds(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return 'unknown'
  return ms < 10_000
    ? `${(ms / 1000).toFixed(1)}s`
    : `${Math.round(ms / 1000)}s`
}

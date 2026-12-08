// Tile reports + custom blocklist (feature "reports"): contract for the api/f/reports/* endpoints
// and the extras payload in StateRsp.extras.reports.

export const ReportsEndpoint = {
  /** POST ReportReq -> ReportRsp. Logged-in players who finished this post's game. */
  Report: 'api/f/reports/report',
  /** GET -> ReportsListRsp. Moderators only. */
  List: 'api/f/reports/list',
  /** POST ReportActionReq -> ReportActionRsp. Moderators only. */
  Dismiss: 'api/f/reports/dismiss',
  /** POST ReportActionReq -> ReportActionRsp. Moderators only. */
  Remove: 'api/f/reports/remove',
  /** POST BlocklistSaveReq -> BlocklistRsp. Moderators only. */
  Blocklist: 'api/f/reports/blocklist',
} as const

/**
 * Auto-hide rules. A tile is hidden automatically only when ALL hold:
 * - the post has at least AUTO_HIDE_MIN_FINISHERS finishers (smaller games go to mod review only);
 * - at least AUTO_HIDE_MIN_REPORTS qualified reports, and at least AUTO_HIDE_MIN_SHARE of finishers.
 *   A report qualifies when the reporter made at least one real guess (not a give-up-only game)
 *   and their account is at least REPORTER_MIN_ACCOUNT_DAYS old;
 * - the board is not seeded (curated sample tiles are reviewed by mods only).
 * Every report, qualified or not, lands in the moderator list.
 */
export const AUTO_HIDE_MIN_REPORTS = 3
export const AUTO_HIDE_MIN_SHARE = 0.1
export const AUTO_HIDE_MIN_FINISHERS = 30
export const REPORTER_MIN_ACCOUNT_DAYS = 7
/** Tiles one player may report per board. */
export const REPORTS_PER_BOARD = 2

/** Custom blocklist limits. */
export const BLOCKLIST_MAX_ENTRIES = 200
export const BLOCKLIST_ENTRY_MAX = 40

export const REPORT_REASONS = [
  'offensive',
  'hateful',
  'sexual',
  'personal',
  'spam',
  'other',
] as const
export type ReportReason = (typeof REPORT_REASONS)[number]

export const REPORT_REASON_LABEL: Readonly<Record<ReportReason, string>> = {
  offensive: 'Offensive or rude',
  hateful: 'Hateful or harassing',
  sexual: 'Sexual content',
  personal: 'Personal info',
  spam: 'Spam or nonsense',
  other: 'Something else',
}

export function isReportReason(v: unknown): v is ReportReason {
  return (
    typeof v === 'string' && (REPORT_REASONS as readonly string[]).includes(v)
  )
}

/** StateRsp.extras.reports. */
export type ReportsExtras = {
  /** True when the player may report tiles on this post right now (logged in, game over, board live). */
  canReport: boolean
  /** 1-based ranks (current visible order) of tiles this player already reported. */
  reportedRanks: number[]
  /** Tiles hidden from this board after player reports (count only; labels are never re-shown). */
  hiddenByReports: number
  /** Present for moderators only. */
  mod: {openReports: number; blocklistSize: number} | null
}

export type ReportReq = {rank: number; label: string; reason: ReportReason}
export type ReportRsp = {
  /** Rank and label of the tile that was reported. */
  rank: number
  label: string
  /** True if this report pushed the tile over the threshold and it is now hidden. */
  hidden: boolean
  /** False if this player had already reported this tile (nothing changed). */
  counted: boolean
}

export type ReportStatus = 'open' | 'dismissed' | 'auto_hidden' | 'removed'

/** One reported tile in the moderator list. */
export type ReportItem = {
  /** Day whose answers built the board (the post is day + 1). */
  boardDay: number
  postDay: number
  key: string
  label: string
  share: number
  seeded: boolean
  /** Total reports and per-reason breakdown. */
  count: number
  /** Reports that count toward auto-hide (real game played, account old enough). */
  qualified: number
  reasons: Partial<Record<ReportReason, number>>
  /** Players who finished this post's game (leaderboard size). */
  finishers: number
  status: ReportStatus
  /** Epoch ms of the latest report. */
  lastAt: number
  /** False if the tile is no longer on the board (removed elsewhere). */
  onBoard: boolean
}

export type ReportLogEntry = {
  at: number
  action:
    | 'auto_hidden'
    | 'dismissed'
    | 'removed'
    | 'blocklist_hidden'
    | 'blocklist_saved'
  boardDay: number | null
  label: string | null
  /** Moderator username for manual actions; null for automatic ones. */
  by: string | null
  detail: string | null
}

export type ReportsListRsp = {
  open: ReportItem[]
  log: ReportLogEntry[]
  blocklist: string[]
  thresholds: {minReports: number; minShare: number; minFinishers: number}
}

export type ReportActionReq = {boardDay: number; key: string}
/** `outcome`, not `status`: the core router treats a top-level `status` as the HTTP status. */
export type ReportActionRsp = {ok: true; outcome: ReportStatus; label: string}

export type BlocklistSaveReq = {entries: string}
export type BlocklistRsp = {
  entries: string[]
  added: number
  removed: number
  /** Lines that were dropped (too long, empty after cleaning, duplicates, over the cap). */
  skipped: string[]
}

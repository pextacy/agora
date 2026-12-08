// Mod audit log (feature "mod-audit-log"): one append-only, capped timeline of moderator actions
// from every mod surface (core menus and forms, mod panel, reports, settings, pause, export).
// Contract for GET api/f/mod-audit-log/list and StateRsp.extras['mod-audit-log'].

export const MOD_AUDIT_LOG_ID = 'mod-audit-log'

export const ModAuditLogEndpoint = {
  /** GET ?offset=N -> ModLogRsp (moderators only). */
  List: 'api/f/mod-audit-log/list',
} as const

/** Entries kept (oldest dropped first). */
export const MOD_LOG_MAX = 300
/** Entries per page. */
export const MOD_LOG_PAGE = 30
export const MOD_LOG_TARGET_MAX = 80
export const MOD_LOG_DETAIL_MAX = 200

/** Actions the app logs today. Other features may log their own snake_case action names. */
export type KnownModAction =
  | 'post_created'
  | 'review_saved'
  | 'prompt_queued'
  | 'rollover_now'
  | 'tile_removed'
  | 'reject'
  | 'unreject'
  | 'ban'
  | 'unban'
  | 'dismissed'
  | 'removed'
  | 'blocklist_saved'
  | 'queue_edited'
  | 'game_paused'
  | 'game_resumed'
  | 'board_exported'

export type ModLogEntry = {
  id: string
  at: number
  /** Moderator username, or '' when unknown. */
  mod: string
  action: string
  /** Feature or surface the action came from ('core' for the subreddit menu). */
  source: string
  target: string
  detail: string
}

export type ModLogRsp = {
  entries: ModLogEntry[]
  total: number
  offset: number
  now: number
}

/** StateRsp.extras['mod-audit-log'] (logged-in users only; a UI hint, routes re-check). */
export type ModAuditLogExtras = {isMod: boolean}

export function isModAuditLogExtras(v: unknown): v is ModAuditLogExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as {isMod?: unknown}).isMod === 'boolean'
  )
}

const LABELS: Record<KnownModAction, string> = {
  post_created: 'Created the daily post',
  review_saved: 'Saved answer review',
  prompt_queued: 'Queued a prompt',
  rollover_now: 'Ended the day early',
  tile_removed: 'Removed a tile',
  reject: 'Rejected a group',
  unreject: 'Restored a group',
  ban: 'Banned a player',
  unban: 'Lifted a ban',
  dismissed: 'Dismissed a report',
  removed: 'Removed a reported tile',
  blocklist_saved: 'Edited the blocklist',
  queue_edited: 'Edited the prompt queue',
  game_paused: 'Paused the game',
  game_resumed: 'Resumed the game',
  board_exported: 'Exported a board',
}

/** Human label for an action; unknown snake_case names read as plain words. */
export function actionLabel(action: string): string {
  if (Object.hasOwn(LABELS, action)) return LABELS[action as KnownModAction]
  const words = action.replace(/_/g, ' ').trim()
  return words ? words[0]?.toUpperCase() + words.slice(1) : 'Action'
}

/** "just now", "5m ago", "3h ago", "2d ago". */
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

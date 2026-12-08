// In-app moderator panel (feature "mod-dashboard"). Contract for the api/f/mod-dashboard/*
// endpoints and the StateRsp.extras['mod-dashboard'] payload. Every endpoint re-checks
// moderator rights on the server; the isMod flag only decides whether the client shows the button.

export const MOD_DASHBOARD_ID = 'mod-dashboard'

export const ModDashboardEndpoint = {
  /** GET (?fresh=1 bypasses the short preview cache) -> ModPanelRsp */
  Panel: 'api/f/mod-dashboard/panel',
  /** POST ModRejectReq -> ModActionRsp */
  Reject: 'api/f/mod-dashboard/reject',
  /** POST ModBanReq -> ModActionRsp */
  Ban: 'api/f/mod-dashboard/ban',
  /** POST ModUnbanReq -> ModActionRsp */
  Unban: 'api/f/mod-dashboard/unban',
  /** GET ?offset=N -> ModAuditRsp */
  Audit: 'api/f/mod-dashboard/audit',
} as const

/** StateRsp.extras['mod-dashboard']. */
export type ModDashboardExtras = {isMod: boolean}

/** Groups shown in the live preview. */
export const MOD_PREVIEW_SIZE = 12
/** Audit log entries kept (oldest dropped first). */
export const MOD_AUDIT_MAX = 200
/** Audit entries per page. */
export const MOD_AUDIT_PAGE = 25
/** Allowed answer-ban lengths in days (bounded by the 30-day user-data rule). */
export const MOD_BAN_DAYS = [1, 3, 7, 30] as const
export const MOD_BAN_REASON_MAX = 100
/** Reddit usernames: 3-20 of letters, digits, _ and -. */
export const MOD_USERNAME_RE = /^[A-Za-z0-9_-]{3,20}$/

/** Strips "u/" or "/u/" and whitespace from a typed username. */
export function cleanUsername(raw: string): string {
  return raw
    .trim()
    .replace(/^\/?u\//i, '')
    .trim()
}

export type ModClusterView = {
  /** Cluster key (send back in ModRejectReq). */
  key: string
  label: string
  count: number
  /** Whole-number percent of all valid answers. */
  share: number
  /** Rank once rejections are applied; null when rejected. */
  rank: number | null
  rejected: boolean
  /** Would be a tile if the board were built now. */
  onBoard: boolean
  /** Distinct spellings grouped together. */
  variants: number
}

export type ModAuditAction = 'reject' | 'unreject' | 'ban' | 'unban'

export type ModAuditEntry = {
  id: string
  at: number
  /** Moderator username (no u/). */
  mod: string
  action: ModAuditAction
  /** Cluster label or username the action targeted. */
  target: string
  /** Extra info (day, ban length, reason). */
  detail: string
}

export type ModBanView = {
  username: string
  by: string
  at: number
  until: number
  reason: string
}

export type ModPanelRsp = {
  now: number
  subreddit: string
  /** Live day whose question is open. */
  day: number
  prompt: string
  /** 'queue' = mod-queued prompt, 'seed' = built-in rotation. */
  promptSource: 'queue' | 'seed'
  answerCount: number
  rollover: {
    closesAt: number
    /** Answers for the live day are closed (rollover in progress or done). */
    closed: boolean
    /** A rollover holds the lock right now. */
    running: boolean
    /** Day + post of the live day. */
    postUrl: string | null
    last: {
      fromDay: number
      toDay: number
      at: number
      /** Null when recorded before this feature existed. */
      seeded: boolean | null
      tiles: number | null
      answers: number | null
    } | null
  }
  /** The board played on the post the mod is viewing. */
  viewing: {
    postDay: number
    isCurrentDay: boolean
    boardDay: number
    hasBoard: boolean
    seeded: boolean
    tiles: number
    removed: number
    players: number
  }
  preview: {
    /** When the preview was computed (it is cached for a few seconds). */
    at: number
    /** Valid answers the preview was built from. */
    total: number
    /** Distinct groups after merges (rejected included). */
    groups: number
    /** True when only the first answers were read (very busy day). */
    sampled: boolean
    /** Projected board if it were built now: seeded (too few answers/groups) or real. */
    projectedSeeded: boolean
    projectedTiles: number
    boardSize: number
    minAnswers: number
    minCount: number
    clusters: ModClusterView[]
  }
  decisions: {
    /** False once the live day is closed / rolling over. */
    editable: boolean
    rejected: string[]
    merges: {from: string; into: string}[]
  }
  queue: {length: number; next: string | null}
  bans: ModBanView[]
  audit: ModAuditEntry[]
  auditTotal: number
}

export type ModRejectReq = {day: number; key: string; reject: boolean}
export type ModBanReq = {
  username: string
  days: number
  reason?: string
  /** Also delete their answer to the live question (while answers are open). */
  removeAnswer?: boolean
}
export type ModUnbanReq = {username: string}

export type ModActionRsp = {message: string; panel: ModPanelRsp}
export type ModAuditRsp = {
  entries: ModAuditEntry[]
  total: number
  nextOffset: number | null
}

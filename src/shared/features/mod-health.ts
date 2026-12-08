// Mod health (feature "mod-health"): a read-only, mods-only view of rollover health. Shows the
// current day, the last rollover, the per-hook progress the rollover records in
// agora:rollover:<day>:hooks (ok / pending / failed), the next scheduled rollover, the pause
// state and client error counts. Contract for GET api/f/mod-health/status.

import {toInt} from '../util.ts'
import type {ErrorSummary} from './client-errors.ts'

export const MOD_HEALTH_ID = 'mod-health'

export const ModHealthEndpoint = {
  /** GET -> ModHealthRsp (moderators only). */
  Status: 'api/f/mod-health/status',
} as const

/** Mirrors hookMaxTries in src/schedule/rollover.ts: after this many runs a hook is not retried. */
export const HOOK_MAX_TRIES = 3
/** A scheduled rollover this late counts as overdue. */
export const OVERDUE_MS = 30 * 60_000
/** Hooks still pending this long after the rollover started are flagged. */
export const HOOKS_STALE_MS = 15 * 60_000
/** Client errors in a UTC day above this raise a warning. */
export const ERRORS_WARN_PER_DAY = 25

export type HookState = {id: string; tries: number}

export type HookSummary = {
  /** The closed day these hooks ran for. */
  day: number
  startedAt: number | null
  completeAt: number | null
  total: number
  ok: number
  pending: HookState[]
  failed: HookState[]
}

export type HealthLevel = 'ok' | 'warn' | 'error'

export type ModHealthRsp = {
  now: number
  level: HealthLevel
  /** Short plain notes explaining the level, most serious first. */
  notes: string[]
  currentDay: number
  dayStartedAt: number | null
  /** When the open day is scheduled to close (the next rollover). */
  nextRolloverAt: number | null
  hasPost: boolean
  answersClosed: boolean
  rolloverRunning: boolean
  lastRollover: {fromDay: number; at: number | null} | null
  hooks: HookSummary | null
  pause: {until: number; day: number} | null
  errors: {today: number; week: number; top: ErrorSummary[]}
}

export type ModHealthExtras = {isMod: boolean}

export function isModHealthExtras(v: unknown): v is ModHealthExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as {isMod?: unknown}).isMod === 'boolean'
  )
}

/** Pure: per-hook state from a rollover progress hash and the registered hook ids. */
export function summarizeHooks(
  day: number,
  progress: Record<string, string> | null | undefined,
  hookIds: readonly string[],
): HookSummary | null {
  const p = progress ?? {}
  if (p._started === undefined) return null
  const pending: HookState[] = []
  const failed: HookState[] = []
  let ok = 0
  for (const id of hookIds) {
    if (p[`ok:${id}`] !== undefined) {
      ok++
      continue
    }
    const tries = toInt(p[`try:${id}`])
    if (tries >= HOOK_MAX_TRIES) failed.push({id, tries})
    else pending.push({id, tries})
  }
  const started = toInt(p._started)
  const complete = toInt(p._complete)
  return {
    day,
    startedAt: started > 0 ? started : null,
    completeAt: complete > 0 ? complete : null,
    total: hookIds.length,
    ok,
    pending,
    failed,
  }
}

/** Pure: overall level and notes. */
export function assessHealth(r: Omit<ModHealthRsp, 'level' | 'notes'>): {
  level: HealthLevel
  notes: string[]
} {
  const errors: string[] = []
  const warns: string[] = []
  if (r.currentDay < 1) errors.push('Agora is not set up yet.')
  if (
    r.nextRolloverAt !== null &&
    !r.pause &&
    r.now - r.nextRolloverAt > OVERDUE_MS
  ) {
    errors.push('The scheduled rollover is overdue.')
  }
  if (r.hooks && r.hooks.failed.length > 0) {
    errors.push(
      `${r.hooks.failed.length} rollover step(s) failed for Day ${r.hooks.day}.`,
    )
  }
  if (
    r.hooks &&
    r.hooks.pending.length > 0 &&
    r.hooks.completeAt === null &&
    r.hooks.startedAt !== null &&
    r.now - r.hooks.startedAt > HOOKS_STALE_MS
  ) {
    warns.push(
      `${r.hooks.pending.length} rollover step(s) for Day ${r.hooks.day} are still waiting for a retry.`,
    )
  }
  if (r.currentDay >= 1 && !r.hasPost) {
    warns.push('Today’s post is missing.')
  }
  if (r.errors.today > ERRORS_WARN_PER_DAY) {
    warns.push(`${r.errors.today} client errors today.`)
  }
  if (r.pause) warns.push('The game is paused.')
  const level: HealthLevel =
    errors.length > 0 ? 'error' : warns.length > 0 ? 'warn' : 'ok'
  return {level, notes: [...errors, ...warns]}
}

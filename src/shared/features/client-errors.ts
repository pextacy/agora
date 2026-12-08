// Client errors (feature "client-errors"): the web view reports uncaught errors and unhandled
// promise rejections (deduped and capped per session); the server keeps per-day counters keyed by
// an error signature. No user ids or usernames are stored. Pure helpers are shared by both sides.

export const CLIENT_ERRORS_ID = 'client-errors'

export const ClientErrorsEndpoint = {
  /** POST ClientErrorReq -> ClientErrorRsp. Works logged out too. */
  Report: 'api/f/client-errors/report',
} as const

export const ERROR_MSG_MAX = 160
export const ERROR_TOP_MAX = 120
/** Reports one page load may send (distinct errors only). */
export const CLIENT_SEND_MAX = 5
/** Distinct signatures kept per day; the rest are counted as "other". */
export const SIGNATURES_PER_DAY = 100
/** Days of counters kept (and summed for the 7-day total). */
export const ERROR_DAYS_KEPT = 7

export type ClientErrorKind = 'error' | 'rejection'

export type ClientErrorReq = {
  kind: ClientErrorKind
  message: string
  /** Top line of the stack, if any. */
  top?: string
}

/** `counted` is false when the report was dropped (rate limit, noise). */
export type ClientErrorRsp = {ok: true; counted: boolean}

/** One aggregated error, as shown in mod-health. */
export type ErrorSummary = {
  sig: string
  kind: ClientErrorKind
  message: string
  top: string
  count: number
}

export type ErrorTotals = {
  today: number
  week: number
  top: ErrorSummary[]
}

// ------------------------------------------------------------------ pure helpers

/** One line, no control characters, ids and query strings scrubbed, capped. */
export function sanitizeErrorText(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return ''
  return (
    raw
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      // Reddit thing ids and user mentions could identify a player.
      .replace(/\bt[1-6]_[a-z0-9]+\b/gi, 't*_*')
      .replace(/\bu\/[A-Za-z0-9_-]+/g, 'u/*')
      // Long digit runs (phone numbers, ids) say nothing about the bug.
      .replace(/\d[\d\s().-]{6,}\d/g, '#')
      .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b(?![:.\w])/gi, '*@*')
      // Keep file names, drop origins and query strings.
      .replace(
        /(?:https?|blob|webpack):\/\/[^\s)]*\/([^\s/?#)]+)(?:[?#][^\s):]*)?/g,
        '$1',
      )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max)
  )
}

/** The first frame-looking line of a stack ("at fn (file.js:1:2)" or "fn@file.js:1:2"). */
export function stackTopLine(stack: unknown): string {
  if (typeof stack !== 'string') return ''
  const lines = stack
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
  const frame =
    lines.find(l => l.startsWith('at ')) ??
    lines.find(l => /@.+:\d+(:\d+)?$/.test(l)) ??
    ''
  return sanitizeErrorText(frame, ERROR_TOP_MAX)
}

export function isClientErrorKind(v: unknown): v is ClientErrorKind {
  return v === 'error' || v === 'rejection'
}

/** Short stable signature (djb2, base 36) for dedupe and counting. */
export function errorSignature(
  kind: ClientErrorKind,
  message: string,
  top: string,
): string {
  let h = 5381
  const s = `${kind}\n${message}\n${top}`
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) + h + s.charCodeAt(i)) | 0
  }
  return (h >>> 0).toString(36)
}

/** Errors not worth reporting: opaque cross-origin "Script error.", empty, or benign noise. */
export function isNoise(message: string): boolean {
  const m = message.trim()
  if (!m) return true
  if (/^script error\.?$/i.test(m)) return true
  if (/ResizeObserver loop/i.test(m)) return true
  return false
}

/** UTC day stamp YYYYMMDD of an epoch-ms time. */
export function utcStamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, '')
}

/** The report for an error-like value (Error, string, {message}), or null when it is noise. */
export function toReport(
  kind: ClientErrorKind,
  value: unknown,
  fallbackMessage = '',
): ClientErrorReq | null {
  let message = fallbackMessage
  let stack: unknown
  if (value instanceof Error) {
    message = `${value.name}: ${value.message}`
    stack = value.stack
  } else if (typeof value === 'string') {
    message = value
  } else if (value && typeof value === 'object' && 'message' in value) {
    message = String((value as {message: unknown}).message)
  }
  const clean = sanitizeErrorText(message, ERROR_MSG_MAX)
  if (isNoise(clean)) return null
  return {kind, message: clean, top: stackTopLine(stack)}
}

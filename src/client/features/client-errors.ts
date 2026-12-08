// Feature "client-errors": reports uncaught errors and unhandled rejections to the server so mods
// can see them in Game health. Each distinct error is sent once per page load, at most
// CLIENT_SEND_MAX in total, a few seconds apart; reporting never throws and never reports itself.
import {
  CLIENT_ERRORS_ID,
  CLIENT_SEND_MAX,
  type ClientErrorReq,
  ClientErrorsEndpoint,
  errorSignature,
  toReport,
} from '../../shared/features/client-errors.ts'
import {featureApi, registerFeature} from './registry.ts'

const ID = CLIENT_ERRORS_ID
/** Minimum gap between two reports. */
const GAP_MS = 3000

const seen = new Set<string>()
let sent = 0
let lastSentAt = 0
let installed = false
let sending = false

async function send(report: ClientErrorReq): Promise<void> {
  const sig = errorSignature(report.kind, report.message, report.top ?? '')
  if (seen.has(sig) || sent >= CLIENT_SEND_MAX || sending) return
  const now = Date.now()
  if (now - lastSentAt < GAP_MS) return
  seen.add(sig)
  sent++
  lastSentAt = now
  sending = true
  try {
    await featureApi().post(ClientErrorsEndpoint.Report, report)
  } catch {
    // Reporting is best effort.
  } finally {
    sending = false
  }
}

function onError(ev: ErrorEvent): void {
  try {
    const r = toReport('error', ev.error, ev.message)
    if (r) void send(r)
  } catch {
    // Never let the reporter raise its own error.
  }
}

function onRejection(ev: PromiseRejectionEvent): void {
  try {
    const r = toReport('rejection', ev.reason, 'Unhandled rejection')
    if (r) void send(r)
  } catch {
    // Never let the reporter raise its own error.
  }
}

registerFeature({
  id: ID,
  mount() {
    if (installed || typeof window === 'undefined') return
    installed = true
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
  },
})

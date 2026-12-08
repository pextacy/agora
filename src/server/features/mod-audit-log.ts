// Feature "mod-audit-log": a mods-only hub panel listing every logged moderator action, newest
// first. Writers call logModAction() from ./mod-audit-log-store.ts; this module only serves reads.
import {
  MOD_AUDIT_LOG_ID,
  MOD_LOG_MAX,
  MOD_LOG_PAGE,
  ModAuditLogEndpoint,
  type ModAuditLogExtras,
  type ModLogRsp,
} from '../../shared/features/mod-audit-log.ts'
import {onStateExtras, registerRoute} from '../hooks.ts'
import {
  modRateLimit,
  readModLog,
  requireModUser,
} from './mod-audit-log-store.ts'

const ID = MOD_AUDIT_LOG_ID
export const LIST_READS_PER_MINUTE = 30

export function parseOffset(raw: string | null): number {
  const n = Number.parseInt(raw ?? '0', 10)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.min(n, MOD_LOG_MAX)
}

registerRoute(ModAuditLogEndpoint.List, 'GET', async req => {
  await requireModUser(req, 'the mod log')
  await modRateLimit(ID, req.userId ?? '', LIST_READS_PER_MINUTE)
  const offset = parseOffset(req.query.get('offset'))
  const now = Date.now()
  const {entries, total} = await readModLog(offset, MOD_LOG_PAGE, now)
  const out: ModLogRsp = {entries, total, offset, now}
  return out
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const out: ModAuditLogExtras = {isMod: await c.isMod()}
  return out
})

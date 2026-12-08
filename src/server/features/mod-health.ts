// Feature "mod-health": read-only rollover health for moderators (hub panel). Reads only what the
// core and the game-pause / client-errors features already record; writes nothing but a rate-limit
// bucket.
import {redis} from '@devvit/web/server'
import {
  assessHealth,
  MOD_HEALTH_ID,
  ModHealthEndpoint,
  type ModHealthExtras,
  type ModHealthRsp,
  summarizeHooks,
} from '../../shared/features/mod-health.ts'
import {toInt} from '../../shared/util.ts'
import {getDayMeta} from '../days.ts'
import {onStateExtras, registerRoute, rolloverHookIds} from '../hooks.ts'
import {K} from '../keys.ts'
import {readErrorTotals} from './client-errors.ts'
import {activePause} from './game-pause.ts'
import {modRateLimit, requireModUser} from './mod-audit-log-store.ts'

const ID = MOD_HEALTH_ID
export const READS_PER_MINUTE = 20

export async function buildHealth(
  currentDay: number,
  now = Date.now(),
): Promise<ModHealthRsp> {
  const last = currentDay - 1
  const [meta, closed, lock, doneAt, progress, pause, errors] =
    await Promise.all([
      currentDay > 0 ? getDayMeta(currentDay) : Promise.resolve(null),
      currentDay > 0 ? redis.exists(K.dayClosed(currentDay)) : 0,
      redis.get(K.rolloverLock),
      last >= 1 ? redis.get(K.rolloverDone(last)) : Promise.resolve(undefined),
      last >= 1 ? redis.hGetAll(K.rolloverHooks(last)) : Promise.resolve({}),
      activePause(now),
      readErrorTotals(now, 5),
    ])
  const done = toInt(doneAt)
  const base: Omit<ModHealthRsp, 'level' | 'notes'> = {
    now,
    currentDay,
    dayStartedAt: meta?.startedAt || null,
    nextRolloverAt: meta?.closesAt || null,
    hasPost: Boolean(meta?.postId),
    answersClosed: Boolean(closed),
    rolloverRunning: Boolean(lock),
    lastRollover:
      last >= 1 ? {fromDay: last, at: done > 0 ? done : null} : null,
    hooks: last >= 1 ? summarizeHooks(last, progress, rolloverHookIds()) : null,
    pause: pause ? {until: pause.until, day: pause.day} : null,
    errors,
  }
  return {...base, ...assessHealth(base)}
}

registerRoute(ModHealthEndpoint.Status, 'GET', async req => {
  await requireModUser(req, 'the health panel')
  await modRateLimit(ID, req.userId ?? '', READS_PER_MINUTE)
  return buildHealth(req.currentDay)
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const out: ModHealthExtras = {isMod: await c.isMod()}
  return out
})

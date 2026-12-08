// Feature "game-pause": moderators pause the daily game for 1-14 days.
//
// Two layers hold the open day: its meta closesAt moves to the pause end (the scheduler only
// calls rollover once closesAt has passed, and the client countdown shows the real close), and an
// onRolloverGate hook returns 'paused' for any scheduled rollover before the end, healing closesAt
// if something rewrote it. A mod-forced rollover ("End the day now") still goes through; the new
// day then inherits the pause. Days held open are recorded, and a rest-day hook keeps a streak
// alive across any run of them. Resuming restores the normal close time.
import {redis} from '@devvit/web/server'
import {
  GAME_PAUSE_ID,
  GamePauseEndpoint,
  type GamePauseExtras,
  type GamePauseRsp,
  PAUSE_DAYS_MAX,
  parsePauseDays,
  pauseEnd,
} from '../../shared/features/game-pause.ts'
import {toInt} from '../../shared/util.ts'
import {
  closesAtFor,
  type DayMeta,
  getCurrentDay,
  getDayMeta,
  nextRolloverAt,
} from '../days.ts'
import {
  FeatureError,
  onRestDay,
  onRollover,
  onRolloverGate,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {
  logModAction,
  modRateLimit,
  requireModUser,
} from './mod-audit-log-store.ts'

const ID = GAME_PAUSE_ID
export const ACTIONS_PER_MINUTE = 10

export const GPK = {
  /** hash: until, normalClose, day, since, by (moderator username). Expires after the pause. */
  state: `agora:f:${ID}:state`,
  /** hash: day -> '1' for every day held open by a pause (streak bridge). */
  days: `agora:f:${ID}:days`,
} as const

export type PauseState = {
  until: number
  /** When the held day would have closed without the pause. */
  normalClose: number
  day: number
  since: number
  by: string
}

/** Pure: parses the stored state hash; null when missing or malformed. */
export function parsePause(
  h: Record<string, string> | null | undefined,
): PauseState | null {
  if (!h) return null
  const until = toInt(h.until)
  const day = toInt(h.day)
  if (until <= 0 || day <= 0) return null
  return {
    until,
    normalClose: toInt(h.normalClose),
    day,
    since: toInt(h.since),
    by: typeof h.by === 'string' ? h.by : '',
  }
}

/** Pure: when `meta`'s day would close without a pause, as seen at `now`. */
export function normalCloseFor(
  meta: Pick<DayMeta, 'startedAt'>,
  now: number,
): number {
  return Math.max(closesAtFor(meta.startedAt), nextRolloverAt(now))
}

export async function readPause(): Promise<PauseState | null> {
  return parsePause(await redis.hGetAll(GPK.state))
}

/** The pause in force at `now`, or null. */
export async function activePause(
  now = Date.now(),
): Promise<PauseState | null> {
  const p = await readPause()
  return p && p.until > now ? p : null
}

export async function isPausedDay(day: number): Promise<boolean> {
  return (await redis.hGet(GPK.days, String(day))) !== undefined
}

async function writeState(p: PauseState, now: number): Promise<void> {
  await redis.hSet(GPK.state, {
    until: String(p.until),
    normalClose: String(p.normalClose),
    day: String(p.day),
    since: String(p.since),
    by: p.by,
  })
  // Keep the record a little past its end so a late rollover still sees it.
  await redis.expire(GPK.state, Math.ceil((p.until - now) / 1000) + 7 * 86_400)
}

async function setCloses(day: number, at: number): Promise<void> {
  await redis.hSet(K.dayMeta(day), {closesAt: String(at)})
}

async function busy(day: number): Promise<boolean> {
  const [lock, done] = await Promise.all([
    redis.get(K.rolloverLock),
    redis.exists(K.rolloverDone(day)),
  ])
  return Boolean(lock) || done > 0
}

function dateLabel(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
}

// ------------------------------------------------------------------ routes

registerRoute(GamePauseEndpoint.Pause, 'POST', async req => {
  const mod = await requireModUser(req, 'game pause')
  await modRateLimit(ID, req.userId ?? '', ACTIONS_PER_MINUTE)
  const days = parsePauseDays(req.body.days)
  if (days === null) {
    throw new FeatureError(
      400,
      'empty',
      `Pick a pause of 1 to ${PAUSE_DAYS_MAX} days.`,
    )
  }
  const now = Date.now()
  const day = await getCurrentDay()
  const meta = day > 0 ? await getDayMeta(day) : null
  if (!meta) throw new FeatureError(409, 'closed', 'Agora is not set up yet.')
  if (await busy(day)) {
    throw new FeatureError(
      409,
      'closed',
      'The day is rolling over right now. Try again in a minute.',
    )
  }
  const normalClose = normalCloseFor(meta, now)
  const until = pauseEnd(normalClose, days)
  const prev = await activePause(now)
  await writeState(
    {until, normalClose, day, since: prev?.since ?? now, by: mod},
    now,
  )
  await redis.hSet(GPK.days, {[String(day)]: '1'})
  await setCloses(day, until)
  // A rollover that started between the busy check and these writes closed `day` anyway: move
  // the hold onto the day that is open now.
  const after = await getCurrentDay()
  if (after !== day) {
    await writeState(
      {until, normalClose, day: after, since: prev?.since ?? now, by: mod},
      now,
    )
    await redis.hDel(GPK.days, [String(day)])
    await redis.hSet(GPK.days, {[String(after)]: '1'})
    await setCloses(after, until)
  }
  await logModAction({
    action: 'game_paused',
    mod,
    source: ID,
    target: `Day ${day}`,
    detail: `${days} day${days === 1 ? '' : 's'}, until ${dateLabel(until)} UTC`,
    at: now,
  })
  const out: GamePauseRsp = {paused: true, until, day, closesAt: until}
  return out
})

registerRoute(GamePauseEndpoint.Resume, 'POST', async req => {
  const mod = await requireModUser(req, 'game pause')
  await modRateLimit(ID, req.userId ?? '', ACTIONS_PER_MINUTE)
  const now = Date.now()
  const p = await activePause(now)
  if (!p) throw new FeatureError(409, 'closed', 'The game is not paused.')
  const day = await getCurrentDay()
  const meta = await getDayMeta(day)
  await redis.del(GPK.state)
  let closesAt = meta?.closesAt ?? nextRolloverAt(now)
  if (meta) {
    // Restore the current day's close whatever day the pause was recorded on: a rollover that
    // raced the pause may have moved the hold onto this day.
    const normal = normalCloseFor(meta, now)
    if (meta.closesAt > normal) {
      closesAt = normal
      await setCloses(day, closesAt)
    }
    // The pause never held the day past its normal close: it was not a rest day.
    if (p.day === day && now < p.normalClose) {
      await redis.hDel(GPK.days, [String(day)])
    }
  }
  await logModAction({
    action: 'game_resumed',
    mod,
    source: ID,
    target: `Day ${day}`,
    detail: `Day closes ${dateLabel(closesAt)} UTC`,
    at: now,
  })
  const out: GamePauseRsp = {paused: false, until: null, day, closesAt}
  return out
})

// ------------------------------------------------------------------ hooks

onRolloverGate(ID, async ({day, now}) => {
  const p = await activePause(now)
  if (!p) return null
  const meta = await getDayMeta(day)
  if (meta && meta.closesAt < p.until) await setCloses(day, p.until)
  return 'paused'
})

onRollover(ID, async c => {
  const p = await readPause()
  if (!p) return
  const now = Date.now()
  if (p.until <= now) {
    await redis.del(GPK.state)
    return
  }
  // A mod forced a rollover during the pause: the new day is held instead.
  await writeState({...p, day: c.toDay}, now)
  await redis.hSet(GPK.days, {[String(c.toDay)]: '1'})
  const meta = await getDayMeta(c.toDay)
  if (meta && meta.closesAt < p.until) await setCloses(c.toDay, p.until)
})

// Paused days are rest days: streak logic walks over any run of them (core scores.ts).
onRestDay(ID, day => isPausedDay(day))

onStateExtras(ID, async c => {
  const p = await activePause()
  const out: GamePauseExtras = {
    paused: p !== null,
    until: p?.until ?? null,
    day: p?.day ?? null,
    isMod: c.userId ? await c.isMod() : false,
  }
  return out
})

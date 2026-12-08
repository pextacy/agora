// Feature "holiday-prompts": dated special questions (config/holiday-prompts.json). Registers a
// special-prompt provider (hooks.ts onSpecialPrompt): when a day opens and no question is queued,
// the core asks the special question whose date matches the UTC date the new day mostly runs on
// (the date just before it closes). Each special question carries its own seed answers, so a
// quiet day still gets a board for the right question. Subreddit setting agoraHolidayPrompts
// (default on) turns it off. GET calendar lists the next date of each special day, never the
// question text (it stays a surprise).
import {redis, settings} from '@devvit/web/server'
import holidayJson from '../../../config/holiday-prompts.json' with {
  type: 'json',
}
import {
  daysUntil,
  HOLIDAY_PROMPTS_ID,
  type HolidayCalendarRsp,
  type HolidayDay,
  type HolidayExtras,
  HolidayPromptsEndpoint,
  type HolidayWhen,
  isHolidayWhen,
  isoDate,
  matchesDate,
  nextOccurrence,
} from '../../shared/features/holiday-prompts.ts'
import {closesAtFor, getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onSpecialPrompt,
  onStateExtras,
  registerRoute,
  type SpecialPrompt,
} from '../hooks.ts'

const ID = HOLIDAY_PROMPTS_ID
export const HOLIDAY_SETTING = 'agoraHolidayPrompts'
export const READS_PER_MINUTE = 30
const ANON_READS_PER_MINUTE = 240

export type Holiday = {
  id: string
  name: string
  emoji: string
  when: HolidayWhen
  category: string
  prompt: string
  seed: [string, number][]
}

/** Drops malformed entries so a bad edit to the JSON can never break a rollover. */
export function parseHolidays(raw: unknown): Holiday[] {
  const list = (raw as {holidays?: unknown})?.holidays
  if (!Array.isArray(list)) return []
  const out: Holiday[] = []
  const ids = new Set<string>()
  for (const x of list) {
    if (!x || typeof x !== 'object') continue
    const h = x as Record<string, unknown>
    if (
      typeof h.id !== 'string' ||
      !/^h-[a-z0-9-]{1,40}$/.test(h.id) ||
      ids.has(h.id) ||
      typeof h.name !== 'string' ||
      typeof h.emoji !== 'string' ||
      typeof h.prompt !== 'string' ||
      h.prompt.trim() === '' ||
      !isHolidayWhen(h.when) ||
      !Array.isArray(h.seed)
    ) {
      continue
    }
    const seed = h.seed.filter(
      (p): p is [string, number] =>
        Array.isArray(p) &&
        typeof p[0] === 'string' &&
        typeof p[1] === 'number' &&
        Number.isInteger(p[1]) &&
        p[1] > 0,
    )
    if (seed.length === 0) continue
    ids.add(h.id)
    out.push({
      id: h.id,
      name: h.name,
      emoji: h.emoji,
      when: h.when,
      category: typeof h.category === 'string' ? h.category : '',
      prompt: h.prompt.trim(),
      seed,
    })
  }
  return out
}

export const HOLIDAYS: readonly Holiday[] = parseHolidays(holidayJson)
const byId = new Map(HOLIDAYS.map(h => [h.id, h]))

export function holidayById(id: string): Holiday | null {
  return byId.get(id) ?? null
}

/**
 * UTC date a day opening at `now` belongs to: the date just before it closes. With the default
 * 00:00 UTC rollover that is the opening date; a day forced open in the evening counts for the
 * next date, which is the one it mostly runs on.
 */
export function dateOfDayOpening(now: number): number {
  return closesAtFor(now) - 1
}

/** The special question for a day opening at `now`, or null. Pure. */
export function holidayFor(
  now: number,
  list: readonly Holiday[] = HOLIDAYS,
): Holiday | null {
  const at = dateOfDayOpening(now)
  return list.find(h => matchesDate(h.when, at)) ?? null
}

function toSpecial(h: Holiday): SpecialPrompt {
  return {prompt: h.prompt, promptId: h.id, seed: h.seed}
}

export async function holidaysEnabled(): Promise<boolean> {
  try {
    return (await settings.get<boolean>(HOLIDAY_SETTING)) !== false
  } catch (err) {
    console.error(`${ID}: settings.get failed`, err)
    return true
  }
}

/** Calendar of special days, soonest first. */
export function calendar(now: number): HolidayDay[] {
  return HOLIDAYS.map(h => {
    const at = nextOccurrence(h.when, now)
    return {h, at}
  })
    .filter(x => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at || a.h.id.localeCompare(b.h.id))
    .map(({h, at}) => ({
      id: h.id,
      name: h.name,
      emoji: h.emoji,
      next: isoDate(at),
      inDays: daysUntil(at, now),
    }))
}

// ------------------------------------------------------------------ provider

onSpecialPrompt(ID, {
  async pick({day, now}) {
    const h = holidayFor(now)
    if (!h || !(await holidaysEnabled())) return null
    // A second rollover on the same date (mod-forced) must not ask the same question twice.
    const prev = await getDayMeta(day - 1)
    if (prev?.promptId === h.id) return null
    console.log(`${ID}: day ${day} gets the ${h.name} question`)
    return toSpecial(h)
  },
  find(promptId) {
    const h = byId.get(promptId)
    return h ? toSpecial(h) : null
  },
})

// ------------------------------------------------------------------ routes

async function rateLimit(req: FeatureReq): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const key = req.userId
    ? `agora:f:${ID}:rl:${req.userId}:${minute}`
    : `agora:f:${ID}:rl:anon:${req.postId ?? 'none'}:${minute}`
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > (req.userId ? READS_PER_MINUTE : ANON_READS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

registerRoute(HolidayPromptsEndpoint.Calendar, 'GET', async req => {
  await rateLimit(req)
  const rsp: HolidayCalendarRsp = {
    enabled: await holidaysEnabled(),
    days: calendar(Date.now()),
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  const meta = c.meta?.day === c.postDay ? c.meta : null
  const h = meta ? byId.get(meta.promptId) : undefined
  if (!h) return undefined
  const out: HolidayExtras = {ask: {id: h.id, name: h.name, emoji: h.emoji}}
  return out
})

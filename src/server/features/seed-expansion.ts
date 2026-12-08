// Feature "seed-expansion": the seed rotation (config/prompts.json) now holds 90 questions.
// GET runway (moderators only) reports how many days of never-asked seed questions remain, the
// theme mix and the next few days' questions (queued ones first, as the rollover pops them).
// Reads: the queue head and current day. No writes beyond the rate-limit counter.
import {redis} from '@devvit/web/server'
import {
  RUNWAY_PREVIEW_DAYS,
  type RunwayNext,
  type RunwayRsp,
  SEED_EXPANSION_ID,
  SeedExpansionEndpoint,
  type SeedExpansionExtras,
  seedRunway,
} from '../../shared/features/seed-expansion.ts'
import {prompts, type SeedPrompt} from '../config.ts'
import {
  FeatureError,
  type FeatureReq,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {isModerator} from '../perm.ts'

const ID = SEED_EXPANSION_ID
export const READS_PER_MINUTE = 20

function themeOf(p: SeedPrompt): string | null {
  return typeof p.category === 'string' && p.category ? p.category : null
}

/** Seed question asked on `day` when nothing is queued (same rule as days.ts). */
export function seedForDay(day: number): SeedPrompt {
  const list = prompts.prompts
  const idx = (((day - 1) % list.length) + list.length) % list.length
  return list[idx] ?? prompts.prologue
}

/** Seed questions per theme, largest first, then by name. */
export function themeCounts(
  list: readonly SeedPrompt[] = prompts.prompts,
): {theme: string; count: number}[] {
  const counts = new Map<string, number>()
  for (const p of list) {
    const t = themeOf(p) ?? 'other'
    counts.set(t, (counts.get(t) ?? 0) + 1)
  }
  return [...counts]
    .map(([theme, count]) => ({theme, count}))
    .sort((a, b) => b.count - a.count || a.theme.localeCompare(b.theme))
}

/** Pure: the next `n` days after `currentDay`, queued questions first (oldest first). */
export function upcoming(
  currentDay: number,
  queued: readonly string[],
  n: number = RUNWAY_PREVIEW_DAYS,
): RunwayNext[] {
  const out: RunwayNext[] = []
  for (let i = 0; i < n; i++) {
    const day = currentDay + 1 + i
    const q = queued[i]
    if (q !== undefined) {
      out.push({day, prompt: q, source: 'queue', theme: null})
      continue
    }
    const s = seedForDay(day)
    out.push({day, prompt: s.prompt, source: 'seed', theme: themeOf(s)})
  }
  return out
}

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username) {
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  }
  const key = `agora:f:${ID}:rl:${req.userId}:${Math.floor(Date.now() / 60_000)}`
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > READS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  if (!(await isModerator(req.username))) {
    throw new FeatureError(
      403,
      'blocked',
      'Only moderators of this community can see the question runway.',
    )
  }
  return req.userId
}

registerRoute(SeedExpansionEndpoint.Runway, 'GET', async req => {
  await requireMod(req)
  const [queuedCount, head] = await Promise.all([
    redis.zCard(K.promptQueue),
    redis.zRange(K.promptQueue, 0, RUNWAY_PREVIEW_DAYS - 1),
  ])
  const total = prompts.prompts.length
  const {loop, freshDaysLeft} = seedRunway(req.currentDay, total)
  const rsp: RunwayRsp = {
    currentDay: req.currentDay,
    seedTotal: total,
    themes: themeCounts(),
    loop,
    freshDaysLeft,
    queued: queuedCount,
    next: upcoming(
      req.currentDay,
      head.map(m => m.member),
    ),
  }
  return rsp
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const out: SeedExpansionExtras = {isMod: await c.isMod()}
  return out
})

// Feature "category-mastery": per-theme mastery. Seed prompts (config/prompts.json) carry a theme;
// when a game on a themed board finishes, the final (server-computed) score is folded into the
// player's record for that theme. GET summary returns a bar per theme plus strongest/weakest;
// POST reset clears the record. Questions without a theme (mod- or community-queued) are skipped.
// Storage: one JSON record per player (agora:f:category-mastery:u:<userId>), updated with
// WATCH/MULTI so concurrent finishes never lose a game; it expires userDataTtlSeconds after the
// player's last recorded game. The record also remembers recently recorded post days, so a
// duplicate finish can never count twice.
import {redis} from '@devvit/web/server'
import {
  CATEGORY_MASTERY_ID,
  CategoryMasteryEndpoint,
  isMasteryCategoryId,
  MASTERY_KNOWN_ORDER,
  MASTERY_MIN_GAMES,
  MASTERY_SCORE_CAP,
  type MasteryCategoryRef,
  type MasteryCategoryStat,
  type MasteryFinishExtras,
  type MasteryResetRsp,
  type MasteryStateExtras,
  type MasterySummaryRsp,
  masteryCategoryRef,
  masteryTier,
  pickExtremes,
} from '../../shared/features/category-mastery.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {allSeedPrompts, type SeedPrompt, userDataTtlSeconds} from '../config.ts'
import {getDayMeta} from '../days.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = CATEGORY_MASTERY_ID
/** Summary reads allowed per user per minute. */
export const READS_PER_MINUTE = 30
/** Resets allowed per user per minute. */
export const RESETS_PER_MINUTE = 3
/** Post days remembered per player to make recording idempotent. */
export const RECENT_DAYS_MAX = 64
const MAX_TX_ATTEMPTS = 4

export const CMK = {
  /** string: JSON StoredMastery for a player. TTL userDataTtlSeconds, refreshed on every recorded game. */
  record: (userId: string) => `agora:f:category-mastery:u:${userId}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'read' | 'reset', userId: string, minute: number) =>
    `agora:f:category-mastery:rl:${kind}:${userId}:${minute}`,
}

/** Per-theme totals: n games, s score sum, b best score, w wins. */
export type StoredCat = {n: number; s: number; b: number; w: number}
/** c: theme id -> totals; d: post days already recorded (newest last, capped). */
export type StoredMastery = {c: Record<string, StoredCat>; d: number[]}

// ------------------------------------------------------------------ themes from config

const textKey = (prompt: string): string =>
  prompt.trim().replace(/\s+/g, ' ').toLowerCase()

function categoryOf(p: SeedPrompt): string | null {
  const c = (p as SeedPrompt & {category?: unknown}).category
  return isMasteryCategoryId(c) ? c : null
}

const byId = new Map<string, string>()
const byText = new Map<string, string>()
for (const p of allSeedPrompts) {
  const c = categoryOf(p)
  if (!c) continue
  byId.set(p.id, c)
  byText.set(textKey(p.prompt), c)
}

/** Every theme used by the seed prompts: known ones in display order, then the rest A-Z. */
export const CONFIG_CATEGORIES: readonly string[] = (() => {
  const used = new Set([...byId.values()])
  const known = MASTERY_KNOWN_ORDER.filter(c => used.has(c))
  const extra = [...used].filter(c => !known.includes(c)).sort()
  return [...known, ...extra]
})()

/** Theme of a seed prompt id, else of an exact (case/space-insensitive) seed prompt text. */
export function categoryForPrompt(
  promptId: string | null | undefined,
  prompt: string | null | undefined,
): string | null {
  if (promptId) {
    const c = byId.get(promptId)
    if (c) return c
  }
  if (prompt) return byText.get(textKey(prompt)) ?? null
  return null
}

/** Theme of a board: its prompt text first (no Redis), else the seed id in its day's meta. */
export async function categoryForBoard(
  board: Pick<StoredBoard, 'day' | 'prompt'>,
): Promise<string | null> {
  const fromText = categoryForPrompt(null, board.prompt)
  if (fromText) return fromText
  if (!Number.isInteger(board.day) || board.day < 1) return null
  const meta = await getDayMeta(board.day)
  return meta ? categoryForPrompt(meta.promptId, null) : null
}

// ------------------------------------------------------------------ pure helpers

const nonNegInt = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0

/** Clamps a final score to a whole number in 0..MASTERY_SCORE_CAP. */
export function clampScore(score: unknown): number {
  if (typeof score !== 'number' || !Number.isFinite(score)) return 0
  return Math.max(0, Math.min(MASTERY_SCORE_CAP, Math.round(score)))
}

export function emptyRecord(): StoredMastery {
  return {c: {}, d: []}
}

/** Parses a stored record defensively (junk fields dropped, numbers sanitised). */
export function parseRecord(raw: string | null | undefined): StoredMastery {
  if (!raw) return emptyRecord()
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch (err) {
    console.error('category-mastery: bad JSON in redis', err)
    return emptyRecord()
  }
  if (!v || typeof v !== 'object') return emptyRecord()
  const o = v as {c?: unknown; d?: unknown}
  const c: Record<string, StoredCat> = {}
  if (o.c && typeof o.c === 'object' && !Array.isArray(o.c)) {
    for (const [id, x] of Object.entries(o.c as Record<string, unknown>)) {
      if (!isMasteryCategoryId(id) || !x || typeof x !== 'object') continue
      const e = x as Partial<Record<keyof StoredCat, unknown>>
      const n = nonNegInt(e.n)
      if (n === 0) continue
      c[id] = {
        n,
        s: Math.min(nonNegInt(e.s), n * MASTERY_SCORE_CAP),
        b: Math.min(nonNegInt(e.b), MASTERY_SCORE_CAP),
        w: Math.min(nonNegInt(e.w), n),
      }
    }
  }
  const d = Array.isArray(o.d)
    ? o.d
        .filter((x): x is number => Number.isInteger(x) && (x as number) > 0)
        .slice(-RECENT_DAYS_MAX)
    : []
  return {c, d}
}

const round1 = (x: number): number => Math.round(x * 10) / 10

/** Player-facing stat of a theme. */
export function toStat(
  id: string,
  e: StoredCat | undefined,
): MasteryCategoryStat {
  const games = e?.n ?? 0
  const average = games > 0 && e ? round1(e.s / games) : 0
  return {
    ...masteryCategoryRef(id),
    games,
    average,
    best: e?.b ?? 0,
    wins: e?.w ?? 0,
    tier: masteryTier(games, average),
  }
}

/**
 * Folds one finished game into a record. Returns null when `postDay` was already recorded
 * (duplicate finish), else the next record plus what changed.
 */
export function applyGame(
  rec: StoredMastery,
  args: {category: string; score: number; won: boolean; postDay: number},
): {
  next: StoredMastery
  previousAverage: number | null
  newBest: boolean
} | null {
  if (rec.d.includes(args.postDay)) return null
  const score = clampScore(args.score)
  const prev = rec.c[args.category]
  const previousAverage = prev && prev.n > 0 ? round1(prev.s / prev.n) : null
  const cat: StoredCat = {
    n: (prev?.n ?? 0) + 1,
    s: (prev?.s ?? 0) + score,
    b: Math.max(prev?.b ?? 0, score),
    w: (prev?.w ?? 0) + (args.won ? 1 : 0),
  }
  const newBest = !!prev && score > prev.b
  return {
    next: {
      c: {...rec.c, [args.category]: cat},
      d: [...rec.d, args.postDay].slice(-RECENT_DAYS_MAX),
    },
    previousAverage,
    newBest,
  }
}

/** Summary over every config theme (plus any recorded theme no longer in the config). */
export function buildSummary(
  rec: StoredMastery,
  categories: readonly string[],
  current: MasteryCategoryRef | null,
): MasterySummaryRsp {
  const ids = [...categories]
  for (const id of Object.keys(rec.c).sort())
    if (!ids.includes(id)) ids.push(id)
  const stats = ids.map(id => toStat(id, rec.c[id]))
  const {strongest, weakest} = pickExtremes(stats, MASTERY_MIN_GAMES)
  return {
    categories: stats,
    strongest,
    weakest,
    totalGames: stats.reduce((a, s) => a + s.games, 0),
    minGames: MASTERY_MIN_GAMES,
    current,
  }
}

// ------------------------------------------------------------------ redis

async function readRecord(userId: string): Promise<StoredMastery> {
  return parseRecord(await redis.get(CMK.record(userId)))
}

const expiry = (now: number) => new Date(now + userDataTtlSeconds * 1000)

/** Compare-and-set of the player's record (WATCH/MULTI); falls back to compare-then-set. */
async function commit(
  key: string,
  before: string | null | undefined,
  next: string,
  now: number,
): Promise<boolean> {
  const prev = before ?? undefined
  let tx: Awaited<ReturnType<typeof redis.watch>>
  try {
    tx = await redis.watch(key)
  } catch (err) {
    console.error('category-mastery: watch failed; using compare-then-set', err)
    if (((await redis.get(key)) ?? undefined) !== prev) return false
    await redis.set(key, next, {expiration: expiry(now)})
    return true
  }
  try {
    if (((await redis.get(key)) ?? undefined) !== prev) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(key, next, {expiration: expiry(now)})
    const out: unknown[] | null = await tx.exec()
    return Array.isArray(out) && out.length > 0
  } catch (err) {
    console.error('category-mastery: transaction failed', err)
    try {
      await tx.discard()
    } catch (discardErr) {
      console.error('category-mastery: discard failed', discardErr)
    }
    return false
  }
}

/** Records one finished game; null when the board has no theme or the day was already recorded. */
export async function recordGame(args: {
  userId: string
  postDay: number
  category: string
  score: number
  won: boolean
  now?: number
}): Promise<MasteryFinishExtras | null> {
  const now = args.now ?? Date.now()
  const key = CMK.record(args.userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const applied = applyGame(parseRecord(before), args)
    if (!applied) return null
    if (!(await commit(key, before, JSON.stringify(applied.next), now))) {
      continue
    }
    return {
      category: masteryCategoryRef(args.category),
      score: clampScore(args.score),
      stat: toStat(args.category, applied.next.c[args.category]),
      previousAverage: applied.previousAverage,
      newBest: applied.newBest,
    }
  }
  console.error(
    `category-mastery: gave up recording day ${args.postDay} for ${args.userId} after contention`,
  )
  return null
}

async function rateLimited(
  kind: 'read' | 'reset',
  userId: string,
  max: number,
  now: number,
): Promise<boolean> {
  const key = CMK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

const tooMany = () =>
  new FeatureError(
    429,
    'rate_limited',
    'Too many requests. Try again in a minute.',
  )

async function currentRef(postDay: number): Promise<MasteryCategoryRef | null> {
  if (!Number.isInteger(postDay) || postDay < 1) return null
  try {
    const board = await getBoard(postDay - 1)
    const cat = board ? await categoryForBoard(board) : null
    return cat ? masteryCategoryRef(cat) : null
  } catch (err) {
    console.error('category-mastery: current theme lookup failed', err)
    return null
  }
}

// ------------------------------------------------------------------ routes

registerRoute(CategoryMasteryEndpoint.Summary, 'GET', async req => {
  const userId = requireUser(req, 'see your theme mastery')
  if (await rateLimited('read', userId, READS_PER_MINUTE, Date.now())) {
    throw tooMany()
  }
  const [rec, current] = await Promise.all([
    readRecord(userId),
    currentRef(req.postDay),
  ])
  return buildSummary(rec, CONFIG_CATEGORIES, current)
})

registerRoute(CategoryMasteryEndpoint.Reset, 'POST', async req => {
  const userId = requireUser(req, 'see your theme mastery')
  if (req.body.confirm !== true) {
    throw new FeatureError(400, 'empty', 'Confirm to reset your theme mastery.')
  }
  if (await rateLimited('reset', userId, RESETS_PER_MINUTE, Date.now())) {
    throw tooMany()
  }
  // Keep the recorded post days so a reset can't be used to re-count today's game.
  const key = CMK.record(userId)
  const now = Date.now()
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const rec = parseRecord(before)
    const had = Object.keys(rec.c).length > 0
    if (!had) {
      const rsp: MasteryResetRsp = {cleared: false}
      return rsp
    }
    const next: StoredMastery = {c: {}, d: rec.d}
    if (await commit(key, before, JSON.stringify(next), now)) {
      const rsp: MasteryResetRsp = {cleared: true}
      return rsp
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another action. Please try again.',
  )
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  try {
    const category = await categoryForBoard(c.board)
    if (!category) return undefined
    const out = await recordGame({
      userId: c.userId,
      postDay: c.postDay,
      category,
      score: c.score,
      won: c.view.status === 'won',
    })
    return out ?? undefined
  } catch (err) {
    console.error('category-mastery: recording finish failed', err)
    return undefined
  }
})

onStateExtras(ID, async c => {
  if (!c.board) return undefined
  const cat = await categoryForBoard(c.board)
  const category = cat ? masteryCategoryRef(cat) : null
  let stat: MasteryCategoryStat | null = null
  if (cat && c.userId && c.guess && c.guess.status !== 'playing') {
    try {
      const rec = await readRecord(c.userId)
      stat = rec.c[cat] ? toStat(cat, rec.c[cat]) : null
    } catch (err) {
      console.error('category-mastery: state read failed', err)
    }
  }
  const out: MasteryStateExtras = {category, stat}
  return out
})

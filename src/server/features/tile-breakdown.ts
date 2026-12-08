// Feature "tile-breakdown": the spellings that were merged into each tile. Ranked clusters only
// keep normalised variant keys, so the raw spellings are captured once at rollover (onRollover:
// each answer is matched to its group with the core rankOf, the same matching the "your answer"
// card uses) and stored per board as one JSON string. Spellings pass the core answer filter when
// captured and again when read (lists change), plus the moderators' custom blocklist at read time.
// Only spellings typed by TILE_BREAKDOWN_MIN_COUNT+ players are listed, and tiles hidden by
// moderators are never shown. Players see a board's breakdown once their own game is over.
// - GET api/f/tile-breakdown/board: the breakdown for the post's board.
import {redis} from '@devvit/web/server'
import {cleanDisplay, rankOf} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  TILE_BREAKDOWN_MIN_COUNT,
  TILE_BREAKDOWN_TOP,
  type TileBreakdownRsp,
  type TileBreakdownTile,
  type TileBreakdownView,
  type TileSpelling,
} from '../../shared/features/tile-breakdown.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getGuess, settleGuess, visibleTiles} from '../guess.ts'
import {FeatureError, onRollover, registerRoute} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isCustomBlocked} from './reports-blocklist.ts'

const ID = 'tile-breakdown'
/** Reads allowed per user per minute. */
export const BREAKDOWN_READS_PER_MINUTE = 30
/** Spellings stored per tile (some may be filtered out on read, so keep spares). */
const STORE_PER_TILE = 25

export const TBK = {
  /** string: JSON StoredBreakdown for the board built from `boardDay`. TTL userDataTtlSeconds. */
  board: (boardDay: number) => `agora:f:tile-breakdown:board:${boardDay}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:tile-breakdown:rl:${userId}:${minute}`,
} as const

/** Per tile key: t = answers, d = distinct spellings, s = [spelling, count] most common first. */
export type StoredBreakdown = {
  v: 1
  tiles: Record<string, {t: number; d: number; s: [string, number][]}>
}

// ------------------------------------------------------------------ pure helpers

/** Folds case and spacing so "Car Keys" and "car  keys" count as one spelling. */
export function foldSpelling(clean: string): string {
  return clean.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Pure: groups the closed day's raw answers by board tile and spelling. Answers that fail the core
 * filter or do not match a board tile are skipped. The shown form of a spelling is its most
 * common exact form (ties: alphabetical).
 */
export function buildBreakdown(
  board: StoredBoard,
  ranked: readonly Cluster[],
  answers: Readonly<Record<string, string>>,
): StoredBreakdown {
  const tileKeys = new Set(board.tiles.map(t => t.key))
  // tile key -> folded -> exact form -> count
  const groups = new Map<string, Map<string, Map<string, number>>>()
  const verdict = new Map<string, string | null>()
  for (const raw of Object.values(answers)) {
    if (typeof raw !== 'string') continue
    let clean = verdict.get(raw)
    if (clean === undefined) {
      const f = filterAnswer(raw, limits.answerMaxLength)
      clean = f.ok ? f.clean : null
      verdict.set(raw, clean)
    }
    if (clean === null) continue
    const hit = rankOf(ranked, raw)
    if (!hit || !tileKeys.has(hit.cluster.key)) continue
    let forms = groups.get(hit.cluster.key)
    if (!forms) {
      forms = new Map()
      groups.set(hit.cluster.key, forms)
    }
    const fold = foldSpelling(clean)
    let exact = forms.get(fold)
    if (!exact) {
      exact = new Map()
      forms.set(fold, exact)
    }
    exact.set(clean, (exact.get(clean) ?? 0) + 1)
  }
  const tiles: StoredBreakdown['tiles'] = {}
  for (const [key, forms] of groups) {
    const rows: [string, number][] = []
    let total = 0
    for (const exact of forms.values()) {
      let shown = ''
      let shownN = -1
      let n = 0
      for (const [text, c] of exact) {
        n += c
        if (c > shownN || (c === shownN && text < shown)) {
          shown = text
          shownN = c
        }
      }
      total += n
      rows.push([shown, n])
    }
    rows.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    tiles[key] = {t: total, d: rows.length, s: rows.slice(0, STORE_PER_TILE)}
  }
  return {v: 1, tiles}
}

/** Parses a stored breakdown; null for anything malformed. */
export function parseBreakdown(
  raw: string | null | undefined,
): StoredBreakdown | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredBreakdown> | null
    if (!v || typeof v !== 'object' || v.v !== 1) return null
    if (!v.tiles || typeof v.tiles !== 'object') return null
    return v as StoredBreakdown
  } catch {
    return null
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
    ? Math.floor(v)
    : 0
}

/**
 * Pure: the player view. Visible tiles only (in board order); each lists at most
 * TILE_BREAKDOWN_TOP spellings typed by TILE_BREAKDOWN_MIN_COUNT+ players that pass `allowed`.
 */
export function buildView(
  board: StoredBoard,
  stored: StoredBreakdown | null,
  allowed: (text: string) => boolean,
): TileBreakdownView {
  if (!stored) return {boardDay: board.day, available: false, tiles: []}
  const tiles: TileBreakdownTile[] = visibleTiles(board).map((t, i) => {
    const rec = Object.hasOwn(stored.tiles, t.key) ? stored.tiles[t.key] : null
    const total = num(rec?.t)
    const spellings: TileSpelling[] = []
    let listed = 0
    for (const row of Array.isArray(rec?.s) ? rec.s : []) {
      if (spellings.length >= TILE_BREAKDOWN_TOP) break
      if (!Array.isArray(row)) continue
      const [text, n] = row
      const count = num(n)
      if (typeof text !== 'string' || count < TILE_BREAKDOWN_MIN_COUNT) continue
      if (!allowed(text)) continue
      spellings.push({text, count})
      listed += count
    }
    return {
      rank: i + 1,
      label: t.label,
      total,
      distinct: num(rec?.d),
      spellings,
      others: Math.max(0, total - listed),
    }
  })
  return {boardDay: board.day, available: true, tiles}
}

// ------------------------------------------------------------------ redis helpers

export async function saveBreakdown(
  boardDay: number,
  data: StoredBreakdown,
  now: number,
): Promise<void> {
  await redis.set(TBK.board(boardDay), JSON.stringify(data), {
    expiration: new Date(now + userDataTtlSeconds * 1000),
  })
}

/** Texts passing the core filter and the custom blocklist (one blocklist read, cached). */
async function allowedTexts(
  stored: StoredBreakdown | null,
): Promise<Set<string>> {
  const out = new Set<string>()
  if (!stored) return out
  const texts = new Set<string>()
  for (const rec of Object.values(stored.tiles)) {
    for (const row of Array.isArray(rec?.s) ? rec.s : []) {
      if (Array.isArray(row) && typeof row[0] === 'string') texts.add(row[0])
    }
  }
  await Promise.all(
    [...texts].map(async text => {
      const f = filterAnswer(text, limits.answerMaxLength)
      if (!f.ok || f.clean !== cleanDisplay(text)) return
      try {
        if (await isCustomBlocked(text)) return
      } catch (err) {
        // Fail closed: an unchecked text is not shown.
        console.error('tile-breakdown: blocklist check failed', err)
        return
      }
      out.add(text)
    }),
  )
  return out
}

export async function viewFor(board: StoredBoard): Promise<TileBreakdownView> {
  const stored = parseBreakdown(await redis.get(TBK.board(board.day)))
  const ok = await allowedTexts(stored)
  return buildView(board, stored, t => ok.has(t))
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = TBK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > BREAKDOWN_READS_PER_MINUTE
}

// ------------------------------------------------------------------ route

registerRoute(
  'api/f/tile-breakdown/board',
  'GET',
  async (req): Promise<TileBreakdownRsp> => {
    if (!req.userId) {
      throw new FeatureError(
        401,
        'login_required',
        'Log in to see how people spelled each answer.',
      )
    }
    const now = Date.now()
    if (await rateLimited(req.userId, now)) {
      throw new FeatureError(
        429,
        'rate_limited',
        'Too many requests. Try again in a minute.',
      )
    }
    const board = await getBoard(req.postDay - 1)
    if (!board) {
      throw new FeatureError(404, 'no_board', 'There is no board here yet.')
    }
    const stored = await getGuess(req.postDay, req.userId)
    const status = stored ? settleGuess(board, stored, now).g.status : 'playing'
    if (status === 'playing') {
      throw new FeatureError(
        409,
        'closed',
        'Finish this board to see how people spelled each answer.',
      )
    }
    return {breakdown: await viewFor(board)}
  },
)

// ------------------------------------------------------------------ hooks

onRollover(ID, async c => {
  if (c.board.seeded || c.ranked.length === 0) return
  const data = buildBreakdown(c.board, c.ranked, c.answers)
  await saveBreakdown(c.board.day, data, c.now)
})

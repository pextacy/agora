// Feature "prompt-search": keyword search over every fully public board (question + answers).
// A compact index (hash day -> JSON) is filled when a board becomes public (rollover hook) and
// lazily backfilled, newest first and bounded per request, for older days. The index is only a
// prefilter: matched boards are re-read so tiles hidden by moderators later never show.
// Boards are public subreddit content, so the index has no TTL; it holds no user data.
import {redis} from '@devvit/web/server'
import {isBoardPublic} from '../../shared/features/on-this-day.ts'
import {
  matchBoard,
  PROMPT_SEARCH_ID,
  PromptSearchEndpoint,
  SEARCH_QUERY_MAX,
  SEARCH_RESULTS_MAX,
  type SearchResult,
  type SearchRsp,
  searchTokens,
} from '../../shared/features/prompt-search.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {visibleTiles} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onRollover,
  registerRoute,
} from '../hooks.ts'

const ID = PROMPT_SEARCH_ID
export const SEARCHES_PER_MINUTE = 20
const ANON_SEARCHES_PER_MINUTE = 120
/** Missing days indexed per search request at most (board reads). */
export const BACKFILL_PER_REQUEST = 40
const BACKFILL_BATCH = 10
/** Raw query bytes accepted before validation. */
const RAW_QUERY_MAX = 200

export const PSK = {
  /** hash: board day -> JSON IndexEntry ('' = no board that day). No TTL: public content. */
  index: 'agora:f:prompt-search:index',
  rate: (who: string, minute: number) =>
    `agora:f:prompt-search:rl:${who}:${minute}`,
} as const

/** Compact index row: prompt, seeded flag, answer labels (visible tiles, rank order). */
export type IndexEntry = {p: string; s: 0 | 1; l: string[]}

export function toIndexEntry(board: StoredBoard): IndexEntry {
  return {
    p: board.prompt,
    s: board.seeded ? 1 : 0,
    l: visibleTiles(board).map(t => t.label),
  }
}

export function parseIndexEntry(raw: string | undefined): IndexEntry | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<IndexEntry> | null
    if (!v || typeof v.p !== 'string' || !Array.isArray(v.l)) return null
    return {
      p: v.p,
      s: v.s === 1 ? 1 : 0,
      l: v.l.filter((x): x is string => typeof x === 'string'),
    }
  } catch {
    return null
  }
}

/** Newest board day anyone may search; -1 when none is public yet. */
export function newestPublicDay(currentDay: number): number {
  for (let d = currentDay - 2; d >= 0; d--) {
    if (isBoardPublic(d, currentDay)) return d
  }
  return -1
}

/** Writes index rows for `days` (board or '' when missing). */
async function indexDays(days: readonly number[]): Promise<void> {
  for (let i = 0; i < days.length; i += BACKFILL_BATCH) {
    const batch = days.slice(i, i + BACKFILL_BATCH)
    const boards = await Promise.all(batch.map(d => getBoard(d)))
    const fields: Record<string, string> = {}
    for (const [j, d] of batch.entries()) {
      const b = boards[j]
      fields[String(d)] = b ? JSON.stringify(toIndexEntry(b)) : ''
    }
    if (Object.keys(fields).length > 0) await redis.hSet(PSK.index, fields)
  }
}

/** Pure: the result row for a re-read board, or null when it no longer matches. */
export function resultFor(
  board: StoredBoard,
  tokens: readonly string[],
): SearchResult | null {
  const tiles = visibleTiles(board)
  const m = matchBoard(
    board.prompt,
    tiles.map(t => t.label),
    tokens,
  )
  if (!m.match) return null
  return {
    day: board.day,
    prompt: board.prompt,
    seeded: board.seeded,
    totalAnswers: board.total,
    tileCount: tiles.length,
    inPrompt: m.inPrompt,
    tiles: tiles.map((t, i) => ({
      rank: i + 1,
      label: t.label,
      share: t.share,
      hit: m.hits[i] === true,
    })),
  }
}

async function rateLimit(req: FeatureReq): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const who = req.userId ?? `anon:${req.postId ?? 'none'}`
  const n = await redis.incrBy(PSK.rate(who, minute), 1)
  if (n === 1) await redis.expire(PSK.rate(who, minute), 120)
  if (n > (req.userId ? SEARCHES_PER_MINUTE : ANON_SEARCHES_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many searches. Try again in a minute.',
    )
  }
}

registerRoute(PromptSearchEndpoint.Search, 'GET', async req => {
  const raw = req.query.get('q') ?? ''
  if (raw.length > RAW_QUERY_MAX) {
    throw new FeatureError(
      400,
      'too_long',
      `Keep searches to ${SEARCH_QUERY_MAX} characters or fewer.`,
    )
  }
  const query = raw.trim().replace(/\s+/g, ' ').slice(0, SEARCH_QUERY_MAX)
  const tokens = searchTokens(query)
  if (tokens.length === 0) {
    throw new FeatureError(
      400,
      'empty',
      'Type a word from a question or an answer, like "pizza".',
    )
  }
  await rateLimit(req)

  const newestDay = newestPublicDay(req.currentDay)
  if (newestDay < 0) {
    const rsp: SearchRsp = {
      query,
      results: [],
      more: false,
      partial: false,
      newestDay,
    }
    return rsp
  }

  let index = (await redis.hGetAll(PSK.index)) ?? {}
  const missing: number[] = []
  for (let d = newestDay; d >= 0; d--) {
    if (!Object.hasOwn(index, String(d))) missing.push(d)
  }
  const now = missing.slice(0, BACKFILL_PER_REQUEST)
  if (now.length > 0) {
    await indexDays(now)
    index = (await redis.hGetAll(PSK.index)) ?? {}
  }
  const partial = missing.length > now.length

  // Prefilter on the index, newest first; question matches rank above answer-only matches.
  const candidates: {day: number; inPrompt: boolean}[] = []
  for (let d = newestDay; d >= 0; d--) {
    const e = parseIndexEntry(index[String(d)])
    if (!e) continue
    const m = matchBoard(e.p, e.l, tokens)
    if (m.match) candidates.push({day: d, inPrompt: m.inPrompt})
  }
  candidates.sort(
    (a, b) => Number(b.inPrompt) - Number(a.inPrompt) || b.day - a.day,
  )
  const picked = candidates.slice(0, SEARCH_RESULTS_MAX)
  const [boards, live] = await Promise.all([
    Promise.all(picked.map(c => getBoard(c.day))),
    livePrompts(req.currentDay),
  ])
  const results: SearchResult[] = []
  for (const b of boards) {
    if (!b || !isBoardPublic(b.day, req.currentDay)) continue
    // Seed and holiday questions repeat: an old board for the same question would give away a
    // board that still counts.
    if (live.has(promptKey(b.prompt))) continue
    const r = resultFor(b, tokens)
    if (r) results.push(r)
  }
  const rsp: SearchRsp = {
    query,
    results,
    more: candidates.length > picked.length,
    partial,
    newestDay,
  }
  return rsp
})

function promptKey(prompt: string): string {
  return prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

/** Questions of the boards that are not public yet (being played or still earning credit). */
async function livePrompts(currentDay: number): Promise<Set<string>> {
  const days = [currentDay, currentDay - 1, currentDay - 2].filter(
    d => d >= 0 && !isBoardPublic(d, currentDay),
  )
  const boards = await Promise.all(days.map(d => getBoard(d)))
  return new Set(boards.flatMap(b => (b ? [promptKey(b.prompt)] : [])))
}

// Index each board the moment it becomes public.
onRollover(ID, async c => {
  const day = newestPublicDay(c.toDay)
  if (day < 0) return
  await indexDays([day])
})

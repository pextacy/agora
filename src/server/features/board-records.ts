// Feature "board-records": subreddit-wide board records, kept incrementally.
// - onFinish: adds the score to a per-post tally (HINCRBY n / sum), real boards only.
// - onRollover (closing day D): the new board D can set most answers / strongest consensus / most
//   split; post D (board D - 1) just stopped being today's game, so its tally can set highest
//   average / hardest. Rollover runs under its lock and every update is a max/min, so a retried
//   hook is idempotent.
// - GET records: the records, with the #1 answer only once that board is fully public and the
//   tile was not removed by moderators since (never a spoiler for a board still in play).
import {redis} from '@devvit/web/server'
import {
  BOARD_RECORD_KINDS,
  BOARD_RECORDS_ID,
  type BoardRecordKind,
  BoardRecordsEndpoint,
  type BoardRecordsExtras,
  type BoardRecordsRsp,
  type BoardRecordView,
  beats,
  isBoardRecordKind,
  MIN_PLAYERS_FOR_AVERAGE,
  MIN_TILES_FOR_SPLIT,
} from '../../shared/features/board-records.ts'
import {isBoardPublic} from '../../shared/features/on-this-day.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {visibleTiles} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onFinish,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'

const ID = BOARD_RECORDS_ID
export const READS_PER_MINUTE = 30
const ANON_READS_PER_MINUTE = 240
/** Sanity cap on any stored value (corrupt data guard). */
const MAX_VALUE = 1e9

export const BRK = {
  /** string: JSON StoredRecords. No TTL: the records are the feature (no user data in them). */
  records: 'agora:f:board-records:records',
  /** hash n, sum: finishes on the post of `postDay`. TTL userDataTtlSeconds. */
  tally: (postDay: number) => `agora:f:board-records:tally:${postDay}`,
  rate: (who: string, minute: number) =>
    `agora:f:board-records:rl:${who}:${minute}`,
} as const

export type StoredRecord = {
  value: number
  /** Board day. */
  day: number
  prompt: string
  /** #1 tile key + label (consensus / split). */
  key?: string
  label?: string
  /** Players behind an average. */
  players?: number
  /** Current day when the record was set. */
  at: number
}
export type StoredRecords = Partial<Record<BoardRecordKind, StoredRecord>>

// ------------------------------------------------------------------ pure helpers

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

export function parseRecords(raw: string | null | undefined): StoredRecords {
  if (!raw) return {}
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!v || typeof v !== 'object') return {}
  const out: StoredRecords = {}
  for (const [k, r] of Object.entries(v as Record<string, unknown>)) {
    if (!isBoardRecordKind(k) || !r || typeof r !== 'object') continue
    const x = r as Record<string, unknown>
    if (
      typeof x.value !== 'number' ||
      !Number.isFinite(x.value) ||
      Math.abs(x.value) > MAX_VALUE ||
      !isNonNegInt(x.day) ||
      typeof x.prompt !== 'string' ||
      !isNonNegInt(x.at)
    ) {
      continue
    }
    out[k] = {
      value: x.value,
      day: x.day,
      prompt: x.prompt,
      at: x.at,
      ...(typeof x.key === 'string' ? {key: x.key} : {}),
      ...(typeof x.label === 'string' ? {label: x.label} : {}),
      ...(isNonNegInt(x.players) ? {players: x.players} : {}),
    }
  }
  return out
}

/** Candidates a freshly built board offers (real boards only). Pure. */
export function boardCandidates(
  board: StoredBoard,
  at: number,
): Partial<Record<BoardRecordKind, StoredRecord>> {
  if (board.seeded) return {}
  const tiles = visibleTiles(board)
  const top = tiles[0]
  const out: Partial<Record<BoardRecordKind, StoredRecord>> = {}
  if (board.total > 0) {
    out.mostAnswers = {
      value: board.total,
      day: board.day,
      prompt: board.prompt,
      at,
    }
  }
  if (top) {
    const rec = {
      value: top.share,
      day: board.day,
      prompt: board.prompt,
      key: top.key,
      label: top.label,
      at,
    }
    out.strongestConsensus = rec
    if (tiles.length >= MIN_TILES_FOR_SPLIT) out.mostSplit = {...rec}
  }
  return out
}

/** Average score rounded to one decimal; null below the player minimum. Pure. */
export function averageOf(n: number, sum: number): number | null {
  if (!Number.isFinite(n) || !Number.isFinite(sum)) return null
  if (n < MIN_PLAYERS_FOR_AVERAGE) return null
  return Math.round((sum / n) * 10) / 10
}

/** Applies candidates; returns the new document and the kinds that changed. Pure. */
export function applyCandidates(
  cur: StoredRecords,
  cand: Partial<Record<BoardRecordKind, StoredRecord>>,
): {next: StoredRecords; changed: BoardRecordKind[]} {
  const next: StoredRecords = {...cur}
  const changed: BoardRecordKind[] = []
  for (const kind of BOARD_RECORD_KINDS) {
    const c = cand[kind]
    if (!c) continue
    const prev = cur[kind]
    // The same board offered again (hook retry) never counts as a new record.
    if (prev && prev.day === c.day) continue
    if (beats(kind, c.value, prev?.value ?? null)) {
      next[kind] = c
      changed.push(kind)
    }
  }
  return {next, changed}
}

/** Client view; `publicLabel` decides whether the #1 answer may be shown. */
export function toViews(
  recs: StoredRecords,
  currentDay: number,
  publicLabel: (r: StoredRecord) => boolean,
): BoardRecordView[] {
  return BOARD_RECORD_KINDS.map(kind => {
    const r = recs[kind]
    if (!r) {
      return {
        kind,
        value: null,
        day: null,
        prompt: null,
        topLabel: null,
        players: null,
        fresh: false,
      }
    }
    // A board that still counts for the leaderboards keeps its numbers (the #1 share, the
    // average score) private until it is archived; the record shows as not yet revealed.
    if (!recordVisible(kind, r, currentDay)) {
      return {
        kind,
        value: null,
        day: null,
        prompt: null,
        topLabel: null,
        players: null,
        fresh: false,
      }
    }
    return {
      kind,
      value: r.value,
      day: r.day,
      prompt: r.prompt,
      topLabel: r.label !== undefined && publicLabel(r) ? r.label : null,
      players: r.players ?? null,
      fresh: r.at === currentDay,
    }
  })
}

/**
 * The total answer count is already public on the guess card; the #1 share and average scores
 * of a board that still counts stay private until it is archived.
 */
export function recordVisible(
  kind: BoardRecordKind,
  r: StoredRecord,
  currentDay: number,
): boolean {
  return kind === 'mostAnswers' || isBoardPublic(r.day, currentDay)
}

// ------------------------------------------------------------------ redis

async function readRecords(): Promise<StoredRecords> {
  return parseRecords(await redis.get(BRK.records))
}

/** Rollover work for closing `fromDay`. Exported for tests. */
export async function updateAtRollover(
  fromDay: number,
  toDay: number,
  board: StoredBoard,
): Promise<BoardRecordKind[]> {
  const cand = boardCandidates(board, toDay)
  // Post `fromDay` played board fromDay - 1 and is no longer today's game.
  const tally = (await redis.hGetAll(BRK.tally(fromDay))) ?? {}
  const avg = averageOf(Number(tally.n ?? 0), Number(tally.sum ?? 0))
  if (avg !== null) {
    const played = await getBoard(fromDay - 1)
    if (played && !played.seeded) {
      const rec: StoredRecord = {
        value: avg,
        day: played.day,
        prompt: played.prompt,
        players: Number(tally.n),
        at: toDay,
      }
      cand.highestAverage = rec
      cand.hardest = {...rec}
    }
  }
  if (Object.keys(cand).length === 0) return []
  const {next, changed} = applyCandidates(await readRecords(), cand)
  if (changed.length > 0) {
    await redis.set(BRK.records, JSON.stringify(next))
    console.log(`${ID}: day ${fromDay} set ${changed.join(', ')}`)
  }
  return changed
}

async function rateLimit(req: FeatureReq): Promise<void> {
  const minute = Math.floor(Date.now() / 60_000)
  const who = req.userId ?? `anon:${req.postId ?? 'none'}`
  const n = await redis.incrBy(BRK.rate(who, minute), 1)
  if (n === 1) await redis.expire(BRK.rate(who, minute), 120)
  if (n > (req.userId ? READS_PER_MINUTE : ANON_READS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

// ------------------------------------------------------------------ routes

registerRoute(BoardRecordsEndpoint.Records, 'GET', async req => {
  await rateLimit(req)
  const recs = await readRecords()
  // Re-read boards behind a shown label: a tile moderators removed later is never named.
  const labelDays = [
    ...new Set(
      Object.values(recs)
        .filter(
          r => r.label !== undefined && isBoardPublic(r.day, req.currentDay),
        )
        .map(r => r.day),
    ),
  ]
  const boards = new Map<number, StoredBoard | null>()
  await Promise.all(labelDays.map(async d => boards.set(d, await getBoard(d))))
  const rsp: BoardRecordsRsp = {
    records: toViews(recs, req.currentDay, r => {
      if (!isBoardPublic(r.day, req.currentDay)) return false
      const b = boards.get(r.day)
      return !!b && !!r.key && !b.removed.includes(r.key)
    }),
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  if (c.board.seeded || !Number.isFinite(c.score)) return undefined
  const key = BRK.tally(c.postDay)
  await redis.hIncrBy(key, 'n', 1)
  await redis.hIncrBy(key, 'sum', Math.max(0, Math.round(c.score)))
  await redis.expire(key, userDataTtlSeconds)
  return undefined
})

onRollover(ID, async c => {
  await updateAtRollover(c.fromDay, c.toDay, c.board)
})

onStateExtras(ID, async c => {
  const recs = await readRecords()
  const fresh = BOARD_RECORD_KINDS.filter(k => {
    const r = recs[k]
    return r?.at === c.currentDay && recordVisible(k, r, c.currentDay)
  }).length
  if (fresh === 0) return undefined
  const out: BoardRecordsExtras = {fresh}
  return out
})

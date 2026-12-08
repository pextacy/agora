// Feature "mod-export": moderators export a day's board as CSV. Aggregates only: tile labels
// (already public on the board), shares, answer counts, per-tile find counts from
// tile-find-rates, the finisher count and a starts counter kept here (a plain integer bumped on a
// player's first counted guess; no user ids).
import {redis} from '@devvit/web/server'
import {
  type ExportRow,
  type ExportSummary,
  exportCsv,
  exportFilename,
  MOD_EXPORT_ID,
  ModExportEndpoint,
  type ModExportExtras,
  type ModExportRsp,
  pct,
} from '../../shared/features/mod-export.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {getDayMeta} from '../days.ts'
import {
  FeatureError,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {
  logModAction,
  modRateLimit,
  requireModUser,
} from './mod-audit-log-store.ts'
import {type FindCounts, readCounts} from './tile-find-rates.ts'

const ID = MOD_EXPORT_ID
export const EXPORTS_PER_MINUTE = 10
/** Starts counters outlive the board's leaderboard a little. */
const STARTS_TTL_SECONDS = 45 * 86_400

export const MEK = {
  /** string counter: players who made a first counted guess on the post of `postDay`. */
  starts: (postDay: number) => `agora:f:${ID}:starts:${postDay}`,
} as const

/** Pure: export rows for the visible tiles of `board`. */
export function exportRows(
  board: StoredBoard,
  counts: Pick<FindCounts, 'finishers' | 'finds'>,
): ExportRow[] {
  const removed = new Set(board.removed)
  return board.tiles
    .filter(t => !removed.has(t.key))
    .map((t, i) => {
      const foundBy = counts.finds.get(t.key) ?? 0
      return {
        rank: i + 1,
        label: t.label,
        share: t.share,
        answers: t.count,
        foundBy,
        findRate: pct(foundBy, counts.finishers),
      }
    })
}

/** Pure: day summary. Starts are counted from install time, so never fewer than finishers. */
export function exportSummary(
  day: number,
  board: StoredBoard,
  prompt: string,
  starts: number,
  finishers: number,
): ExportSummary {
  const players = Math.max(starts, finishers)
  return {
    day,
    prompt,
    seeded: board.seeded,
    totalAnswers: board.total,
    players,
    finishers,
    finishRate: pct(finishers, players),
  }
}

export function parseDay(
  raw: string | null,
  currentDay: number,
): number | null {
  if (raw === null || raw === '') return currentDay
  if (!/^\d{1,6}$/.test(raw)) return null
  const n = Number(raw)
  return n >= 1 && n <= currentDay ? n : null
}

registerRoute(ModExportEndpoint.Board, 'GET', async req => {
  const mod = await requireModUser(req, 'board export')
  await modRateLimit(ID, req.userId ?? '', EXPORTS_PER_MINUTE)
  const day = parseDay(req.query.get('day'), req.currentDay)
  if (day === null) {
    throw new FeatureError(
      400,
      'empty',
      `Pick a day from 1 to ${req.currentDay}.`,
    )
  }
  const board = await getBoard(day - 1)
  if (!board) {
    throw new FeatureError(404, 'no_board', `Day ${day} has no board.`)
  }
  const [counts, finishers, startsRaw, meta] = await Promise.all([
    readCounts(day),
    redis.zCard(K.leaderboard(day)),
    redis.get(MEK.starts(day)),
    getDayMeta(day - 1),
  ])
  const starts = Number.parseInt(startsRaw ?? '0', 10) || 0
  const rows = exportRows(board, counts)
  const summary = exportSummary(
    day,
    board,
    meta?.prompt ?? board.prompt,
    starts,
    finishers,
  )
  await logModAction({
    action: 'board_exported',
    mod,
    source: ID,
    target: `Day ${day}`,
    detail: `${rows.length} tiles`,
  })
  const out: ModExportRsp = {
    summary,
    rows,
    csv: exportCsv(rows, summary),
    filename: exportFilename(req.subreddit, day),
  }
  return out
})

onGuessExtras(ID, async c => {
  if (c.result !== 'hit' && c.result !== 'miss') return undefined
  if (c.view.history.length !== 1) return undefined
  const key = MEK.starts(c.postDay)
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, STARTS_TTL_SECONDS)
  return undefined
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const out: ModExportExtras = {isMod: await c.isMod()}
  return out
})

// Feature "reports": players report revealed tiles after their game (one report per user per
// tile, at most REPORTS_PER_BOARD tiles per board, with a reason). A tile is hidden automatically
// via removeTile only on a non-seeded board with >= AUTO_HIDE_MIN_FINISHERS finishers and
// >= AUTO_HIDE_MIN_REPORTS *qualified* reports (reporter played a real game and has an account
// >= REPORTER_MIN_ACCOUNT_DAYS old) from >= AUTO_HIDE_MIN_SHARE of finishers; everything else
// waits for a moderator. Answer-banned users cannot report. Moderators get a report list
// (dismiss / remove now), an audit log, and a custom blocklist (in-app editor + subreddit menu
// form) enforced on answers through onAnswerGate and on freshly built boards at rollover.
import {reddit, redis} from '@devvit/web/server'
import type {UiResponse} from '@devvit/web/shared'
import type {StoredTile} from '../../cluster/types.ts'
import type {GuessView} from '../../shared/api.ts'
import {
  AUTO_HIDE_MIN_FINISHERS,
  AUTO_HIDE_MIN_REPORTS,
  AUTO_HIDE_MIN_SHARE,
  BLOCKLIST_ENTRY_MAX,
  BLOCKLIST_MAX_ENTRIES,
  type BlocklistRsp,
  isReportReason,
  REPORT_REASONS,
  REPORTER_MIN_ACCOUNT_DAYS,
  REPORTS_PER_BOARD,
  type ReportActionRsp,
  type ReportItem,
  type ReportLogEntry,
  type ReportReason,
  type ReportRsp,
  type ReportStatus,
  ReportsEndpoint,
  type ReportsExtras,
  type ReportsListRsp,
} from '../../shared/features/reports.ts'
import {getBoard, removeTile, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getGuess, toGuessView, visibleTiles} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onAnswerGate,
  onBoardBuilt,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {isModerator} from '../perm.ts'
import {logModAction} from './mod-audit-log-store.ts'
import {requireNotBanned} from './mod-dashboard.ts'
import {
  customBlockMatch,
  getBlocklist,
  parseBlocklistText,
  saveBlocklist,
} from './reports-blocklist.ts'

export {isCustomBlocked} from './reports-blocklist.ts'

const ID = 'reports'
/** Miss marker the give-up flow (hints feature) appends; not a real guess. */
const GIVE_UP_MISS = '—'
const REPORTS_PER_MINUTE = 10
const MOD_ACTIONS_PER_MINUTE = 30
/** Open report list kept bounded; oldest entries fall off. */
const OPEN_MAX = 300
const OPEN_SHOWN = 40
const LOG_MAX = 100
const LOG_SHOWN = 30
/** Status records hold tile labels (player-written answers): same retention as user data. */
const STATUS_TTL_SECONDS = userDataTtlSeconds
const LABEL_MAX = 80
const KEY_MAX = 200
const BLOCKLIST_TEXT_MAX = 12_000
const FORM_NAME = 'reportsBlocklistForm'
const BLOCKED_MESSAGE =
  'That answer is not allowed on the board. Try something else.'

export const RK = {
  /**
   * hash: `${userId}|${tileKey}` -> JSON {reason, at} (one report per user per tile) and
   * `${userId}|#` -> tiles this user reported on the board. TTL userDataTtlSeconds.
   */
  by: (boardDay: number) => `agora:f:reports:day:${boardDay}:by`,
  /**
   * hash: tileKey -> total reports, `${tileKey}|${reason}` -> reports with that reason,
   * `${tileKey}|q` -> qualified reports (the ones that count toward auto-hide).
   */
  count: (boardDay: number) => `agora:f:reports:day:${boardDay}:count`,
  /** hash: tileKey -> JSON StoredStatus (open tiles have no field). */
  status: (boardDay: number) => `agora:f:reports:day:${boardDay}:status`,
  /** zset: `${boardDay}|${tileKey}` -> epoch ms of the latest report (open reports only). */
  open: 'agora:f:reports:open',
  /** zset: JSON ReportLogEntry -> epoch ms. Capped at LOG_MAX, pruned/expired after userDataTtlSeconds. */
  log: 'agora:f:reports:log',
  /** string NX: guards the one-time auto-hide of a tile. */
  hideLock: (boardDay: number, key: string) =>
    `agora:f:reports:hide:${boardDay}:${key}`,
  /** string counter with TTL: per-minute rate bucket. */
  rate: (kind: 'report' | 'mod', userId: string, minute: number) =>
    `agora:f:reports:rl:${kind}:${userId}:${minute}`,
}

type StoredStatus = {status: ReportStatus; at: number; label: string}

// ------------------------------------------------------------------ helpers

function parseStatus(raw: string | undefined | null): StoredStatus | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredStatus>
    if (
      v.status !== 'open' &&
      v.status !== 'dismissed' &&
      v.status !== 'auto_hidden' &&
      v.status !== 'removed'
    )
      return null
    return {
      status: v.status,
      at: typeof v.at === 'number' ? v.at : 0,
      label: typeof v.label === 'string' ? v.label : '',
    }
  } catch {
    return null
  }
}

async function setStatus(
  boardDay: number,
  key: string,
  s: StoredStatus,
): Promise<void> {
  const k = RK.status(boardDay)
  await redis.hSet(k, {[key]: JSON.stringify(s)})
  await redis.expire(k, STATUS_TTL_SECONDS)
}

async function getStatus(
  boardDay: number,
  key: string,
): Promise<StoredStatus | null> {
  return parseStatus(await redis.hGet(RK.status(boardDay), key))
}

async function overLimit(
  kind: 'report' | 'mod',
  userId: string,
  max: number,
): Promise<boolean> {
  const key = RK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

async function appendLog(e: ReportLogEntry): Promise<void> {
  // Manual actions (by a moderator) also go to the shared mod log.
  if (e.by)
    await logModAction({
      mod: e.by,
      action: e.action,
      target: e.label,
      detail: e.detail,
      source: 'reports',
      at: e.at,
    })
  try {
    await redis.zAdd(RK.log, {member: JSON.stringify(e), score: e.at})
    // Entries carry answer labels and moderator names: keep them no longer than user data.
    await redis.zRemRangeByScore(
      RK.log,
      0,
      Date.now() - userDataTtlSeconds * 1000,
    )
    const n = await redis.zCard(RK.log)
    if (n > LOG_MAX) await redis.zRemRangeByRank(RK.log, 0, n - LOG_MAX - 1)
    await redis.expire(RK.log, userDataTtlSeconds)
  } catch (err) {
    console.error('reports: log append failed', err)
  }
}

function openMember(boardDay: number, key: string): string {
  return `${boardDay}|${key}`
}

function parseOpenMember(m: string): {boardDay: number; key: string} | null {
  const i = m.indexOf('|')
  if (i <= 0) return null
  const boardDay = Number(m.slice(0, i))
  const key = m.slice(i + 1)
  if (!Number.isInteger(boardDay) || !key) return null
  return {boardDay, key}
}

async function finishersOf(postDay: number): Promise<number> {
  try {
    return await redis.zCard(K.leaderboard(postDay))
  } catch {
    return 0
  }
}

function meetsThreshold(qualified: number, finishers: number): boolean {
  return (
    finishers >= AUTO_HIDE_MIN_FINISHERS &&
    qualified >= AUTO_HIDE_MIN_REPORTS &&
    qualified >= Math.ceil(finishers * AUTO_HIDE_MIN_SHARE)
  )
}

/** A real game: at least one tile found or one typed miss (give-up fills misses with '—'). */
function playedRealGame(view: GuessView): boolean {
  return (
    view.tiles.some(t => t.found) ||
    view.misses.some(m => m.trim() !== '' && m !== GIVE_UP_MISS)
  )
}

/** Account at least REPORTER_MIN_ACCOUNT_DAYS old. Unknown (lookup failed) does not qualify. */
async function oldEnoughAccount(userId: string): Promise<boolean> {
  if (!userId.startsWith('t2_')) return false
  try {
    const user = await reddit.getUserById(userId as `t2_${string}`)
    const created = user?.createdAt?.getTime()
    if (created === undefined || !Number.isFinite(created)) return false
    return Date.now() - created >= REPORTER_MIN_ACCOUNT_DAYS * 86_400_000
  } catch (err) {
    console.error('reports: account age lookup failed', err)
    return false
  }
}

async function requireMod(req: FeatureReq): Promise<string> {
  if (!req.userId || !req.username)
    throw new FeatureError(401, 'login_required', 'Log in as a moderator.')
  if (!(await isModerator(req.username)))
    throw new FeatureError(403, 'not_found', 'Moderators only.')
  if (await overLimit('mod', req.userId, MOD_ACTIONS_PER_MINUTE))
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many actions. Wait a minute.',
    )
  return req.username
}

function readAction(body: Record<string, unknown>): {
  boardDay: number
  key: string
} {
  const boardDay = body.boardDay
  const key = body.key
  if (
    typeof boardDay !== 'number' ||
    !Number.isInteger(boardDay) ||
    boardDay < 0 ||
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > KEY_MAX
  )
    throw new FeatureError(400, 'empty', 'Pick a reported tile.')
  return {boardDay, key}
}

// ------------------------------------------------------------------ state extras

onStateExtras(ID, async c => {
  const out: ReportsExtras = {
    canReport: false,
    reportedRanks: [],
    hiddenByReports: 0,
    mod: null,
  }
  const board = c.board
  if (board) {
    const statuses = await redis.hGetAll(RK.status(board.day))
    out.hiddenByReports = Object.values(statuses).filter(
      v => parseStatus(v)?.status === 'auto_hidden',
    ).length
    const tiles = visibleTiles(board)
    if (
      c.userId &&
      c.guess &&
      c.guess.status !== 'playing' &&
      tiles.length > 0
    ) {
      out.canReport = true
      const uid = c.userId
      const mine = await redis.hMGet(
        RK.by(board.day),
        tiles.map(t => `${uid}|${t.key}`),
      )
      mine.forEach((v, i) => {
        if (v) out.reportedRanks.push(i + 1)
      })
    }
  }
  if (c.userId && c.username && (await c.isMod())) {
    const [open, list] = await Promise.all([
      redis.zCard(RK.open),
      getBlocklist(),
    ])
    out.mod = {openReports: open, blocklistSize: list.length}
  }
  return out
})

// ------------------------------------------------------------------ report a tile

registerRoute(ReportsEndpoint.Report, 'POST', async req => {
  const userId = req.userId
  if (!userId)
    throw new FeatureError(401, 'login_required', 'Log in to report a tile.')
  await requireNotBanned(
    req,
    "You can't report tiles in this community's Agora right now.",
  )
  const {rank, label, reason} = req.body
  if (
    typeof rank !== 'number' ||
    !Number.isInteger(rank) ||
    rank < 1 ||
    rank > 50 ||
    typeof label !== 'string' ||
    label.length === 0 ||
    label.length > LABEL_MAX
  )
    throw new FeatureError(400, 'empty', 'Pick a tile to report.')
  if (!isReportReason(reason))
    throw new FeatureError(400, 'empty', 'Pick a reason for the report.')
  if (await overLimit('report', userId, REPORTS_PER_MINUTE))
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many reports at once. Wait a minute.',
    )

  const board = await getBoard(req.postDay - 1)
  if (!board) throw new FeatureError(404, 'no_board', 'This post has no board.')
  const view = toGuessView(board, await getGuess(req.postDay, userId))
  if (view.status === 'playing')
    throw new FeatureError(
      409,
      'closed',
      'Finish your game first, then you can report a tile.',
    )
  const tiles = visibleTiles(board)
  let idx = rank - 1
  if (tiles[idx]?.label !== label) idx = tiles.findIndex(t => t.label === label)
  const tile = idx >= 0 ? tiles[idx] : undefined
  if (!tile)
    throw new FeatureError(
      404,
      'not_found',
      'That tile is no longer on the board.',
    )

  const day = board.day
  const base: ReportRsp = {
    rank: idx + 1,
    label: tile.label,
    hidden: false,
    counted: false,
  }
  const now = Date.now()
  const byKey = RK.by(day)
  const userCountField = `${userId}|#`
  if (await redis.hGet(byKey, `${userId}|${tile.key}`)) return base
  const already = Number((await redis.hGet(byKey, userCountField)) ?? 0)
  if (already >= REPORTS_PER_BOARD)
    throw new FeatureError(
      429,
      'rate_limited',
      `You can report up to ${REPORTS_PER_BOARD} tiles per board. A moderator will review them.`,
    )
  const added = await redis.hSetNX(
    byKey,
    `${userId}|${tile.key}`,
    JSON.stringify({reason, at: now}),
  )
  await redis.expire(byKey, userDataTtlSeconds)
  if (added === 0) return base
  await redis.hIncrBy(byKey, userCountField, 1)

  const countKey = RK.count(day)
  const count = await redis.hIncrBy(countKey, tile.key, 1)
  await redis.hIncrBy(countKey, `${tile.key}|${reason}`, 1)
  const qualifies = playedRealGame(view) && (await oldEnoughAccount(userId))
  const qualified = qualifies
    ? await redis.hIncrBy(countKey, `${tile.key}|q`, 1)
    : Number((await redis.hGet(countKey, `${tile.key}|q`)) ?? 0)
  await redis.expire(countKey, userDataTtlSeconds)
  base.counted = true

  const status = await getStatus(day, tile.key)
  if (status && status.status !== 'open') return base
  await redis.zAdd(RK.open, {member: openMember(day, tile.key), score: now})
  await redis.expire(RK.open, userDataTtlSeconds)
  const openN = await redis.zCard(RK.open)
  if (openN > OPEN_MAX)
    await redis.zRemRangeByRank(RK.open, 0, openN - OPEN_MAX - 1)

  // Seeded (curated) tiles are never hidden automatically: mods review them.
  if (board.seeded) return base
  const finishers = await finishersOf(req.postDay)
  if (!meetsThreshold(qualified, finishers)) return base
  const lock = await redis.set(RK.hideLock(day, tile.key), String(now), {
    nx: true,
    expiration: new Date(now + STATUS_TTL_SECONDS * 1000),
  })
  if (!lock) return {...base, hidden: true}
  await removeTile(day, tile.key)
  await setStatus(day, tile.key, {
    status: 'auto_hidden',
    at: now,
    label: tile.label,
  })
  await redis.zRem(RK.open, [openMember(day, tile.key)])
  await appendLog({
    at: now,
    action: 'auto_hidden',
    boardDay: day,
    label: tile.label,
    by: null,
    detail: `${qualified} qualified of ${count} reports, ${finishers} finishers`,
  })
  return {...base, hidden: true}
})

// ------------------------------------------------------------------ moderator list + actions

registerRoute(ReportsEndpoint.List, 'GET', async req => {
  await requireMod(req)
  const members = await redis.zRange(RK.open, 0, OPEN_SHOWN - 1, {
    by: 'rank',
    reverse: true,
  })
  const boards = new Map<number, StoredBoard | null>()
  const counts = new Map<number, Record<string, string>>()
  const finishers = new Map<number, number>()
  const stale: string[] = []
  const open: ReportItem[] = []
  for (const {member, score} of members) {
    const parsed = parseOpenMember(member)
    if (!parsed) {
      stale.push(member)
      continue
    }
    const {boardDay, key} = parsed
    if (!boards.has(boardDay)) boards.set(boardDay, await getBoard(boardDay))
    const board = boards.get(boardDay) ?? null
    if (!counts.has(boardDay))
      counts.set(boardDay, await redis.hGetAll(RK.count(boardDay)))
    if (!finishers.has(boardDay))
      finishers.set(boardDay, await finishersOf(boardDay + 1))
    const c = counts.get(boardDay) ?? {}
    const status = await getStatus(boardDay, key)
    const tile = board?.tiles.find(t => t.key === key)
    if (!board || !tile || board.removed.includes(key)) {
      // Removed through another flow (mod menu) or the board is gone: close it.
      stale.push(member)
      if (board?.removed.includes(key) && !status)
        await setStatus(boardDay, key, {
          status: 'removed',
          at: Date.now(),
          label: tile?.label ?? key,
        })
      continue
    }
    if (status && status.status !== 'open') {
      stale.push(member)
      continue
    }
    const reasons: Partial<Record<ReportReason, number>> = {}
    for (const r of REPORT_REASONS) {
      const n = Number(c[`${key}|${r}`] ?? 0)
      if (n > 0) reasons[r] = n
    }
    open.push({
      boardDay,
      postDay: boardDay + 1,
      key,
      label: tile.label,
      share: tile.share,
      seeded: board.seeded,
      count: Number(c[key] ?? 0),
      qualified: Number(c[`${key}|q`] ?? 0),
      reasons,
      finishers: finishers.get(boardDay) ?? 0,
      status: 'open',
      lastAt: score,
      onBoard: true,
    })
  }
  if (stale.length > 0) await redis.zRem(RK.open, stale)

  const logRaw = await redis.zRange(RK.log, 0, LOG_SHOWN - 1, {
    by: 'rank',
    reverse: true,
  })
  const log: ReportLogEntry[] = []
  for (const {member} of logRaw) {
    try {
      log.push(JSON.parse(member) as ReportLogEntry)
    } catch {
      // skip malformed entries
    }
  }
  const rsp: ReportsListRsp = {
    open,
    log,
    blocklist: await getBlocklist(),
    thresholds: {
      minReports: AUTO_HIDE_MIN_REPORTS,
      minShare: AUTO_HIDE_MIN_SHARE,
      minFinishers: AUTO_HIDE_MIN_FINISHERS,
    },
  }
  return rsp
})

async function reportedTile(
  boardDay: number,
  key: string,
): Promise<{board: StoredBoard; tile: StoredTile}> {
  const board = await getBoard(boardDay)
  const tile = board?.tiles.find(t => t.key === key)
  if (!board || !tile || board.removed.includes(key)) {
    await redis.zRem(RK.open, [openMember(boardDay, key)])
    throw new FeatureError(
      404,
      'not_found',
      'That tile is already off the board.',
    )
  }
  return {board, tile}
}

registerRoute(ReportsEndpoint.Dismiss, 'POST', async req => {
  const by = await requireMod(req)
  const {boardDay, key} = readAction(req.body)
  const {tile} = await reportedTile(boardDay, key)
  const now = Date.now()
  await setStatus(boardDay, key, {
    status: 'dismissed',
    at: now,
    label: tile.label,
  })
  await redis.zRem(RK.open, [openMember(boardDay, key)])
  await appendLog({
    at: now,
    action: 'dismissed',
    boardDay,
    label: tile.label,
    by,
    detail: null,
  })
  const rsp: ReportActionRsp = {
    ok: true,
    outcome: 'dismissed',
    label: tile.label,
  }
  return rsp
})

registerRoute(ReportsEndpoint.Remove, 'POST', async req => {
  const by = await requireMod(req)
  const {boardDay, key} = readAction(req.body)
  const {tile} = await reportedTile(boardDay, key)
  const now = Date.now()
  await removeTile(boardDay, key)
  await setStatus(boardDay, key, {
    status: 'removed',
    at: now,
    label: tile.label,
  })
  await redis.zRem(RK.open, [openMember(boardDay, key)])
  await appendLog({
    at: now,
    action: 'removed',
    boardDay,
    label: tile.label,
    by,
    detail: null,
  })
  const rsp: ReportActionRsp = {ok: true, outcome: 'removed', label: tile.label}
  return rsp
})

// ------------------------------------------------------------------ custom blocklist

async function storeBlocklist(
  text: string,
  by: string | null,
): Promise<BlocklistRsp> {
  const before = await getBlocklist()
  const {entries, skipped} = parseBlocklistText(text)
  await saveBlocklist(entries)
  const prev = new Set(before)
  const next = new Set(entries)
  const added = entries.filter(e => !prev.has(e)).length
  const removed = before.filter(e => !next.has(e)).length
  await appendLog({
    at: Date.now(),
    action: 'blocklist_saved',
    boardDay: null,
    label: null,
    by,
    // Entries themselves are not logged (they may be slurs); only the change size.
    detail: `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} (+${added} / −${removed})`,
  })
  return {entries, added, removed, skipped: skipped.slice(0, 20)}
}

registerRoute(ReportsEndpoint.Blocklist, 'POST', async req => {
  const by = await requireMod(req)
  const text = req.body.entries
  if (typeof text !== 'string')
    throw new FeatureError(400, 'empty', 'Send the blocklist text.')
  if (text.length > BLOCKLIST_TEXT_MAX)
    throw new FeatureError(400, 'too_long', 'The blocklist text is too long.')
  return storeBlocklist(text, by)
})

function uiToast(text: string, success = false): UiResponse {
  return {showToast: {text, appearance: success ? 'success' : 'neutral'}}
}

registerRoute('internal/f/reports/menu-blocklist', 'POST', async req => {
  if (!(await isModerator(req.username)))
    return uiToast('Only moderators can edit the Agora blocklist.')
  const entries = await getBlocklist()
  const rsp: UiResponse = {
    showForm: {
      name: FORM_NAME,
      form: {
        title: 'Agora: Custom blocklist',
        description: `Extra words or phrases blocked from answers and community prompts, on top of Agora's built-in filter. Whole words only ("ass" does not block "class"); spaced-out letters and look-alike characters are caught. End an entry with * to block every word starting with it. Max ${BLOCKLIST_MAX_ENTRIES} entries of ${BLOCKLIST_ENTRY_MAX} characters.`,
        acceptLabel: 'Save blocklist',
        fields: [
          {
            type: 'paragraph',
            name: 'entries',
            label: `Entries (${entries.length}/${BLOCKLIST_MAX_ENTRIES}): one per line or comma-separated`,
            defaultValue: entries.join('\n'),
            helpText:
              'Saving replaces the whole list. Leave empty to clear it. Tiles on newly built boards that match are hidden automatically.',
          },
        ],
      },
    },
  }
  return rsp
})

registerRoute('internal/f/reports/form-blocklist', 'POST', async req => {
  if (!(await isModerator(req.username)))
    return uiToast('Only moderators can edit the Agora blocklist.')
  const text = typeof req.body.entries === 'string' ? req.body.entries : ''
  if (text.length > BLOCKLIST_TEXT_MAX)
    return uiToast('That list is too long. Remove some entries and try again.')
  const res = await storeBlocklist(text, req.username)
  const skipped = res.skipped.length
    ? ` Skipped ${res.skipped.length} unusable line(s).`
    : ''
  return uiToast(
    `Blocklist saved: ${res.entries.length} entr${res.entries.length === 1 ? 'y' : 'ies'} (+${res.added} / −${res.removed}).${skipped}`,
    res.skipped.length === 0,
  )
})

// ------------------------------------------------------------------ enforcement

onAnswerGate(ID, async c => {
  if (await customBlockMatch(c.clean))
    return {code: 'blocked', message: BLOCKED_MESSAGE}
  return null
})

/**
 * Hides tiles of the board being built that match the custom blocklist (answers given before an
 * entry was added) BEFORE it is saved and published.
 */
onBoardBuilt(ID, async c => {
  const hide: string[] = []
  for (const tile of visibleTiles(c.board)) {
    if (!(await customBlockMatch(tile.label))) continue
    hide.push(tile.key)
    await setStatus(c.day, tile.key, {
      status: 'removed',
      at: c.now,
      label: tile.label,
    })
    await appendLog({
      at: c.now,
      action: 'blocklist_hidden',
      boardDay: c.day,
      label: tile.label,
      by: null,
      detail: 'Matched the custom blocklist before publish',
    })
  }
  return hide
})

/** Safety net after publish (e.g. a board saved by an older build): same check, via removeTile. */
onRollover(ID, async c => {
  const board = c.board
  if (!board || board.tiles.length === 0) return
  for (const tile of visibleTiles(board)) {
    if (!(await customBlockMatch(tile.label))) continue
    await removeTile(board.day, tile.key)
    await setStatus(board.day, tile.key, {
      status: 'removed',
      at: c.now,
      label: tile.label,
    })
    await appendLog({
      at: c.now,
      action: 'blocklist_hidden',
      boardDay: board.day,
      label: tile.label,
      by: null,
      detail: 'Matched the custom blocklist at rollover',
    })
  }
})

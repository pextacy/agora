// Daily rollover: closes day D (builds its board + "your answer" results), opens day D+1 and posts it.
// Safe to run twice concurrently (cron + mod button): a short lock serialises runs, K.rolloverDone(D)
// marks completion, and currentDay only advances (atomically with the done flag) after day D+1 meta exists.
import {redis} from '@devvit/web/server'
import {cleanDisplay, rankOf} from '../cluster/index.ts'
import type {Cluster} from '../cluster/types.ts'
import {getAllAnswers} from '../server/answers.ts'
import {
  buildStoredBoard,
  getBoard,
  getModDecisions,
  type StoredBoard,
  saveBoard,
  withTilesRemoved,
} from '../server/board.ts'
import {limits, userDataTtlSeconds} from '../server/config.ts'
import {
  choosePromptForDay,
  closesAtFor,
  createDailyPost,
  type DayMeta,
  ensureInitialised,
  getCurrentDay,
  getDayMeta,
  minDayMs,
  setDayMeta,
} from '../server/days.ts'
import {
  type RolloverCtx,
  rolloverHookIds,
  runBoardBuilt,
  runBoardConfig,
  runRollover,
  runRolloverGate,
} from '../server/hooks.ts'
import {K} from '../server/keys.ts'
import type {YourAnswerView} from '../shared/api.ts'

export type RolloverResult = {
  rolled: boolean
  fromDay: number
  toDay: number
  seeded: boolean
  postUrl: string | null
  reason?: string
}

const lockTtlMs = 60_000
const hSetChunk = 500
/** Runs of one rollover hook (first run + retries by later scheduler ticks). */
const hookMaxTries = 3
/**
 * Hooks are only started within this window after the run begins, so the run (plus one hook at
 * its own 15 s deadline) ends well inside lockTtlMs. Hooks not started are retried next tick.
 */
const hookBudgetMs = 25_000
const hookProgressTtlSeconds = 14 * 24 * 60 * 60

async function acquireLock(token: string, now: number): Promise<boolean> {
  const res = await redis.set(K.rolloverLock, token, {
    nx: true,
    expiration: new Date(now + lockTtlMs),
  })
  return Boolean(res)
}

async function releaseLock(token: string): Promise<void> {
  try {
    if ((await redis.get(K.rolloverLock)) === token) {
      await redis.del(K.rolloverLock)
    }
  } catch (err) {
    console.error('rollover: failed to release lock', err)
  }
}

async function tryCreatePost(day: number): Promise<string | null> {
  try {
    const {postId, url} = await createDailyPost(day)
    console.log(`rollover: created post ${postId} for day ${day}`)
    return url
  } catch (err) {
    console.error(`rollover: createDailyPost(${day}) failed`, err)
    return null
  }
}

/**
 * Server-side record in K.yourAnswer(D). `status`: seeded = the board was seeded; ranked = the
 * answer's group is in `ranked`; unranked = its group was rejected by mods or dropped by clustering.
 * `key` is the group's cluster key, so later mod tile removals can be applied when it is read.
 */
type StoredYourAnswer = YourAnswerView & {
  status?: 'seeded' | 'ranked' | 'unranked'
  key?: string
}

/** Pure: the "how did my answer do" record for one answer against the closed day's board. */
function yourAnswerRecord(
  raw: string,
  board: StoredBoard,
  ranked: readonly Cluster[],
): StoredYourAnswer {
  const answer = cleanDisplay(raw)
  const none: StoredYourAnswer = {
    answer,
    label: answer,
    rank: null,
    share: 0,
    onBoard: false,
    status: board.seeded ? 'seeded' : 'unranked',
  }
  if (board.seeded) return none
  const hit = rankOf(ranked, raw)
  if (!hit) return none
  const {cluster, index} = hit
  return {
    answer,
    label: cluster.label,
    rank: index + 1,
    share:
      board.total > 0 ? Math.round((cluster.count / board.total) * 100) : 0,
    onBoard: board.tiles.some(t => t.key === cluster.key),
    status: 'ranked',
    key: cluster.key,
  }
}

/**
 * Pure: the client view of a stored record against the live board (mods may have removed tiles
 * since rollover). Null when there is nothing truthful to say: the answer's group was rejected or
 * its tile removed by mods (never echo removed content back as "on the board").
 */
function liveYourAnswer(
  rec: StoredYourAnswer,
  board: StoredBoard | null,
): YourAnswerView | null {
  const status =
    rec.status ??
    (rec.rank !== null
      ? 'ranked'
      : (board?.seeded ?? true)
        ? 'seeded'
        : 'unranked')
  if (status === 'unranked') return null
  const view: YourAnswerView = {
    answer: rec.answer,
    label: rec.label,
    rank: rec.rank,
    share: rec.share,
    onBoard: rec.onBoard,
  }
  if (status === 'seeded' || !board || view.rank === null) return view
  const key =
    rec.key ?? board.tiles.find(t => t.label === rec.label)?.key ?? null
  if (key !== null && board.removed.includes(key)) return null
  if (view.onBoard) {
    const idx = key === null ? -1 : board.tiles.findIndex(t => t.key === key)
    if (idx >= 0) view.rank = idx + 1
  } else {
    // Removed tiles all ranked above any off-board group.
    view.rank = Math.max(1, view.rank - board.removed.length)
  }
  return view
}

async function writeYourAnswers(
  day: number,
  answers: Record<string, string>,
  board: StoredBoard,
  ranked: readonly Cluster[],
): Promise<void> {
  const entries = Object.entries(answers)
  for (let i = 0; i < entries.length; i += hSetChunk) {
    const fields: Record<string, string> = {}
    for (const [userId, raw] of entries.slice(i, i + hSetChunk)) {
      fields[userId] = JSON.stringify(yourAnswerRecord(raw, board, ranked))
    }
    await redis.hSet(K.yourAnswer(day), fields)
  }
}

/** Meta for the day being closed; recreated from the prompt rotation if it is somehow missing. */
async function metaFor(day: number, now: number): Promise<DayMeta> {
  const meta = await getDayMeta(day)
  if (meta) return meta
  console.error(`rollover: meta for day ${day} missing; recreating`)
  const {prompt, promptId} = await choosePromptForDay(day, now)
  const fresh: DayMeta = {
    day,
    prompt,
    promptId,
    postId: null,
    startedAt: now,
    closesAt: now,
  }
  await setDayMeta(fresh)
  return fresh
}

/** Meta for the day being opened; reuses one left by an interrupted run so the queue is not popped twice. */
async function openNextDay(day: number, now: number): Promise<DayMeta> {
  const existing = await getDayMeta(day)
  if (existing) return existing
  const {prompt, promptId} = await choosePromptForDay(day, now)
  const meta: DayMeta = {
    day,
    prompt,
    promptId,
    postId: null,
    startedAt: now,
    closesAt: closesAtFor(now),
  }
  await setDayMeta(meta)
  return meta
}

/** Starts the data-retention clock on user-keyed data of a closed day. Never throws. */
async function expireDayUserData(day: number): Promise<void> {
  for (const key of [
    K.answers(day),
    K.yourAnswer(day),
    K.leaderboard(day),
    K.lbNames(day),
    K.dayClosed(day),
  ]) {
    try {
      await redis.expire(key, userDataTtlSeconds)
    } catch (err) {
      console.error(`rollover: expire ${key} failed`, err)
    }
  }
}

/** Atomically sets currentDay = from + 1 and the done flag, only if currentDay is still `from`. */
async function commitAdvance(from: number): Promise<boolean> {
  let tx: Awaited<ReturnType<typeof redis.watch>> | undefined
  try {
    tx = await redis.watch(K.currentDay)
    if ((await redis.get(K.currentDay)) !== String(from)) {
      await tx.unwatch()
      return false
    }
    await tx.multi()
    await tx.set(K.currentDay, String(from + 1))
    await tx.set(K.rolloverDone(from), String(Date.now()))
    const res = await tx.exec()
    if (Array.isArray(res) && res.length > 0) return true
  } catch (err) {
    console.error('rollover: commit transaction failed; retrying plainly', err)
    try {
      await tx?.discard()
    } catch (discardErr) {
      console.error('rollover: discard failed', discardErr)
    }
  }
  // Fallback (we hold the lock): re-check, then advance before marking done.
  if ((await getCurrentDay()) !== from) return false
  await redis.set(K.currentDay, String(from + 1))
  await redis.set(K.rolloverDone(from), String(Date.now()))
  return true
}

/**
 * Runs the feature rollover hooks for closing `c.fromDay`, recording per-hook progress in
 * K.rolloverHooks so hooks that failed, timed out or never ran (request killed) are retried by
 * later scheduler ticks (see retryRolloverHooks). `only`: ids to run (null = all).
 */
async function runRolloverHooks(
  c: RolloverCtx,
  only: ReadonlySet<string> | null,
): Promise<void> {
  const key = K.rolloverHooks(c.fromDay)
  const track = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn()
    } catch (err) {
      console.error(`rollover: hook progress write failed (${key})`, err)
    }
  }
  await track(async () => {
    await redis.hSet(key, {_started: String(Date.now())})
    await redis.expire(key, hookProgressTtlSeconds)
  })
  await runRollover(c, {
    ...(only ? {only} : {}),
    startBefore: Date.now() + hookBudgetMs,
    onStart: id => track(() => redis.hIncrBy(key, `try:${id}`, 1)),
    onDone: id => track(() => redis.hSet(key, {[`ok:${id}`]: '1'})),
  })
  await track(async () => {
    const h = (await redis.hGetAll(key)) ?? {}
    if (pendingHooks(h).length === 0) {
      await redis.hSet(key, {_complete: String(Date.now())})
    }
  })
}

/** Hook ids that have not succeeded and still have tries left. */
function pendingHooks(progress: Record<string, string>): string[] {
  return rolloverHookIds().filter(
    id =>
      progress[`ok:${id}`] === undefined &&
      Number.parseInt(progress[`try:${id}`] ?? '0', 10) < hookMaxTries,
  )
}

/**
 * Re-runs rollover hooks of the last closed day that failed or never ran. Only days whose
 * hooks were started under this tracking are considered (older days have no progress hash).
 */
async function retryRolloverHooks(day: number, now: number): Promise<void> {
  if (day < 1) return
  const key = K.rolloverHooks(day)
  const progress = (await redis.hGetAll(key)) ?? {}
  if (progress._started === undefined || progress._complete !== undefined) {
    return
  }
  const pending = pendingHooks(progress)
  if (pending.length === 0) {
    await redis.hSet(key, {_complete: String(now)})
    return
  }
  const board = await getBoard(day)
  if (!board) return
  console.log(`rollover: retrying hooks for day ${day}: ${pending.join(', ')}`)
  const answers = await getAllAnswers(day)
  let ranked: Cluster[] = []
  if (!board.seeded) {
    const meta = await getDayMeta(day)
    const config = await runBoardConfig({
      boardSize: limits.boardSize,
      minAnswersForRealBoard: limits.minAnswersForRealBoard,
      minClusterCount: limits.minClusterCount,
    })
    ranked = buildStoredBoard({
      day,
      prompt: meta?.prompt ?? board.prompt,
      promptId: meta?.promptId ?? '',
      answers: Object.values(answers),
      decisions: await getModDecisions(day),
      config,
    }).ranked
  }
  const newPostId = (await getDayMeta(day + 1))?.postId ?? null
  await runRolloverHooks(
    {fromDay: day, toDay: day + 1, board, ranked, answers, newPostId, now},
    new Set(pending),
  )
}

async function firstRun(now: number): Promise<RolloverResult> {
  const {day} = await ensureInitialised(now)
  console.log(`rollover: initialised, current day ${day}`)
  const meta = await getDayMeta(day)
  const postUrl = meta && !meta.postId ? await tryCreatePost(day) : null
  return {
    rolled: false,
    fromDay: 0,
    toDay: day,
    seeded: true,
    postUrl,
    reason: 'initialised',
  }
}

async function closeDay(
  from: number,
  now: number,
  force: boolean,
): Promise<RolloverResult> {
  const to = from + 1
  const skip = (reason: string): RolloverResult => {
    console.log(`rollover: day ${from} skipped (${reason})`)
    return {
      rolled: false,
      fromDay: from,
      toDay: from,
      seeded: false,
      postUrl: null,
      reason,
    }
  }
  if (await redis.exists(K.rolloverDone(from))) return skip('already_done')
  // Feature gates (game pause) may hold a scheduled rollover; mods can still force one.
  const held = force ? null : await runRolloverGate({day: from, now})
  if (held) return skip(held)

  const existing = await getDayMeta(from)
  // A scheduled rollover never closes a day younger than minDayMs (e.g. installed at 23:55 UTC);
  // that day runs until the following rollover instead. Mods can still force it.
  if (!force && existing && now - existing.startedAt < minDayMs) {
    const closesAt = closesAtFor(existing.startedAt)
    if (existing.closesAt !== closesAt) {
      await redis.hSet(K.dayMeta(from), {closesAt: String(closesAt)})
    }
    return skip('too_early')
  }

  console.log(`rollover: closing day ${from}`)
  const meta = existing ?? (await metaFor(from, now))
  // Close answers before the snapshot: submitAnswer watches this flag, so no answer can be
  // accepted after it and then be missing from the board.
  await redis.set(K.dayClosed(from), String(now))
  const answers = await getAllAnswers(from)
  const decisions = await getModDecisions(from)
  const config = await runBoardConfig({
    boardSize: limits.boardSize,
    minAnswersForRealBoard: limits.minAnswersForRealBoard,
    minClusterCount: limits.minClusterCount,
  })
  const built = buildStoredBoard({
    day: from,
    prompt: meta.prompt,
    promptId: meta.promptId,
    answers: Object.values(answers),
    decisions,
    config,
  })
  const ranked = built.ranked
  // Safety filters (custom blocklist...) hide tiles before anything is published.
  const hide = await runBoardBuilt({
    day: from,
    board: built.board,
    ranked,
    now,
  })
  const board =
    hide.length > 0 ? withTilesRemoved(built.board, hide) : built.board
  if (hide.length > 0) {
    console.log(
      `rollover: board ${from}: ${hide.length} tile(s) hidden before publish`,
    )
  }
  await saveBoard(board)
  console.log(
    `rollover: board ${from} saved (${board.tiles.length} tiles, ${Object.keys(answers).length} answers, seeded=${board.seeded})`,
  )
  await writeYourAnswers(from, answers, board, ranked)

  const next = await openNextDay(to, now)
  console.log(`rollover: day ${to} prompt "${next.prompt}"`)
  if (!(await commitAdvance(from))) return skip('day_changed')
  console.log(`rollover: current day is now ${to}`)
  await expireDayUserData(from)

  const postUrl = next.postId ? null : await tryCreatePost(to)
  const newPostId = next.postId ?? (await getDayMeta(to))?.postId ?? null
  await runRolloverHooks(
    {fromDay: from, toDay: to, board, ranked, answers, newPostId, now},
    null,
  )
  return {rolled: true, fromDay: from, toDay: to, seeded: board.seeded, postUrl}
}

export async function rollover(
  now: number,
  opts: {force: boolean},
): Promise<RolloverResult> {
  const token = `${now}:${opts.force ? 'mod' : 'cron'}:${Math.floor(performance.now() * 1000)}`
  if (!(await acquireLock(token, now))) {
    console.log('rollover: another rollover is running')
    const day = await getCurrentDay()
    return {
      rolled: false,
      fromDay: day,
      toDay: day,
      seeded: false,
      postUrl: null,
      reason: 'locked',
    }
  }
  try {
    const current = await getCurrentDay()
    if (current === 0) return await firstRun(now)
    const res = await closeDay(current, now, opts.force)
    // Closing the day comes first; on ticks that did not roll, finish hooks of the last
    // rollover that failed or never ran.
    if (!res.rolled) {
      try {
        await retryRolloverHooks(current - 1, now)
      } catch (err) {
        console.error(`rollover: hook retry for day ${current - 1} failed`, err)
      }
    }
    return res
  } finally {
    await releaseLock(token)
  }
}

export async function getYourAnswer(
  day: number,
  userId: string,
): Promise<YourAnswerView | null> {
  const raw = await redis.hGet(K.yourAnswer(day), userId)
  if (!raw) return null
  let rec: StoredYourAnswer
  try {
    rec = JSON.parse(raw) as StoredYourAnswer
  } catch (err) {
    console.error('rollover: bad yourAnswer JSON', err)
    return null
  }
  return liveYourAnswer(rec, await getBoard(day))
}

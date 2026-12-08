// Feature "daily-quests": three quests a day (one easy, one medium, one hard) picked
// deterministically per game day from a pool of 12 (src/shared/features/daily-quests.ts).
// Progress is evaluated server-side only, from the stored guess view in the guess / finish /
// state hooks and from the answer hook; the client never reports progress. Completions are
// recorded once per quest with HSETNX, so totals can never be double-counted by racing tabs.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  DailyQuestsEndpoint,
  type DailyQuestsExtras,
  type DailyQuestsHistoryRsp,
  type DailyQuestsTodayRsp,
  isQuestId,
  pickQuests,
  QUEST_HISTORY_DAYS,
  QUESTS_PER_DAY,
  type QuestDayRecord,
  type QuestDef,
  type QuestId,
  type QuestView,
} from '../../shared/features/daily-quests.ts'
import {getBoard} from '../board.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {getCurrentDay} from '../days.ts'
import {getGuess, toGuessView} from '../guess.ts'
import {
  FeatureError,
  onAnswerAccepted,
  onFinish,
  onGuessExtras,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {requireUser} from './util.ts'

const ID = 'daily-quests'
/** Quest reads allowed per user per minute (history panel + post-answer refresh). */
const READS_PER_MINUTE = 30
/** Per-day counters older than this many days are pruned from the stats hash. */
const KEEP_DAYS = 60

export const QK = {
  /** hash: questId -> completion epoch ms, for a player on game day `day`. TTL userDataTtlSeconds. */
  done: (day: number, userId: string) =>
    `agora:f:daily-quests:done:${day}:${userId}`,
  /**
   * hash: total, perfect (counters) and d:<day> -> quests completed that day. TTL
   * userDataTtlSeconds, refreshed on every completion.
   */
  stats: (userId: string) => `agora:f:daily-quests:stats:${userId}`,
  /** string counter with TTL: per-minute read bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:daily-quests:rl:${userId}:${minute}`,
}

// ------------------------------------------------------------------ pure evaluation

export type QuestProgress = {have: number; need: number}

/** Number of visible tiles on the board (falls back to the configured board size). */
function tileCount(view: GuessView | null): number {
  const n = view?.tiles.length ?? 0
  return n > 0 ? n : limits.boardSize
}

/** First rank of the "bottom half" of a board of `n` tiles (#5 on an 8-tile board). */
export function bottomFrom(n: number): number {
  return Math.floor(Math.max(1, n) / 2) + 1
}

/** Longest run of consecutive hits in a guess history. */
export function longestHitRun(history: readonly ('hit' | 'miss')[]): number {
  let best = 0
  let run = 0
  for (const x of history) {
    run = x === 'hit' ? run + 1 : 0
    if (run > best) best = run
  }
  return best
}

/** True when a hit landed while the player had exactly one strike left. */
export function hadClutchHit(
  history: readonly ('hit' | 'miss')[],
  strikesMax: number,
): boolean {
  let misses = 0
  for (const x of history) {
    if (x === 'miss') misses++
    else if (misses === strikesMax - 1) return true
  }
  return false
}

const foundRank = (view: GuessView, rank: number) =>
  view.tiles.some(t => t.rank === rank && t.found)

/**
 * Progress of quest `id` from a guess view alone (null view = not started). The 'answer'
 * quest is event-based and always reports 0 here; its completion comes from the answer hook.
 */
export function evaluateQuest(
  id: QuestId,
  view: GuessView | null,
): QuestProgress {
  const n = tileCount(view)
  const over = !!view && view.status !== 'playing'
  const found = view ? view.tiles.filter(t => t.found) : []
  const bool = (ok: boolean): QuestProgress => ({have: ok ? 1 : 0, need: 1})
  switch (id) {
    case 'finish':
      return bool(over)
    case 'answer':
      return bool(false)
    case 'top1':
      return bool(!!view && foundRank(view, 1))
    case 'first-hit':
      return bool(view?.history[0] === 'hit')
    case 'find5': {
      const need = Math.min(5, n)
      return {have: Math.min(found.length, need), need}
    }
    case 'last':
      return bool(!!view && foundRank(view, n))
    case 'streak3': {
      const need = Math.min(3, n)
      return {have: Math.min(longestHitRun(view?.history ?? []), need), need}
    }
    case 'bottom-pair': {
      const from = bottomFrom(n)
      const need = Math.min(2, n - from + 1)
      const have = found.filter(t => t.rank >= from).length
      return {have: Math.min(have, need), need}
    }
    case 'flawless':
      return bool(
        over &&
          !!view &&
          view.strikes === 0 &&
          !view.history.includes('miss') &&
          view.history.length > 0,
      )
    case 'clear':
      return bool(view?.status === 'won')
    case 'top3': {
      const need = Math.min(3, n)
      let have = 0
      for (let r = 1; r <= need; r++) if (view && foundRank(view, r)) have++
      return {have, need}
    }
    case 'clutch':
      return bool(
        !!view && hadClutchHit(view.history, Math.max(1, view.strikesMax)),
      )
  }
}

/** Player-facing title of a quest (uses the board's tile count for rank-based goals). */
export function questTitle(id: QuestId, view: GuessView | null): string {
  const n = tileCount(view)
  const {need} = evaluateQuest(id, view)
  switch (id) {
    case 'finish':
      return "Finish today's game"
    case 'answer':
      return "Answer tomorrow's prompt"
    case 'top1':
      return 'Find the #1 answer'
    case 'first-hit':
      return 'Make your first guess a hit'
    case 'find5':
      return `Find ${need} or more answers`
    case 'last':
      return `Find the #${n} answer`
    case 'streak3':
      return `Find ${need} answers in a row`
    case 'bottom-pair': {
      const from = bottomFrom(n)
      const range = from === n ? `#${n}` : `#${from}–#${n}`
      return need === 1
        ? `Find the ${range} answer`
        : `Find ${need} answers ranked ${range}`
    }
    case 'flawless':
      return 'Finish without a single miss'
    case 'clear':
      return 'Clear the whole board'
    case 'top3':
      return need === 1 ? 'Find the #1 answer' : `Find the top ${need} answers`
    case 'clutch':
      return 'Find an answer on your last strike'
  }
}

/** Quest ids the view (plus `answered`) completes that are not yet in `done`. */
export function newlyCompleted(
  quests: readonly QuestDef[],
  view: GuessView | null,
  done: Readonly<Partial<Record<QuestId, number>>>,
  answered = false,
): QuestId[] {
  const out: QuestId[] = []
  for (const q of quests) {
    if (done[q.id] !== undefined) continue
    if (q.id === 'answer') {
      if (answered) out.push(q.id)
      continue
    }
    const p = evaluateQuest(q.id, view)
    if (p.have >= p.need) out.push(q.id)
  }
  return out
}

export function buildExtras(
  day: number,
  view: GuessView | null,
  done: Readonly<Partial<Record<QuestId, number>>>,
  justCompleted: readonly QuestId[] = [],
): DailyQuestsExtras {
  const quests: QuestView[] = pickQuests(day).map(q => {
    const at = done[q.id]
    const p = evaluateQuest(q.id, view)
    const isDone = at !== undefined
    return {
      id: q.id,
      tier: q.tier,
      icon: q.icon,
      title: questTitle(q.id, view),
      have: isDone ? p.need : Math.min(p.have, p.need),
      need: p.need,
      done: isDone,
      doneAt: isDone ? at : null,
    }
  })
  return {
    day,
    quests,
    completed: quests.filter(q => q.done).length,
    total: quests.length,
    justCompleted: [...justCompleted],
  }
}

/** Consecutive perfect days ending at `today` (or at yesterday when today is not perfect yet). */
export function perfectRunOf(
  counts: ReadonlyMap<number, number>,
  today: number,
): number {
  const perfect = (d: number) => (counts.get(d) ?? 0) >= QUESTS_PER_DAY
  let d = perfect(today) ? today : today - 1
  let run = 0
  while (d >= 1 && perfect(d)) {
    run++
    d--
  }
  return run
}

// ------------------------------------------------------------------ storage

function parseDone(
  raw: Record<string, string> | undefined | null,
): Partial<Record<QuestId, number>> {
  const out: Partial<Record<QuestId, number>> = {}
  for (const [k, v] of Object.entries(raw ?? {})) {
    const n = Number(v)
    if (isQuestId(k) && Number.isFinite(n)) out[k] = n
  }
  return out
}

async function readDone(
  day: number,
  userId: string,
): Promise<Partial<Record<QuestId, number>>> {
  return parseDone(await redis.hGetAll(QK.done(day, userId)))
}

async function expireSafe(key: string): Promise<void> {
  try {
    await redis.expire(key, userDataTtlSeconds)
  } catch (err) {
    console.error(`daily-quests: expire ${key} failed`, err)
  }
}

/** Drops d:<day> counters older than KEEP_DAYS. Never throws. */
async function prune(userId: string, day: number): Promise<void> {
  try {
    const key = QK.stats(userId)
    const all = await redis.hGetAll(key)
    const old = Object.keys(all ?? {}).filter(f => {
      if (!f.startsWith('d:')) return false
      const d = Number(f.slice(2))
      return !Number.isFinite(d) || d < day - KEEP_DAYS
    })
    if (old.length > 0) await redis.hDel(key, old)
  } catch (err) {
    console.error('daily-quests: prune failed', err)
  }
}

/**
 * Records `ids` as completed on `day`. Each quest is claimed with HSETNX, so only the first
 * writer bumps the counters (no double counting across racing requests). Returns the ids this
 * call actually completed and the resulting completion map.
 */
async function complete(
  day: number,
  userId: string,
  ids: readonly QuestId[],
  done: Partial<Record<QuestId, number>>,
  now: number,
): Promise<QuestId[]> {
  if (ids.length === 0) return []
  const key = QK.done(day, userId)
  const statsKey = QK.stats(userId)
  const won: QuestId[] = []
  for (const id of ids) {
    const claimed = await redis.hSetNX(key, id, String(now))
    if (claimed !== 1) {
      // Another request got there first: reflect its write.
      const at = Number(await redis.hGet(key, id))
      done[id] = Number.isFinite(at) ? at : now
      continue
    }
    done[id] = now
    won.push(id)
    await redis.hIncrBy(statsKey, 'total', 1)
    const count = await redis.hIncrBy(statsKey, `d:${day}`, 1)
    if (count === QUESTS_PER_DAY) await redis.hIncrBy(statsKey, 'perfect', 1)
    if (count === 1) await prune(userId, day)
  }
  await expireSafe(key)
  if (won.length > 0) await expireSafe(statsKey)
  return won
}

/** Evaluates today's quests against `view`, records new completions, returns the extras. */
async function progress(
  day: number,
  userId: string,
  view: GuessView | null,
  answered = false,
): Promise<DailyQuestsExtras> {
  const done = await readDone(day, userId)
  const fresh = newlyCompleted(pickQuests(day), view, done, answered)
  const won = await complete(day, userId, fresh, done, Date.now())
  return buildExtras(day, view, done, won)
}

async function todayView(
  day: number,
  userId: string,
): Promise<GuessView | null> {
  const board = await getBoard(day - 1)
  if (!board) return null
  return toGuessView(board, await getGuess(day, userId))
}

// ------------------------------------------------------------------ routes

async function rateLimit(userId: string, now: number): Promise<void> {
  const key = QK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > READS_PER_MINUTE) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

/** Today's quests for `userId` (read-only; completions come from the game hooks). */
async function today(
  day: number,
  userId: string,
): Promise<DailyQuestsExtras | null> {
  if (day < 1) return null
  const [view, done] = await Promise.all([
    todayView(day, userId),
    readDone(day, userId),
  ])
  return buildExtras(day, view, done)
}

registerRoute(DailyQuestsEndpoint.Today, 'GET', async req => {
  const userId = requireUser(req, 'see your quests')
  await rateLimit(userId, Date.now())
  const rsp: DailyQuestsTodayRsp = {today: await today(req.currentDay, userId)}
  return rsp
})

registerRoute(DailyQuestsEndpoint.History, 'GET', async req => {
  const userId = requireUser(req, 'see your quests')
  await rateLimit(userId, Date.now())
  const day = req.currentDay
  const [todayX, stats] = await Promise.all([
    today(day, userId),
    redis.hGetAll(QK.stats(userId)),
  ])
  const counts = new Map<number, number>()
  for (const [f, v] of Object.entries(stats ?? {})) {
    if (!f.startsWith('d:')) continue
    const d = Number(f.slice(2))
    const n = Number(v)
    if (Number.isInteger(d) && d >= 1 && Number.isFinite(n) && n > 0) {
      counts.set(d, Math.min(QUESTS_PER_DAY, n))
    }
  }
  const num = (v: string | undefined) => {
    const n = Number(v ?? 0)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const recent: QuestDayRecord[] = []
  for (let d = day; d >= 1 && recent.length < QUEST_HISTORY_DAYS; d--) {
    recent.push({day: d, completed: counts.get(d) ?? 0})
  }
  const rsp: DailyQuestsHistoryRsp = {
    today: todayX,
    totalCompleted: num(stats?.total),
    perfectDays: num(stats?.perfect),
    activeDays: counts.size,
    perfectRun: perfectRunOf(counts, day),
    recent,
  }
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  // Quests belong to the live day; older posts show nothing (the hub panel still works).
  if (c.postDay !== c.currentDay || c.currentDay < 1) return undefined
  if (!c.userId) return buildExtras(c.currentDay, null, {})
  // Catch-up: completions a timed-out hook missed (or an answer given before this feature
  // shipped) are recorded here; normally a no-op.
  const day = c.currentDay
  const wantsAnswer = pickQuests(day).some(q => q.id === 'answer')
  const mine = wantsAnswer ? await redis.hGet(K.answers(day), c.userId) : null
  const answered = typeof mine === 'string' && mine !== ''
  return progress(day, c.userId, c.guess, answered)
})

onGuessExtras(ID, async c => {
  if (c.postDay !== c.currentDay) return undefined
  return progress(c.postDay, c.userId, c.view)
})

// Runs before the guess hook on the finishing guess and wins the extras slot, so it carries the
// full payload (including completions from that last guess).
onFinish(ID, async c => {
  if (c.postDay !== c.currentDay) return undefined
  return progress(c.postDay, c.userId, c.view)
})

onAnswerAccepted(ID, async c => {
  const current = await getCurrentDay()
  if (c.postDay !== current) return
  if (!pickQuests(current).some(q => q.id === 'answer')) return
  const done = await readDone(current, c.userId)
  if (done.answer !== undefined) return
  await complete(current, c.userId, ['answer'], done, Date.now())
})

// Feature "predict": after answering today's question a player predicts which answer will be
// #1 on the board built from today's answers. At rollover (onRollover) a snapshot of the built
// board is stored and a scheduler job ('predict-resolve') scores predictions in batches with the same cluster matching guesses use (matchGuess on the tiles,
// rankOf on all ranked clusters for answers that missed the board). The next day's post shows
// the player's result and community stats. Predictions are only ever shown to their author;
// shared stats only name board labels (already public and mod-removable).
import {redis, scheduler} from '@devvit/web/server'
import {answerKey, matchGuess, rankOf} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  PREDICT_MAX_LENGTH,
  PredictEndpoint,
  type PredictExtras,
  type PredictOpenView,
  type PredictOutcome,
  type PredictResultView,
  type PredictSubmitRsp,
} from '../../shared/features/predict.ts'
import {getAllAnswers, getMyAnswer} from '../answers.ts'
import {
  getBoard,
  getModDecisions,
  previewClusters,
  type StoredBoard,
} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {getCurrentDay, getDayMeta} from '../days.ts'
import {
  FeatureError,
  type FeatureReq,
  onRollover,
  onStateExtras,
  registerRoute,
  type StateCtx,
} from '../hooks.ts'
import {K} from '../keys.ts'
import {filterAnswer} from '../moderation.ts'
import {requireNotBanned} from './mod-dashboard.ts'

const ID = 'predict'
/** Submit attempts allowed per user per minute. */
const SUBMITS_PER_MINUTE = 6
/** Scheduler task (predict.devvit.json) that scores a day's predictions in batches. */
const JOB_NAME = 'predict-resolve'
/** Predictions read per hScan call (scored concurrently). */
const SCAN_COUNT = 200
/** Work per job run before re-queueing (requests are capped at 30 s). */
const JOB_BUDGET_MS = 15_000
/** Lock held by a job run (longer than one run). */
const LOCK_SECONDS = 60
/** State requests restart a stalled job chain at most this often. */
const KICK_SECONDS = 180
/** The job only rebuilds a missing plan once the board has been live this long. */
const REBUILD_AFTER_MS = 10 * 60 * 1000

const PK = {
  /** hash: userId -> JSON StoredPrediction for the prompt of `day`. TTL userDataTtlSeconds. */
  predictions: (day: number) => `agora:f:predict:day:${day}:preds`,
  /** hash: userId -> JSON StoredResult once `day` was scored. TTL userDataTtlSeconds. */
  results: (day: number) => `agora:f:predict:day:${day}:results`,
  /** string: JSON StoredSummary; its presence means `day` was scored. TTL userDataTtlSeconds. */
  summary: (day: number) => `agora:f:predict:day:${day}:summary`,
  /** string: short lock while a job run scores `day`. */
  lock: (day: number) => `agora:f:predict:day:${day}:lock`,
  /** string: JSON StoredPlan written at rollover; deleted once scored. */
  plan: (day: number) => `agora:f:predict:day:${day}:plan`,
  /** hash: cursor, at, predictors, oracles, onBoard, t:<rank>:<tileKey> -> count. */
  progress: (day: number) => `agora:f:predict:day:${day}:progress`,
  /** string with TTL: throttles state-request nudges of a stalled job. */
  kick: (day: number) => `agora:f:predict:day:${day}:kick`,
  /** hash: fields made, oracles, onBoard (lifetime record). TTL userDataTtlSeconds, refreshed on write. */
  lifetime: (userId: string) => `agora:f:predict:user:${userId}`,
  /** string counter with TTL: per-minute submit bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:predict:rl:${userId}:${minute}`,
}

type StoredPrediction = {text: string; at: number}
type StoredResult = {
  text: string
  outcome: PredictOutcome
  /** 1-based rank among all clusters (board rank for board answers); null if unmatched. */
  rank: number | null
}
type StoredSummary = {
  day: number
  seeded: boolean
  predictors: number
  oracles: number
  onBoard: number
  /** Board tile key most often predicted, with its board rank and number of predictors. */
  mostKey: string | null
  mostRank: number | null
  mostCount: number
  at: number
}

// ------------------------------------------------------------------ helpers

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as unknown
    return v && typeof v === 'object' ? (v as T) : null
  } catch (err) {
    console.error('predict: bad JSON in redis', err)
    return null
  }
}

function parsePrediction(
  raw: string | null | undefined,
): StoredPrediction | null {
  const v = parseJson<Partial<StoredPrediction>>(raw)
  if (!v || typeof v.text !== 'string' || v.text.length === 0) return null
  return {text: v.text, at: typeof v.at === 'number' ? v.at : 0}
}

const OUTCOMES: readonly PredictOutcome[] = [
  'oracle',
  'top',
  'off',
  'miss',
  'void',
]

function parseResult(raw: string | null | undefined): StoredResult | null {
  const v = parseJson<Partial<StoredResult>>(raw)
  if (!v || typeof v.text !== 'string') return null
  if (!OUTCOMES.includes(v.outcome as PredictOutcome)) return null
  return {
    text: v.text,
    outcome: v.outcome as PredictOutcome,
    rank: typeof v.rank === 'number' ? v.rank : null,
  }
}

function parseSummary(raw: string | null | undefined): StoredSummary | null {
  const v = parseJson<Partial<StoredSummary>>(raw)
  if (!v || typeof v.predictors !== 'number') return null
  return {
    day: typeof v.day === 'number' ? v.day : 0,
    seeded: v.seeded === true,
    predictors: v.predictors,
    oracles: typeof v.oracles === 'number' ? v.oracles : 0,
    onBoard: typeof v.onBoard === 'number' ? v.onBoard : 0,
    mostKey: typeof v.mostKey === 'string' ? v.mostKey : null,
    mostRank: typeof v.mostRank === 'number' ? v.mostRank : null,
    mostCount: typeof v.mostCount === 'number' ? v.mostCount : 0,
    at: typeof v.at === 'number' ? v.at : 0,
  }
}

function pct(n: number, of: number): number {
  return of > 0 ? Math.round((n / of) * 100) : 0
}

async function isDayClosed(day: number): Promise<boolean> {
  return (await redis.exists(K.dayClosed(day))) > 0
}

/** A cluster reduced to what matching needs (key + normalised aliases). */
type PlanCluster = {key: string; aliases: string[]}

/**
 * Snapshot taken at rollover that scoring jobs work from: the board's tiles as built (before
 * any later mod removal, so ranks never shift) and the ranked clusters for "off the board"
 * ranks. Bounded: MAX_PLAN_CLUSTERS clusters x MAX_PLAN_ALIASES aliases.
 */
type StoredPlan = {
  day: number
  seeded: boolean
  tiles: PlanCluster[]
  ranked: PlanCluster[]
}

/** Ranked clusters kept for "off the board" ranks; predictions past this score as 'miss'. */
const MAX_PLAN_CLUSTERS = 400
const MAX_PLAN_ALIASES = 12

function aliasesOfCluster(c: Cluster): string[] {
  const variants = Object.entries(c.variants)
    .filter(([k]) => k.length > 0 && k !== c.key)
    .sort((x, y) => y[1] - x[1])
    .map(([k]) => k)
  return [c.key, ...variants].slice(0, MAX_PLAN_ALIASES)
}

function planCluster(key: string, aliases: readonly string[]): PlanCluster {
  const list = [key, ...aliases.filter(a => a && a !== key)]
  return {key, aliases: list.slice(0, MAX_PLAN_ALIASES)}
}

function makePlan(
  board: Pick<StoredBoard, 'day' | 'seeded'>,
  tiles: PlanCluster[],
  ranked: readonly Cluster[],
): StoredPlan {
  return {
    day: board.day,
    seeded: board.seeded,
    tiles,
    ranked: board.seeded
      ? []
      : ranked
          .slice(0, MAX_PLAN_CLUSTERS)
          .map(c => planCluster(c.key, aliasesOfCluster(c))),
  }
}

function parsePlan(raw: string | null | undefined): StoredPlan | null {
  const v = parseJson<Partial<StoredPlan>>(raw)
  if (!v || typeof v.day !== 'number') return null
  const list = (x: unknown): PlanCluster[] =>
    Array.isArray(x)
      ? x.filter(
          (c): c is PlanCluster =>
            !!c &&
            typeof (c as PlanCluster).key === 'string' &&
            Array.isArray((c as PlanCluster).aliases),
        )
      : []
  return {
    day: v.day,
    seeded: v.seeded === true,
    tiles: list(v.tiles),
    ranked: list(v.ranked),
  }
}

/** Rebuilds Cluster objects for rankOf (counts are irrelevant to matching). */
function toClusters(list: readonly PlanCluster[]): Cluster[] {
  return list.map(c => ({
    key: c.key,
    label: c.key,
    count: 1,
    variants: Object.fromEntries(c.aliases.map(a => [a, 1])),
  }))
}

/**
 * Scores one prediction. `tiles` are the board's tiles as built (rank = index + 1);
 * `ranked` are the ranked clusters (tiles first). A ranked hit is resolved by cluster key,
 * never by index, so the tile list and the ranking can never be misaligned.
 */
export function scorePrediction(
  text: string,
  plan: {seeded: boolean; tiles: readonly PlanCluster[]},
  ranked: readonly Cluster[],
): {outcome: PredictOutcome; rank: number | null; tileKey: string | null} {
  if (plan.seeded) return {outcome: 'void', rank: null, tileKey: null}
  if (!answerKey(text)) return {outcome: 'miss', rank: null, tileKey: null}
  let index = matchGuess(text, plan.tiles)
  if (index < 0) {
    const hit = ranked.length > 0 ? rankOf(ranked, text) : null
    if (!hit) return {outcome: 'miss', rank: null, tileKey: null}
    index = plan.tiles.findIndex(t => t.key === hit.cluster.key)
    if (index < 0) return {outcome: 'off', rank: hit.index + 1, tileKey: null}
  }
  const tile = plan.tiles[index]
  if (!tile) return {outcome: 'miss', rank: null, tileKey: null}
  return {
    outcome: index === 0 ? 'oracle' : 'top',
    rank: index + 1,
    tileKey: tile.key,
  }
}

// ------------------------------------------------------------------ resolution
//
// Never done inside a player request. The rollover hook stores a plan and starts a
// scheduler job; the job scores predictions in hScan batches under a time budget and
// re-queues itself (daisy chain) until done, then writes the summary. State requests only
// nudge a stalled chain (at most once per KICK_SECONDS) and show "results pending".

async function savePlan(plan: StoredPlan): Promise<void> {
  await redis.set(PK.plan(plan.day), JSON.stringify(plan), {
    expiration: new Date(Date.now() + userDataTtlSeconds * 1000),
  })
}

async function startJob(day: number): Promise<void> {
  try {
    await scheduler.runJob({name: JOB_NAME, runAt: new Date(), data: {day}})
  } catch (err) {
    console.error(`predict: scheduling day ${day} failed`, err)
  }
}

/**
 * Fallback when the rollover hook never stored a plan: rebuild it from the stored board and
 * the day's answers. Only from the background job, and only once the board has been live
 * long enough that the hook (or its retried rollover) had its chance.
 */
async function rebuildPlan(day: number): Promise<StoredPlan | null> {
  const board = await getBoard(day)
  if (!board) return null
  const meta = await getDayMeta(day + 1)
  if (meta && Date.now() - meta.startedAt < REBUILD_AFTER_MS) return null
  if (board.seeded) return makePlan(board, [], [])
  const [answers, decisions] = await Promise.all([
    getAllAnswers(day),
    getModDecisions(day),
  ])
  const clusters = previewClusters(Object.values(answers), decisions)
  // Restore the built tile order, including tiles a moderator removed since.
  const onBoard = new Set([...board.tiles.map(t => t.key), ...board.removed])
  const byKey = new Map(board.tiles.map(t => [t.key, t]))
  const tiles: PlanCluster[] = []
  for (const c of clusters) {
    if (!onBoard.has(c.key)) continue
    const t = byKey.get(c.key)
    tiles.push(planCluster(c.key, t ? t.aliases : aliasesOfCluster(c)))
    onBoard.delete(c.key)
  }
  for (const t of board.tiles)
    if (onBoard.has(t.key)) tiles.push(planCluster(t.key, t.aliases))
  return makePlan(board, tiles, clusters)
}

type Tally = {
  predictors: number
  oracles: number
  onBoard: number
  /** tileKey -> count, rank */
  tiles: Map<string, {rank: number; count: number}>
}

/** Scores one hScan batch; counters only move for results written now (idempotent). */
async function scoreBatch(
  plan: StoredPlan,
  ranked: readonly Cluster[],
  batch: readonly {field: string; value: string}[],
): Promise<Tally> {
  const t: Tally = {predictors: 0, oracles: 0, onBoard: 0, tiles: new Map()}
  const day = plan.day
  await Promise.all(
    batch.map(async ({field: userId, value}) => {
      const p = parsePrediction(value)
      if (!p) return
      const s = scorePrediction(p.text, plan, ranked)
      const result: StoredResult = {
        text: p.text,
        outcome: s.outcome,
        rank: s.rank,
      }
      const added = await redis.hSetNX(
        PK.results(day),
        userId,
        JSON.stringify(result),
      )
      if (added === 0) return
      t.predictors++
      if (s.outcome === 'oracle') t.oracles++
      if (s.outcome === 'oracle' || s.outcome === 'top') t.onBoard++
      if (s.tileKey && s.rank !== null) {
        const e = t.tiles.get(s.tileKey) ?? {rank: s.rank, count: 0}
        e.count++
        t.tiles.set(s.tileKey, e)
      }
      if (s.outcome === 'void') return
      const lk = PK.lifetime(userId)
      await redis.hIncrBy(lk, 'made', 1)
      if (s.outcome === 'oracle') await redis.hIncrBy(lk, 'oracles', 1)
      if (s.outcome === 'oracle' || s.outcome === 'top')
        await redis.hIncrBy(lk, 'onBoard', 1)
      await redis.expire(lk, userDataTtlSeconds)
    }),
  )
  return t
}

async function flushTally(day: number, t: Tally): Promise<void> {
  const key = PK.progress(day)
  if (t.predictors > 0) await redis.hIncrBy(key, 'predictors', t.predictors)
  if (t.oracles > 0) await redis.hIncrBy(key, 'oracles', t.oracles)
  if (t.onBoard > 0) await redis.hIncrBy(key, 'onBoard', t.onBoard)
  for (const [tileKey, e] of t.tiles) {
    await redis.hIncrBy(key, `t:${e.rank}:${tileKey}`, e.count)
  }
  await redis.expire(key, userDataTtlSeconds)
}

async function finalise(plan: StoredPlan): Promise<StoredSummary> {
  const day = plan.day
  const prog = await redis.hGetAll(PK.progress(day))
  const num = (v: string | undefined) => Number(v ?? 0) || 0
  let mostKey: string | null = null
  let most: {rank: number; count: number} | null = null
  for (const [field, v] of Object.entries(prog)) {
    const m = /^t:(\d+):(.+)$/.exec(field)
    if (!m) continue
    const t = {rank: Number(m[1]), count: num(v)}
    if (
      !most ||
      t.count > most.count ||
      (t.count === most.count && t.rank < most.rank)
    ) {
      mostKey = m[2] ?? null
      most = t
    }
  }
  const summary: StoredSummary = {
    day,
    seeded: plan.seeded,
    predictors: await redis.hLen(PK.results(day)),
    oracles: num(prog.oracles),
    onBoard: num(prog.onBoard),
    mostKey,
    mostRank: most?.rank ?? null,
    mostCount: most?.count ?? 0,
    at: Date.now(),
  }
  await redis.set(PK.summary(day), JSON.stringify(summary), {
    expiration: new Date(Date.now() + userDataTtlSeconds * 1000),
  })
  await Promise.all([
    redis.expire(PK.results(day), userDataTtlSeconds),
    redis.expire(PK.predictions(day), userDataTtlSeconds),
    redis.del(PK.plan(day), PK.progress(day)),
  ])
  console.log(
    `predict: day ${day} scored (${summary.predictors} predictions, ${summary.oracles} oracles, seeded=${plan.seeded})`,
  )
  return summary
}

/**
 * One job run for `day`: scores hScan batches until the time budget is spent, then either
 * finalises or re-queues itself. Single runner per day (lock). Never throws.
 */
async function runResolveJob(day: number): Promise<void> {
  const started = Date.now()
  let locked = false
  try {
    if (await redis.exists(PK.summary(day))) return
    locked = !!(await redis.set(PK.lock(day), String(started), {
      nx: true,
      expiration: new Date(started + LOCK_SECONDS * 1000),
    }))
    if (!locked) return
    let plan = parsePlan(await redis.get(PK.plan(day)))
    if (!plan) {
      plan = await rebuildPlan(day)
      if (!plan) return
      await savePlan(plan)
    }
    const ranked = toClusters(plan.ranked)
    let cursor = Number(await redis.hGet(PK.progress(day), 'cursor')) || 0
    let first = true
    while (Date.now() - started < JOB_BUDGET_MS) {
      if (!first && cursor === 0) break
      first = false
      const page = await redis.hScan(
        PK.predictions(day),
        cursor,
        undefined,
        SCAN_COUNT,
      )
      await flushTally(day, await scoreBatch(plan, ranked, page.fieldValues))
      cursor = page.cursor
      await redis.hSet(PK.progress(day), {
        cursor: String(cursor),
        at: String(Date.now()),
      })
      if (cursor === 0) break
    }
    if (cursor === 0) {
      await finalise(plan)
      return
    }
    await redis.del(PK.lock(day))
    locked = false
    await startJob(day)
  } catch (err) {
    console.error(`predict: resolving day ${day} failed`, err)
  } finally {
    if (locked) await redis.del(PK.lock(day)).catch(() => undefined)
  }
}

onRollover(ID, async c => {
  const day = c.board.day
  if (await redis.exists(PK.summary(day))) return
  // Snapshot the board as built (removals only happen later) and hand off to the job.
  await savePlan(
    makePlan(
      c.board,
      c.board.seeded
        ? []
        : c.board.tiles.map(t => planCluster(t.key, t.aliases)),
      c.ranked,
    ),
  )
  await startJob(day)
})

registerRoute(`internal/f/${ID}/resolve`, 'POST', async req => {
  const data = req.body.data
  const raw =
    data && typeof data === 'object'
      ? (data as Record<string, unknown>).day
      : undefined
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0)
    await runResolveJob(raw)
  else console.error('predict: resolve job without a valid day')
  return {}
})

/**
 * From a state request: if the day still has no summary, restart a stalled job chain.
 * At most one scheduler call per day per KICK_SECONDS; never does scoring itself.
 */
async function nudge(day: number): Promise<void> {
  try {
    const ok = await redis.set(PK.kick(day), '1', {
      nx: true,
      expiration: new Date(Date.now() + KICK_SECONDS * 1000),
    })
    if (!ok) return
    if (await redis.exists(PK.lock(day))) return
    await startJob(day)
  } catch (err) {
    console.error(`predict: nudge day ${day} failed`, err)
  }
}

// ------------------------------------------------------------------ state extras

async function openView(
  postDay: number,
  currentDay: number,
  userId: string | null,
): Promise<PredictOpenView> {
  const [closed, predictors, mineRaw, answer, resolved] = await Promise.all([
    postDay === currentDay ? isDayClosed(postDay) : Promise.resolve(true),
    redis.hLen(PK.predictions(postDay)),
    userId
      ? redis.hGet(PK.predictions(postDay), userId)
      : Promise.resolve(null),
    userId ? getMyAnswer(postDay, userId) : Promise.resolve(null),
    redis.exists(PK.summary(postDay)),
  ])
  return {
    day: postDay,
    accepting: postDay === currentDay && !closed,
    answered: answer !== null,
    mine: parsePrediction(mineRaw)?.text ?? null,
    predictors,
    resolved: resolved > 0,
  }
}

async function resultView(c: StateCtx): Promise<PredictResultView | null> {
  const board = c.board
  if (!board) return null
  const day = board.day
  const summary = parseSummary(await redis.get(PK.summary(day)))
  if (!summary) {
    // Not scored yet: scoring runs in a background job, never in this request.
    const predictors = await redis.hLen(PK.predictions(day))
    if (predictors === 0) return null
    await nudge(day)
    const mine = c.userId
      ? parsePrediction(await redis.hGet(PK.predictions(day), c.userId))
      : null
    return {
      day,
      prompt: board.prompt,
      seeded: board.seeded,
      pending: true,
      spoilerHidden: !board.seeded && c.guess?.status === 'playing',
      mine: mine ? {text: mine.text, outcome: null, rank: null} : null,
      predictors,
      oracles: 0,
      oraclePct: 0,
      onBoard: 0,
      onBoardPct: 0,
      mostPredicted: null,
      lifetime: null,
    }
  }
  const [mineRaw, lifetimeRaw] = await Promise.all([
    c.userId ? redis.hGet(PK.results(day), c.userId) : Promise.resolve(null),
    c.userId ? redis.hGetAll(PK.lifetime(c.userId)) : Promise.resolve(null),
  ])
  const mine = parseResult(mineRaw)
  if (summary.predictors === 0 && !mine) return null

  const spoilerHidden = !board.seeded && c.guess?.status === 'playing'
  let mostPredicted: PredictResultView['mostPredicted'] = null
  if (
    !spoilerHidden &&
    !board.seeded &&
    summary.mostKey &&
    summary.mostRank !== null &&
    !board.removed.includes(summary.mostKey)
  ) {
    const tile = board.tiles.find(t => t.key === summary.mostKey)
    if (tile) {
      mostPredicted = {
        label: tile.label,
        rank: summary.mostRank,
        pct: pct(summary.mostCount, summary.predictors),
      }
    }
  }
  let lifetime: PredictResultView['lifetime'] = null
  if (lifetimeRaw) {
    const made = Number(lifetimeRaw.made ?? 0) || 0
    if (made > 0) {
      lifetime = {
        made,
        oracles: Number(lifetimeRaw.oracles ?? 0) || 0,
        onBoard: Number(lifetimeRaw.onBoard ?? 0) || 0,
      }
    }
  }
  return {
    day,
    prompt: board.prompt,
    seeded: board.seeded,
    pending: false,
    spoilerHidden,
    mine: mine
      ? {
          text: mine.text,
          outcome: spoilerHidden ? null : mine.outcome,
          rank: spoilerHidden ? null : mine.rank,
        }
      : null,
    predictors: summary.predictors,
    oracles: summary.oracles,
    oraclePct: pct(summary.oracles, summary.predictors),
    onBoard: summary.onBoard,
    onBoardPct: pct(summary.onBoard, summary.predictors),
    mostPredicted,
    lifetime,
  }
}

onStateExtras(ID, async c => {
  const [open, result] = await Promise.all([
    openView(c.postDay, c.currentDay, c.userId),
    resultView(c),
  ])
  const out: PredictExtras = {loggedIn: c.userId !== null, open, result}
  return out
})

// ------------------------------------------------------------------ routes

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = PK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > SUBMITS_PER_MINUTE
}

const closedError = () =>
  new FeatureError(409, 'closed', 'Predictions for this question are closed.')

async function submit(req: FeatureReq): Promise<PredictSubmitRsp> {
  const userId = req.userId
  if (!userId)
    throw new FeatureError(
      401,
      'login_required',
      'Log in to make a prediction.',
    )
  await requireNotBanned(req)
  const raw = req.body.prediction
  if (typeof raw !== 'string')
    throw new FeatureError(400, 'empty', 'Type a prediction first.')
  if (raw.length > PREDICT_MAX_LENGTH * 4)
    throw new FeatureError(
      400,
      'too_long',
      `Keep it to ${PREDICT_MAX_LENGTH} characters or fewer.`,
    )
  const day = req.postDay
  if (day !== (await getCurrentDay()) || (await isDayClosed(day)))
    throw closedError()
  if (await rateLimited(userId, Date.now()))
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many tries. Wait a minute and try again.',
    )
  const filtered = filterAnswer(raw, PREDICT_MAX_LENGTH)
  if (!filtered.ok)
    throw new FeatureError(
      400,
      filtered.code,
      filtered.code === 'empty' ? 'Type a prediction first.' : filtered.reason,
    )
  if (!answerKey(filtered.clean))
    throw new FeatureError(
      400,
      'empty',
      'Use letters or numbers in your prediction.',
    )
  if ((await getMyAnswer(day, userId)) === null)
    throw new FeatureError(
      409,
      'not_found',
      "Answer today's question first, then predict.",
    )
  const stored: StoredPrediction = {text: filtered.clean, at: Date.now()}
  const key = PK.predictions(day)
  const added = await redis.hSetNX(key, userId, JSON.stringify(stored))
  if (added === 0)
    throw new FeatureError(
      409,
      'already_answered',
      'You already made a prediction today.',
    )
  // A write that raced the rollover snapshot is undone so it is never silently unscored.
  if (await isDayClosed(day)) {
    await redis.hDel(key, [userId])
    throw closedError()
  }
  const predictors = await redis.hLen(key)
  if (predictors === 1) await redis.expire(key, userDataTtlSeconds)
  return {prediction: filtered.clean, predictors}
}

registerRoute(PredictEndpoint.Submit, 'POST', submit)

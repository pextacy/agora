// Feature "reverse-agora": a daily set of five rounds built from past boards. Each round shows
// one past board's answers and four prompts (the real one and three from other boards); the
// player picks the prompt that produced the answers. The set is seeded by the game day, built
// once and cached, so every player gets the same rounds. The right option is only sent back
// after the player picks it. Boards follow the time-attack age rule. Nothing here touches
// K.guess, streaks or leaderboards.
import {redis} from '@devvit/web/server'
import {
  REVERSE_AGORA_OPTIONS,
  REVERSE_AGORA_ROUNDS,
  ReverseAgoraEndpoint,
  type ReverseAgoraPickRsp,
  type ReverseAgoraResult,
  type ReverseAgoraRound,
  type ReverseAgoraStats,
  type ReverseAgoraTodayRsp,
} from '../../shared/features/reverse-agora.ts'
import {getBoard, type StoredBoard} from '../board.ts'
import {userDataTtlSeconds} from '../config.ts'
import {visibleTiles} from '../guess.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {
  busyError,
  casSet,
  hashSeed,
  newestPracticeDay,
  parseObject,
  practiceRateLimit,
  requireLogin,
  seededRandom,
  shuffled,
  updateJson,
} from './higher-lower.ts'

const ID = 'reverse-agora'
/** Past board days scanned when a day's set is built. */
export const SET_SCAN_DAYS = 60
/** A board needs this many visible answers to be a round. */
export const MIN_TILES = 3
/** Cached sets outlive their day a little (late players near the rollover). */
export const SET_TTL_SECONDS = 3 * 24 * 60 * 60
export const READS_PER_MINUTE = 60
export const PICKS_PER_MINUTE = 30
const MAX_TX_ATTEMPTS = 4

export const RAK = {
  /** string: JSON StoredSet for a game day. Aggregate, no user data. TTL SET_TTL_SECONDS. */
  set: (day: number) => `agora:f:reverse-agora:set:${day}`,
  /** string: JSON {picks: number[]} for a player on a game day. TTL userDataTtlSeconds. */
  progress: (day: number, userId: string) =>
    `agora:f:reverse-agora:progress:${day}:${userId}`,
  /** string: JSON ReverseAgoraStats. TTL userDataTtlSeconds. */
  stats: (userId: string) => `agora:f:reverse-agora:stats:${userId}`,
}

export type StoredRound = ReverseAgoraRound & {
  /** Index of the right option (server only). */
  answer: number
  boardDay: number
}

export type StoredSet = {day: number; rounds: StoredRound[]}

// ------------------------------------------------------------------ pure helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)

const promptKey = (p: string) => p.trim().toLowerCase().replace(/\s+/g, ' ')

/**
 * Pure: the day's rounds from candidate boards. Up to REVERSE_AGORA_ROUNDS distinct boards
 * become rounds; decoys are prompts of other boards with different text. Needs at least two
 * distinct prompts, otherwise there are no rounds.
 */
export function buildSet(
  day: number,
  boards: readonly StoredBoard[],
  seed: number,
): StoredSet {
  const rand = seededRandom(seed)
  const usable = [...boards]
    .filter(b => visibleTiles(b).length >= MIN_TILES && promptKey(b.prompt))
    .sort((a, b) => a.day - b.day)
  const prompts = new Map<string, string>()
  for (const b of usable) {
    if (!prompts.has(promptKey(b.prompt))) {
      prompts.set(promptKey(b.prompt), b.prompt.trim())
    }
  }
  if (prompts.size < 2) return {day, rounds: []}
  // One board per prompt text, so two rounds never share a right answer.
  const byPrompt = new Map<string, StoredBoard>()
  for (const b of usable) {
    if (!byPrompt.has(promptKey(b.prompt))) byPrompt.set(promptKey(b.prompt), b)
  }
  const targets = shuffled([...byPrompt.values()], rand).slice(
    0,
    REVERSE_AGORA_ROUNDS,
  )
  const rounds = targets.map((b, index): StoredRound => {
    const own = promptKey(b.prompt)
    const decoys = shuffled(
      [...prompts.entries()].filter(([k]) => k !== own).map(([, p]) => p),
      rand,
    ).slice(0, REVERSE_AGORA_OPTIONS - 1)
    const options = shuffled([b.prompt.trim(), ...decoys], rand)
    return {
      index,
      boardDay: b.day,
      seeded: b.seeded,
      tiles: visibleTiles(b).map(t => ({label: t.label, share: t.share})),
      options,
      answer: options.indexOf(b.prompt.trim()),
    }
  })
  return {day, rounds}
}

/** Pure: StoredSet from Redis JSON, or null when missing/corrupt. */
export function parseSet(raw: string | null | undefined): StoredSet | null {
  const v = parseObject(raw)
  if (!v || !isInt(v.day) || !Array.isArray(v.rounds)) return null
  const rounds: StoredRound[] = []
  for (const r of v.rounds as unknown[]) {
    if (!r || typeof r !== 'object') return null
    const o = r as Record<string, unknown>
    if (
      !isInt(o.answer) ||
      !isInt(o.boardDay) ||
      !Array.isArray(o.options) ||
      !Array.isArray(o.tiles) ||
      !o.options.every(x => typeof x === 'string') ||
      o.answer < 0 ||
      o.answer >= o.options.length
    ) {
      return null
    }
    rounds.push({
      index: rounds.length,
      boardDay: o.boardDay,
      seeded: o.seeded === true,
      tiles: (o.tiles as unknown[])
        .filter(
          (t): t is {label: string; share: number} =>
            !!t &&
            typeof t === 'object' &&
            typeof (t as {label?: unknown}).label === 'string' &&
            typeof (t as {share?: unknown}).share === 'number',
        )
        .map(t => ({label: t.label, share: t.share})),
      options: o.options as string[],
      answer: o.answer,
    })
  }
  return {day: v.day, rounds}
}

/** Pure: a player's picks from Redis JSON (only valid choices, at most one per round). */
export function parsePicks(
  raw: string | null | undefined,
  set: StoredSet,
): number[] {
  const v = parseObject(raw)
  if (!v || !Array.isArray(v.picks)) return []
  const out: number[] = []
  for (const p of v.picks as unknown[]) {
    const round = set.rounds[out.length]
    if (!round || !isInt(p) || p < 0 || p >= round.options.length) break
    out.push(p)
  }
  return out
}

export function parseRaStats(
  raw: string | null | undefined,
): ReverseAgoraStats {
  const v = parseObject(raw)
  const n = (x: unknown) => (isInt(x) && x > 0 ? x : 0)
  return {
    days: n(v?.days),
    bestScore: n(v?.bestScore),
    perfect: n(v?.perfect),
  }
}

export function resultsOf(
  set: StoredSet,
  picks: readonly number[],
): ReverseAgoraResult[] {
  return picks.map((choice, i) => {
    const answer = set.rounds[i]?.answer ?? -1
    return {choice, correct: choice === answer, answer}
  })
}

/** Pure: the round as the client sees it (no answer). */
export function publicRound(r: StoredRound): ReverseAgoraRound {
  return {index: r.index, seeded: r.seeded, tiles: r.tiles, options: r.options}
}

// ------------------------------------------------------------------ redis

async function scanBoards(currentDay: number): Promise<StoredBoard[]> {
  const newest = newestPracticeDay(currentDay)
  if (newest < 0) return []
  const days: number[] = []
  for (let d = newest; d >= 0 && days.length < SET_SCAN_DAYS; d--) days.push(d)
  const out: StoredBoard[] = []
  for (let i = 0; i < days.length; i += 20) {
    const boards = await Promise.all(
      days.slice(i, i + 20).map(d => getBoard(d)),
    )
    for (const b of boards) if (b) out.push(b)
  }
  return out
}

/** The day's set, built and cached on first use. */
export async function getSet(currentDay: number): Promise<StoredSet> {
  const key = RAK.set(currentDay)
  const cached = parseSet(await redis.get(key))
  if (cached && cached.day === currentDay) return cached
  const built = buildSet(
    currentDay,
    await scanBoards(currentDay),
    hashSeed(`${ID}:${currentDay}`),
  )
  // NX: a concurrent builder may have won; everyone then reads the same stored set.
  const wrote = await redis.set(key, JSON.stringify(built), {
    nx: true,
    expiration: new Date(Date.now() + SET_TTL_SECONDS * 1000),
  })
  if (wrote) return built
  return parseSet(await redis.get(key)) ?? built
}

/**
 * The day's set is cached with tile labels; a tile moderators removed from its board since then
 * must not be shown, so each request re-checks the boards' removed lists.
 */
export async function withoutRemovedTiles(
  rounds: readonly StoredRound[],
): Promise<StoredRound[]> {
  const days = [...new Set(rounds.map(r => r.boardDay))]
  const boards = await Promise.all(days.map(d => getBoard(d)))
  const removed = new Map<number, Set<string>>()
  for (const b of boards) {
    if (!b || b.removed.length === 0) continue
    const gone = new Set(b.removed)
    removed.set(
      b.day,
      new Set(b.tiles.filter(t => gone.has(t.key)).map(t => t.label)),
    )
  }
  return rounds.map(r => {
    const labels = removed.get(r.boardDay)
    return labels ? {...r, tiles: r.tiles.filter(t => !labels.has(t.label))} : r
  })
}

// ------------------------------------------------------------------ routes

async function todayRoute(req: FeatureReq): Promise<ReverseAgoraTodayRsp> {
  const signedIn = req.userId !== null
  if (req.userId) {
    await practiceRateLimit(ID, 'read', req.userId, READS_PER_MINUTE)
  }
  const set = await getSet(req.currentDay)
  const total = set.rounds.length
  let picks: number[] = []
  let stats: ReverseAgoraStats | null = null
  if (req.userId) {
    const [rawPicks, rawStats] = await Promise.all([
      redis.get(RAK.progress(set.day, req.userId)),
      redis.get(RAK.stats(req.userId)),
    ])
    picks = parsePicks(rawPicks, set)
    stats = parseRaStats(rawStats)
  }
  const results = resultsOf(set, picks)
  return {
    signedIn,
    available: total > 0,
    day: set.day,
    rounds: (await withoutRemovedTiles(set.rounds)).map(publicRound),
    results,
    score: results.filter(r => r.correct).length,
    done: total > 0 && picks.length >= total,
    stats,
  }
}

async function pickRoute(req: FeatureReq): Promise<ReverseAgoraPickRsp> {
  const userId = requireLogin(req, 'Reverse Agora')
  const round = req.body.round
  const choice = req.body.choice
  if (!isInt(round) || round < 0 || !isInt(choice) || choice < 0) {
    throw new FeatureError(400, 'empty', 'Pick one of the prompts.')
  }
  await practiceRateLimit(ID, 'pick', userId, PICKS_PER_MINUTE)
  const set = await getSet(req.currentDay)
  const total = set.rounds.length
  const target = set.rounds[round]
  if (!target) {
    throw new FeatureError(404, 'not_found', 'That round does not exist.')
  }
  if (choice >= target.options.length) {
    throw new FeatureError(400, 'empty', 'Pick one of the prompts.')
  }
  const key = RAK.progress(set.day, userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const before = await redis.get(key)
    const picks = parsePicks(before, set)
    if (round < picks.length) {
      throw new FeatureError(409, 'game_over', 'You already answered that one.')
    }
    if (round > picks.length) {
      throw new FeatureError(400, 'not_found', 'Answer the rounds in order.')
    }
    const next = [...picks, choice]
    if (
      !(await casSet(
        key,
        before,
        JSON.stringify({picks: next}),
        userDataTtlSeconds,
      ))
    ) {
      continue
    }
    const results = resultsOf(set, next)
    const score = results.filter(r => r.correct).length
    const done = next.length >= total
    const result = results[round] as ReverseAgoraResult
    if (!done) return {result, score, done, stats: null}
    let stats: ReverseAgoraStats | null = null
    try {
      stats = (
        await updateJson(
          RAK.stats(userId),
          parseRaStats,
          p => ({
            days: p.days + 1,
            bestScore: Math.max(p.bestScore, score),
            perfect: p.perfect + (score === total ? 1 : 0),
          }),
          userDataTtlSeconds,
        )
      ).next
    } catch (err) {
      console.error('reverse-agora: saving stats failed', err)
    }
    return {result, score, done, stats}
  }
  throw busyError()
}

registerRoute(ReverseAgoraEndpoint.Today, 'GET', todayRoute)
registerRoute(ReverseAgoraEndpoint.Pick, 'POST', pickRoute)

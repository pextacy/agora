// Feature "my-data" (privacy panel): explains what the game stores about a player and for how
// long (GET api/f/my-data/info) and exports the player's own core records for the last
// MY_DATA_WINDOW_DAYS days as JSON (GET api/f/my-data/export): answers + their results, guess
// games + leaderboard scores, and the streak. Strictly read-only on core keys; the only write is
// the feature's own short-lived rate-limit counter.
import {redis} from '@devvit/web/server'
import type {GuessStatus} from '../../shared/api.ts'
import {
  MY_DATA_EXPORT_VERSION,
  MY_DATA_EXPORTS_PER_MINUTE,
  MY_DATA_WINDOW_DAYS,
  type MyDataAnswer,
  type MyDataAnswerResult,
  type MyDataCategory,
  type MyDataExport,
  type MyDataGame,
  type MyDataInfoRsp,
  type MyDataStreak,
} from '../../shared/features/my-data.ts'
import {limits, userDataTtlSeconds} from '../config.ts'
import {FeatureError, type FeatureReq, registerRoute} from '../hooks.ts'
import {K} from '../keys.ts'

/** Days of the export window read in parallel. */
const DAY_CHUNK = 10
/** Longest strings copied into an export (guards against junk in redis). */
const TEXT_MAX = 300
/** Most misses / found keys / history entries copied per game. */
const LIST_MAX = 64

export const MDK = {
  /** string counter with TTL: per-minute export bucket. */
  rate: (userId: string, minute: number) =>
    `agora:f:my-data:rl:${userId}:${minute}`,
}

/** Retention in whole days, derived from the core TTL. */
export const retentionDays = Math.max(
  1,
  Math.round(userDataTtlSeconds / 86_400),
)

// ------------------------------------------------------------------ pure helpers

const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v)

function text(v: unknown): string | null {
  return typeof v === 'string' ? v.slice(0, TEXT_MAX) : null
}

function strList(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v
    .filter((x): x is string => typeof x === 'string')
    .slice(0, LIST_MAX)
    .map(x => x.slice(0, TEXT_MAX))
}

/** Inclusive [from, to] day range of an export ending on `currentDay`. */
export function exportWindow(
  currentDay: number,
  windowDays: number = MY_DATA_WINDOW_DAYS,
): {from: number; to: number} {
  const to = isInt(currentDay) && currentDay > 0 ? currentDay : 1
  const span = isInt(windowDays) && windowDays > 0 ? windowDays : 1
  return {from: Math.max(1, to - span + 1), to}
}

/** What the game keeps about a player, in plain words, for the panel. */
export function categories(days: number = retentionDays): MyDataCategory[] {
  const kept = `${days} days`
  return [
    {
      id: 'answers',
      label: 'Your answers',
      description:
        'The answer you gave to each daily prompt, linked to your Reddit account id so you can only answer once.',
      retention: `Deleted ${kept} after that day closes.`,
    },
    {
      id: 'results',
      label: 'Answer results',
      description:
        'Where your answer ranked once the day closed ("your answer was #3 with 11%").',
      retention: `Deleted together with the answers, ${kept} after the day closes.`,
    },
    {
      id: 'guesses',
      label: 'Guess games',
      description:
        'The answers you found, your wrong guesses and whether you won, for each daily board.',
      retention: `Deleted ${kept} after you last played that board.`,
    },
    {
      id: 'scores',
      label: 'Leaderboard scores',
      description:
        'Your score and the username shown on each daily leaderboard.',
      retention: `Deleted ${kept} after that day ends.`,
    },
    {
      id: 'streak',
      label: 'Streak',
      description: 'Your current and best streak and the last day you played.',
      retention: `Deleted ${kept} after you last finished a game.`,
    },
    {
      id: 'local',
      label: 'This device',
      description:
        'Display preferences (theme, motion, sound…) and small feature settings stored in your browser only; never sent to the server.',
      retention: 'Kept on this device until you reset them below.',
    },
  ]
}

/** Parses a core "your answer" record; null for missing or junk. */
export function parseResult(
  raw: string | null | undefined,
): MyDataAnswerResult | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const status =
      v.status === 'ranked' || v.status === 'seeded' || v.status === 'unranked'
        ? v.status
        : null
    const share =
      typeof v.share === 'number' && Number.isFinite(v.share)
        ? Math.max(0, Math.min(100, Math.round(v.share)))
        : null
    return {
      status,
      label: text(v.label),
      rank: isInt(v.rank) && v.rank >= 1 ? v.rank : null,
      share,
      onBoard: typeof v.onBoard === 'boolean' ? v.onBoard : null,
    }
  } catch (err) {
    console.error('my-data: bad your-answer JSON in redis', err)
    return null
  }
}

/** Parses a core stored guess into its export form; null for missing or junk. */
export function parseGame(
  day: number,
  raw: string | null | undefined,
): Omit<MyDataGame, 'score' | 'leaderboardName'> | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Record<string, unknown>
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const status: GuessStatus | null =
      v.status === 'playing' || v.status === 'won' || v.status === 'lost'
        ? v.status
        : null
    if (!status) return null
    const finishedAt =
      typeof v.finishedAt === 'number' && Number.isFinite(v.finishedAt)
        ? new Date(v.finishedAt).toISOString()
        : null
    const history = Array.isArray(v.history)
      ? v.history
          .filter((x): x is 'hit' | 'miss' => x === 'hit' || x === 'miss')
          .slice(0, LIST_MAX)
      : []
    return {
      day,
      status,
      // Older saves held tile indexes; export them as strings so nothing is dropped.
      found: Array.isArray(v.found)
        ? v.found
            .filter(x => typeof x === 'string' || isInt(x))
            .slice(0, LIST_MAX)
            .map(x => String(x).slice(0, TEXT_MAX))
        : [],
      misses: strList(v.misses),
      history,
      strikesMax: isInt(v.strikesMax) && v.strikesMax > 0 ? v.strikesMax : null,
      finishedAt,
    }
  } catch (err) {
    console.error('my-data: bad guess JSON in redis', err)
    return null
  }
}

/** Parses the core streak hash; null when absent. */
export function parseStreak(
  h: Record<string, string> | null | undefined,
): MyDataStreak | null {
  if (!h || h.lastDay === undefined) return null
  const n = (s: string | undefined) => {
    const x = Number.parseInt(s ?? '', 10)
    return Number.isFinite(x) ? x : 0
  }
  return {current: n(h.current), best: n(h.best), lastDay: n(h.lastDay)}
}

// ------------------------------------------------------------------ redis reads

async function safe<T>(what: string, fn: () => Promise<T>, fb: T): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    console.error(`my-data: reading ${what} failed`, err)
    return fb
  }
}

type DayRecords = {answer: MyDataAnswer | null; game: MyDataGame | null}

async function readDay(day: number, userId: string): Promise<DayRecords> {
  const [answerRaw, resultRaw, guessRaw, score, lbName] = await Promise.all([
    safe('answer', () => redis.hGet(K.answers(day), userId), undefined),
    safe('result', () => redis.hGet(K.yourAnswer(day), userId), undefined),
    safe('guess', () => redis.get(K.guess(day, userId)), undefined),
    safe('score', () => redis.zScore(K.leaderboard(day), userId), undefined),
    safe('lb name', () => redis.hGet(K.lbNames(day), userId), undefined),
  ])
  let answer: MyDataAnswer | null = null
  if (typeof answerRaw === 'string') {
    const prompt = await safe(
      'prompt',
      () => redis.hGet(K.dayMeta(day), 'prompt'),
      undefined,
    )
    answer = {
      day,
      prompt: text(prompt),
      answer: answerRaw.slice(0, TEXT_MAX),
      result: parseResult(resultRaw),
    }
  }
  const parsed = parseGame(day, guessRaw)
  const hasScore = typeof score === 'number' && Number.isFinite(score)
  let game: MyDataGame | null = null
  if (parsed || hasScore) {
    game = {
      ...(parsed ?? {
        day,
        status: 'unknown' as const,
        found: [],
        misses: [],
        history: [],
        strikesMax: null,
        finishedAt: null,
      }),
      score: hasScore ? score : null,
      leaderboardName: text(lbName),
    }
  }
  return {answer, game}
}

/** Builds the export for `userId` (read-only). */
export async function buildExport(
  req: Pick<FeatureReq, 'currentDay' | 'subreddit' | 'username'> & {
    userId: string
  },
  now: number = Date.now(),
): Promise<MyDataExport> {
  const {from, to} = exportWindow(req.currentDay)
  const days: number[] = []
  for (let d = to; d >= from; d--) days.push(d)
  const answers: MyDataAnswer[] = []
  const games: MyDataGame[] = []
  for (let i = 0; i < days.length; i += DAY_CHUNK) {
    const chunk = days.slice(i, i + DAY_CHUNK)
    const recs = await Promise.all(chunk.map(d => readDay(d, req.userId)))
    for (const r of recs) {
      if (r.answer) answers.push(r.answer)
      if (r.game) games.push(r.game)
    }
  }
  const [streakHash, legacy] = await Promise.all([
    safe('streak', () => redis.hGetAll(K.streak(req.userId)), {}),
    safe('legacy name', () => redis.hGet(K.usernames, req.userId), undefined),
  ])
  return {
    format: 'agora-my-data',
    version: MY_DATA_EXPORT_VERSION,
    generatedAt: new Date(now).toISOString(),
    subreddit: req.subreddit,
    user: {id: req.userId, username: req.username},
    retentionDays,
    fromDay: from,
    toDay: to,
    answers,
    games,
    streak: parseStreak(streakHash),
    legacyUsername: text(legacy),
    notes: [
      `Covers game days ${from} to ${to}. Older records are deleted automatically ${retentionDays} days after they were last written.`,
      'Game day N is played on the post of day N with the board built from day N-1 answers.',
      'Found answers are listed by their group key. Settings stored on your device are not included.',
    ],
  }
}

// ------------------------------------------------------------------ routes

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = MDK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > MY_DATA_EXPORTS_PER_MINUTE
}

registerRoute('api/f/my-data/info', 'GET', async req => {
  const rsp: MyDataInfoRsp = {
    retentionDays,
    windowDays: Math.min(MY_DATA_WINDOW_DAYS, limits.userDataTtlDays),
    categories: categories(),
    loggedIn: req.userId !== null,
  }
  return rsp
})

registerRoute('api/f/my-data/export', 'GET', async req => {
  const userId = req.userId
  if (!userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to download your data.',
    )
  }
  const now = Date.now()
  let limited = false
  try {
    limited = await rateLimited(userId, now)
  } catch (err) {
    console.error('my-data: rate limit check failed', err)
  }
  if (limited) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many downloads. Try again in a minute.',
    )
  }
  try {
    return await buildExport(
      {
        userId,
        username: req.username,
        subreddit: req.subreddit,
        currentDay: req.currentDay,
      },
      now,
    )
  } catch (err) {
    console.error('my-data: export failed', err)
    throw new FeatureError(
      500,
      'server',
      'Could not build your export. Please try again.',
    )
  }
})

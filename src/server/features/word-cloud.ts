// Feature "word-cloud": a word cloud of the raw answers behind a board (the board's source day).
// - onRollover: from ctx.answers, every answer that passes the core moderation filter (and was
//   not rejected by moderators or hidden from the board) is split into words; each word is
//   normalised (case, plurals, -ing/-ed), stop words are dropped, each word is filtered again on
//   its own, and words are counted once per answer. The top WORD_CLOUD_MAX_WORDS are saved
//   (aggregate data only: no user ids).
// - onStateExtras: a small summary ({boardDay, words, answers}) so the client can offer the cloud.
// - GET api/f/word-cloud/cloud: the cloud, only once the player's game is over (mods: always),
//   since the most-used words would give the board away.
// - POST api/f/word-cloud/remove: moderators hide a word (user-written text stays mod-removable).
import {redis} from '@devvit/web/server'
import {answerKey, normalise} from '../../cluster/index.ts'
import type {Cluster} from '../../cluster/types.ts'
import {
  byPopularity,
  WORD_CLOUD_MAX_WORDS,
  WORD_CLOUD_MIN_ANSWERS,
  WordCloudEndpoint,
  type WordCloudRemoveRsp,
  type WordCloudRsp,
  type WordCloudState,
  type WordCloudWord,
} from '../../shared/features/word-cloud.ts'
import {
  getBoard,
  getModDecisions,
  previewClusters,
  type StoredBoard,
} from '../board.ts'
import {limits} from '../config.ts'
import {getGuess} from '../guess.ts'
import {
  FeatureError,
  type FeatureReq,
  onRollover,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {filterAnswer} from '../moderation.ts'
import {isModerator} from '../perm.ts'
import {isCustomBlocked} from './reports-blocklist.ts'

const ID = 'word-cloud'
/** Clouds are aggregate (no user ids) but bounded in time all the same. */
export const DAY_TTL_SECONDS = 90 * 24 * 60 * 60
/** Moderator removals allowed per minute. */
export const REMOVES_PER_MINUTE = 30
/** Cloud reads allowed per user per minute (the payload is small but not free). */
export const READS_PER_MINUTE = 30
/** Answers scanned at most per rollover (deterministic: the first N in snapshot order). */
export const MAX_ANSWERS_SCANNED = 50_000
/** Time budget for building a cloud; the hook's own deadline is hookTimeoutMs.rollover. */
export const BUILD_BUDGET_MS = 8000
/** Longest word kept (code points). */
export const MAX_WORD_LENGTH = 24
const MAX_WORD_INPUT = 80
/** Fewer answers than this and moderator rejections are recomputed for a seeded board. */
const SEEDED_RECLUSTER_MAX = 5000

export const WK = {
  /** string: JSON StoredCloud for the board built from `boardDay`'s answers. TTL DAY_TTL_SECONDS. */
  day: (boardDay: number) => `agora:f:word-cloud:day:${boardDay}`,
  /** string counter with TTL: per-minute rate-limit bucket. */
  rate: (kind: 'read' | 'remove', userId: string, minute: number) =>
    `agora:f:word-cloud:rl:${kind}:${userId}:${minute}`,
}

export type StoredWord = {
  /** Normalised key (plural / verb forms merged). */
  key: string
  /** Display form: the most common lower-case spelling. */
  word: string
  count: number
}

export type StoredCloud = {
  boardDay: number
  prompt: string
  seeded: boolean
  /** Answers that passed moderation and were counted. */
  answers: number
  words: StoredWord[]
  /** Word keys hidden by moderators. */
  removed: string[]
  /** True when the build stopped early (time budget or scan cap). */
  partial: boolean
  builtAt: number
}

// ------------------------------------------------------------------ pure helpers

/** Function words that would otherwise dominate every cloud. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'a',
  'about',
  'after',
  'all',
  'also',
  'am',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'because',
  'been',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'dont',
  'doesnt',
  'didnt',
  'for',
  'from',
  'get',
  'got',
  'had',
  'has',
  'have',
  'he',
  'her',
  'him',
  'his',
  'how',
  'i',
  'id',
  'if',
  'im',
  'in',
  'into',
  'is',
  'isnt',
  'it',
  'its',
  'ive',
  'just',
  'me',
  'mine',
  'my',
  'no',
  'not',
  'of',
  'off',
  'on',
  'onto',
  'or',
  'our',
  'out',
  'over',
  'she',
  'so',
  'some',
  'than',
  'that',
  'thats',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'to',
  'too',
  'up',
  'us',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'you',
  'your',
  'youre',
])

const APOSTROPHES = /['‘’‛ʼ`´]/gu
const SPLIT = /[^\p{L}\p{N}'‘’‛ʼ`´]+/u
const HAS_LETTER = /\p{L}/u

/** Lower-case display form of one raw token ("Phones" -> "phones"); '' if unusable. */
export function displayForm(token: string): string {
  return token
    .normalize('NFKC')
    .replace(APOSTROPHES, "'")
    .replace(/^'+|'+$/gu, '')
    .toLowerCase()
}

/**
 * Words of one answer, deduplicated by normalised key: [key, display] pairs. Single letters,
 * numbers without letters, stop words and over-long tokens are dropped.
 */
export function wordsOf(clean: string): [string, string][] {
  const out = new Map<string, string>()
  if (typeof clean !== 'string') return []
  for (const raw of clean.slice(0, MAX_WORD_INPUT * 2).split(SPLIT)) {
    const shown = displayForm(raw)
    const len = [...shown].length
    if (len < 2 || len > MAX_WORD_LENGTH || !HAS_LETTER.test(shown)) continue
    const bare = shown.replace(APOSTROPHES, '')
    if (STOP_WORDS.has(bare)) continue
    const key = normalise(shown)
    if (!key || key.includes(' ') || STOP_WORDS.has(key)) continue
    if (!out.has(key)) out.set(key, shown)
  }
  return [...out.entries()]
}

/** Most common spelling; ties -> shortest, then alphabetical (like cluster labels). */
function pickSpelling(
  spellings: Map<string, number>,
  fallback: string,
): string {
  let best: string | null = null
  let bestN = -1
  for (const [s, n] of spellings) {
    if (
      best === null ||
      n > bestN ||
      (n === bestN &&
        (s.length < best.length || (s.length === best.length && s < best)))
    ) {
      best = s
      bestN = n
    }
  }
  return best ?? fallback
}

export type BuildOpts = {
  /** Answer keys (answerKey(raw)) to skip: rejected by mods or hidden from the board. */
  excluded?: ReadonlySet<string>
  /** When set, only answers whose answerKey is in it are counted (ranked clusters' variants). */
  allowed?: ReadonlySet<string> | null
  limit?: number
  maxAnswers?: number
  /** Epoch ms after which the build stops (partial result). */
  deadline?: number
  now?: () => number
}

/**
 * Pure: counts the words of `answers` (each answer counts a word once), after the core
 * moderation filter on the whole answer and on each word. Top `limit` by count, ties
 * alphabetical. Deterministic for the same input order.
 */
export function buildWordCounts(
  answers: Iterable<string>,
  opts: BuildOpts = {},
): {answers: number; words: StoredWord[]; partial: boolean} {
  const limit = opts.limit ?? WORD_CLOUD_MAX_WORDS
  const maxAnswers = opts.maxAnswers ?? MAX_ANSWERS_SCANNED
  const now = opts.now ?? Date.now
  const counts = new Map<string, number>()
  const spellings = new Map<string, Map<string, number>>()
  /** Memo: cleaned answer -> its words (null = blocked). Many answers repeat. */
  const answerMemo = new Map<string, [string, string][] | null>()
  const wordOk = new Map<string, boolean>()
  let counted = 0
  let scanned = 0
  let partial = false
  for (const raw of answers) {
    if (scanned >= maxAnswers) {
      partial = true
      break
    }
    if (
      opts.deadline !== undefined &&
      scanned % 256 === 0 &&
      now() > opts.deadline
    ) {
      partial = true
      break
    }
    scanned++
    if (typeof raw !== 'string' || raw.length === 0) continue
    const memoKey = raw.slice(0, MAX_WORD_INPUT * 2)
    let words = answerMemo.get(memoKey)
    if (words === undefined) {
      words = null
      const filtered = filterAnswer(memoKey, limits.answerMaxLength)
      if (filtered.ok) {
        const key = answerKey(filtered.clean)
        const rejected =
          !key ||
          (opts.excluded?.has(key) ?? false) ||
          (opts.allowed ? !opts.allowed.has(key) : false)
        if (!rejected) {
          words = wordsOf(filtered.clean).filter(([k, shown]) => {
            let ok = wordOk.get(k)
            if (ok === undefined) {
              ok = filterAnswer(shown, limits.answerMaxLength).ok
              wordOk.set(k, ok)
            }
            return ok
          })
        }
      }
      answerMemo.set(memoKey, words)
    }
    if (words === null) continue
    counted++
    for (const [k, shown] of words) {
      counts.set(k, (counts.get(k) ?? 0) + 1)
      let sp = spellings.get(k)
      if (!sp) {
        sp = new Map()
        spellings.set(k, sp)
      }
      sp.set(shown, (sp.get(shown) ?? 0) + 1)
    }
  }
  const words: StoredWord[] = [...counts.entries()]
    .map(([key, count]) => ({
      key,
      word: pickSpelling(spellings.get(key) ?? new Map(), key),
      count,
    }))
    .sort(
      (a, b) =>
        b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    )
    .slice(0, Math.max(0, limit))
  return {answers: counted, words, partial}
}

/** Word keys of the board's removed tiles (label, key and aliases), hidden from the cloud. */
export function removedTileWords(board: StoredBoard | null): Set<string> {
  const out = new Set<string>()
  if (!board || board.removed.length === 0) return out
  const removed = new Set(board.removed)
  const add = (text: string) => {
    for (const [k] of wordsOf(text)) out.add(k)
  }
  for (const key of board.removed) add(key)
  for (const t of board.tiles) {
    if (!removed.has(t.key)) continue
    add(t.label)
    for (const a of t.aliases) add(a)
  }
  return out
}

/** Answer keys that the board's removed tiles were built from. */
function removedTileKeys(board: StoredBoard): Set<string> {
  const removed = new Set(board.removed)
  const out = new Set<string>(board.removed)
  for (const t of board.tiles) {
    if (!removed.has(t.key)) continue
    for (const a of t.aliases) out.add(a)
  }
  return out
}

function variantKeys(ranked: readonly Cluster[]): Set<string> {
  const out = new Set<string>()
  for (const c of ranked) {
    out.add(c.key)
    for (const v of Object.keys(c.variants)) out.add(v)
  }
  return out
}

/** Visible words: not hidden by moderators nor part of a removed tile; most used first. */
export function visibleWords(
  cloud: StoredCloud,
  hidden: ReadonlySet<string> = new Set(),
): StoredWord[] {
  const gone = new Set(cloud.removed)
  return cloud.words
    .filter(w => !gone.has(w.key) && !hidden.has(w.key))
    .sort(byPopularity)
}

// ------------------------------------------------------------------ storage

export function parseCloud(raw: string | undefined | null): StoredCloud | null {
  if (!raw) return null
  try {
    const c = JSON.parse(raw) as Partial<StoredCloud>
    if (typeof c.boardDay !== 'number' || !Array.isArray(c.words)) return null
    const words = c.words.filter(
      (w): w is StoredWord =>
        !!w &&
        typeof w.key === 'string' &&
        typeof w.word === 'string' &&
        typeof w.count === 'number' &&
        Number.isFinite(w.count) &&
        w.count > 0,
    )
    return {
      boardDay: c.boardDay,
      prompt: typeof c.prompt === 'string' ? c.prompt : '',
      seeded: c.seeded === true,
      answers: typeof c.answers === 'number' ? c.answers : 0,
      words,
      removed: Array.isArray(c.removed)
        ? c.removed.filter((k): k is string => typeof k === 'string')
        : [],
      partial: c.partial === true,
      builtAt: typeof c.builtAt === 'number' ? c.builtAt : 0,
    }
  } catch (err) {
    console.error('word-cloud: bad JSON in redis', err)
    return null
  }
}

export async function getCloud(boardDay: number): Promise<StoredCloud | null> {
  if (!Number.isInteger(boardDay) || boardDay < 0) return null
  return parseCloud(await redis.get(WK.day(boardDay)))
}

async function saveCloud(cloud: StoredCloud): Promise<void> {
  await redis.set(WK.day(cloud.boardDay), JSON.stringify(cloud), {
    expiration: new Date(Date.now() + DAY_TTL_SECONDS * 1000),
  })
}

async function rateLimited(
  kind: 'read' | 'remove',
  userId: string,
  max: number,
): Promise<boolean> {
  const key = WK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > max
}

function stateOf(
  boardDay: number,
  cloud: StoredCloud | null,
  board: StoredBoard | null,
): WordCloudState {
  const words =
    cloud && cloud.answers >= WORD_CLOUD_MIN_ANSWERS
      ? visibleWords(cloud, removedTileWords(board)).length
      : 0
  return {boardDay, words, answers: cloud?.answers ?? 0}
}

// ------------------------------------------------------------------ hooks

onRollover(ID, async c => {
  const started = Date.now()
  const raws = Object.values(c.answers ?? {})
  const excluded = removedTileKeys(c.board)
  let allowed: Set<string> | null = null
  if (c.ranked.length > 0) {
    allowed = variantKeys(c.ranked)
  } else if (raws.length > 0 && raws.length <= SEEDED_RECLUSTER_MAX) {
    // Seeded boards hand over no clusters: recompute them so moderator rejections still count.
    try {
      allowed = variantKeys(
        previewClusters(raws, await getModDecisions(c.fromDay)),
      )
    } catch (err) {
      console.error('word-cloud: could not apply mod decisions', err)
    }
  }
  const built = buildWordCounts(raws, {
    excluded,
    allowed,
    deadline: started + BUILD_BUDGET_MS,
  })
  const cloud: StoredCloud = {
    boardDay: c.fromDay,
    prompt: c.board.prompt,
    seeded: c.board.seeded,
    answers: built.answers,
    words: built.answers >= WORD_CLOUD_MIN_ANSWERS ? built.words : [],
    removed: [],
    partial: built.partial,
    builtAt: c.now,
  }
  // A retried / forced rollover for the same day must not bring back words a moderator hid.
  const previous = await getCloud(c.fromDay)
  if (previous) cloud.removed = [...new Set(previous.removed)]
  await saveCloud(cloud)
  console.log(
    `word-cloud: day ${c.fromDay} cloud saved (${cloud.words.length} words from ${cloud.answers} answers${cloud.partial ? ', partial' : ''}, ${Date.now() - started}ms)`,
  )
})

onStateExtras(ID, async c => {
  if (!c.board) return undefined
  const boardDay = c.board.day
  return stateOf(boardDay, await getCloud(boardDay), c.board)
})

// ------------------------------------------------------------------ routes

function requireUser(req: FeatureReq): string {
  if (!req.userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in and play the board to see the word cloud.',
    )
  }
  return req.userId
}

registerRoute(WordCloudEndpoint.Cloud, 'GET', async req => {
  const userId = requireUser(req)
  if (await rateLimited('read', userId, READS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const boardDay = req.postDay - 1
  const board = await getBoard(boardDay)
  if (!board) throw new FeatureError(404, 'no_board', 'No board for this post.')
  const isMod = await isModerator(req.username)
  if (!isMod) {
    const stored = await getGuess(req.postDay, userId)
    if (!stored || stored.status === 'playing') {
      throw new FeatureError(
        403,
        'game_over',
        'Finish the board first: the word cloud would give answers away.',
      )
    }
  }
  const cloud = await getCloud(boardDay)
  if (!cloud) {
    throw new FeatureError(
      404,
      'not_found',
      'There is no word cloud for this board.',
    )
  }
  const enough = cloud.answers >= WORD_CLOUD_MIN_ANSWERS
  const words: WordCloudWord[] = []
  if (enough) {
    for (const w of visibleWords(cloud, removedTileWords(board))) {
      // The moderators' custom blocklist (reports) applies to shown words too; fail closed.
      let blocked = true
      try {
        blocked = await isCustomBlocked(w.word)
      } catch (err) {
        console.error('word-cloud: custom blocklist check failed', err)
      }
      if (!blocked) words.push({word: w.word, count: w.count})
    }
  }
  const rsp: WordCloudRsp = {
    boardDay,
    prompt: cloud.prompt || board.prompt,
    seeded: board.seeded,
    answers: cloud.answers,
    words,
    removed: enough
      ? cloud.words.filter(w => cloud.removed.includes(w.key)).length
      : 0,
    isMod,
  }
  return rsp
})

registerRoute(WordCloudEndpoint.Remove, 'POST', async req => {
  const userId = requireUser(req)
  if (!(await isModerator(req.username))) {
    throw new FeatureError(403, 'blocked', 'Only moderators can do that.')
  }
  if (await rateLimited('remove', userId, REMOVES_PER_MINUTE)) {
    throw new FeatureError(429, 'rate_limited', 'Slow down a little.')
  }
  const raw = req.body.word
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new FeatureError(400, 'empty', 'Missing word.')
  }
  if (raw.length > MAX_WORD_INPUT) {
    throw new FeatureError(400, 'too_long', 'That word is too long.')
  }
  const wanted = displayForm(raw.trim())
  const wantedKey = normalise(wanted)
  const boardDay = req.postDay - 1
  const key = WK.day(boardDay)
  const hidden = removedTileWords(await getBoard(boardDay))
  for (let attempt = 0; attempt < 3; attempt++) {
    const tx = await redis.watch(key)
    const cloud = parseCloud(await redis.get(key))
    const hit = cloud?.words.find(
      w => w.word === wanted || w.key === wanted || w.key === wantedKey,
    )
    if (!cloud || !hit) {
      await tx.unwatch()
      throw new FeatureError(
        404,
        'not_found',
        'That word is not in the word cloud.',
      )
    }
    if (cloud.removed.includes(hit.key)) {
      await tx.unwatch()
      const rsp: WordCloudRemoveRsp = {
        ok: true,
        words: visibleWords(cloud, hidden).length,
        removed: cloud.removed.length,
      }
      return rsp
    }
    const next: StoredCloud = {...cloud, removed: [...cloud.removed, hit.key]}
    let out: unknown[] | null = null
    try {
      await tx.multi()
      await tx.set(key, JSON.stringify(next), {
        expiration: new Date(Date.now() + DAY_TTL_SECONDS * 1000),
      })
      out = await tx.exec()
    } catch (err) {
      console.error('word-cloud: remove transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('word-cloud: discard failed', discardErr)
      }
    }
    if (!Array.isArray(out) || out.length === 0) continue
    console.log(
      `word-cloud: u/${req.username ?? '?'} removed "${hit.key}" from day ${boardDay}`,
    )
    const rsp: WordCloudRemoveRsp = {
      ok: true,
      words: visibleWords(next, hidden).length,
      removed: next.removed.length,
    }
    return rsp
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'That collided with another change. Please try again.',
  )
})

// Feature "word-cloud": the most-used words in the raw answers behind the viewed post's board
// (the board's source day), built once at rollover. Contract for StateRsp.extras['word-cloud']
// and the api/f/word-cloud/* endpoints, plus the pure, deterministic cloud layout the client
// renders (sized spans, no external libraries).
import {fnv1a} from '../util.ts'

export const WordCloudEndpoint = {
  /** GET: the cloud of the viewed post's board. The player's game must be over (mods: always). */
  Cloud: 'api/f/word-cloud/cloud',
  /** POST {word} — moderators only: hides one word from the viewed post's cloud. */
  Remove: 'api/f/word-cloud/remove',
} as const

/** Words kept per cloud (most used first). */
export const WORD_CLOUD_MAX_WORDS = 60
/** Fewer valid answers than this and no cloud is shown (too little to say anything). */
export const WORD_CLOUD_MIN_ANSWERS = 5
/** Number of font-size tiers the layout assigns (1 = smallest). */
export const WORD_CLOUD_SIZES = 6
/** Number of colour tones the layout assigns. */
export const WORD_CLOUD_TONES = 5

/** StateRsp.extras['word-cloud']: a small summary, so the client knows whether to offer it. */
export type WordCloudState = {
  /** Day whose answers built the board (post day - 1). */
  boardDay: number
  /** Visible words in the stored cloud (0 = nothing to show). */
  words: number
  /** Answers that passed moderation and were counted. */
  answers: number
}

export type WordCloudWord = {
  /** Display form (lower case, as most players typed it). */
  word: string
  /** Number of answers that used the word (each answer counts a word once). */
  count: number
}

export type WordCloudRsp = {
  boardDay: number
  prompt: string
  /** True when the board itself was seeded; the cloud still comes from the real answers. */
  seeded: boolean
  /** Answers that passed moderation and were counted. */
  answers: number
  /** Most used first; ties alphabetical. */
  words: WordCloudWord[]
  /** Words hidden by moderators (count only). */
  removed: number
  isMod: boolean
}

export type WordCloudRemoveReq = {word: string}
export type WordCloudRemoveRsp = {ok: true; words: number; removed: number}

/** A word placed in the cloud. */
export type CloudItem = WordCloudWord & {
  /** 1..WORD_CLOUD_SIZES font-size tier. */
  size: number
  /** 0..WORD_CLOUD_TONES-1 colour tone. */
  tone: number
  /** 1-based popularity rank (1 = most used). */
  rank: number
}

/** FNV-1a 32-bit hash: stable across runs and platforms. */
export {fnv1a as cloudHash}

/** Font-size tier for `count` on a square-root scale between `min` and `max`. */
export function sizeTier(count: number, min: number, max: number): number {
  if (!Number.isFinite(count) || max <= min)
    return Math.ceil(WORD_CLOUD_SIZES / 2)
  const lo = Math.sqrt(Math.max(0, min))
  const hi = Math.sqrt(max)
  const t = (Math.sqrt(Math.max(min, Math.min(max, count))) - lo) / (hi - lo)
  return 1 + Math.round(t * (WORD_CLOUD_SIZES - 1))
}

/** Most used first, ties alphabetical (the order of WordCloudRsp.words). */
export function byPopularity(a: WordCloudWord, b: WordCloudWord): number {
  return b.count - a.count || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0)
}

/**
 * Deterministic cloud layout: the same words always give the same picture. Words are ranked by
 * count, sized on a square-root scale and placed centre-out (the biggest word in the middle, the
 * next ones alternating either side, the hash of each word deciding the side), so a
 * flex-wrapped, centred row of spans reads as a cloud.
 */
export function layoutCloud(words: readonly WordCloudWord[]): CloudItem[] {
  const clean = words
    .filter(
      w =>
        !!w &&
        typeof w.word === 'string' &&
        w.word.length > 0 &&
        Number.isFinite(w.count) &&
        w.count > 0,
    )
    .slice()
    .sort(byPopularity)
    .slice(0, WORD_CLOUD_MAX_WORDS)
  if (clean.length === 0) return []
  const max = clean[0]?.count ?? 1
  const min = clean[clean.length - 1]?.count ?? 1
  const left: CloudItem[] = []
  const right: CloudItem[] = []
  clean.forEach((w, i) => {
    const h = fnv1a(w.word)
    const item: CloudItem = {
      word: w.word,
      count: w.count,
      size: sizeTier(w.count, min, max),
      tone: h % WORD_CLOUD_TONES,
      rank: i + 1,
    }
    if (i === 0) {
      right.push(item)
      return
    }
    // Keep both sides balanced; the hash only breaks the tie, so it still looks organic.
    const goRight =
      right.length < left.length ||
      (right.length === left.length && (h & 1) === 1)
    if (goRight) right.push(item)
    else left.unshift(item)
  })
  return [...left, ...right]
}

/** "1 answer" / "12 answers". */
export function wordCloudCountText(count: number): string {
  const n = Math.max(0, Math.round(count))
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'answer' : 'answers'}`
}

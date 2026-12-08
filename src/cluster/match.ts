import {answerKey} from './cluster.ts'
import {editDistance, similar} from './distance.ts'
import {normalise, tokens} from './normalise.ts'
import {canonical} from './synonyms.ts'

type MatchTile = {key: string; aliases: readonly string[]}

/** Tokens shorter than this never count toward containment matches. */
const MIN_TOKEN_LEN = 3

/** Filler words of length >= 3 that must not drive a containment match. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'and',
  'the',
  'for',
  'with',
  'not',
  'but',
  'you',
  'your',
  'her',
  'his',
  'its',
  'our',
  'their',
  'are',
  'was',
  'from',
  'that',
  'this',
  'all',
  'any',
  'out',
  'off',
  'too',
  'very',
  'just',
  'get',
  'got',
  'have',
  'has',
  'some',
  'into',
  'onto',
  'like',
  'really',
  'thing',
  'stuff',
])

/**
 * Words a guess may add to an answer ("cold beer" for "beer"). Any other
 * extra word would let a player test two answers for one strike ("pizza beer").
 */
const MODIFIERS: ReadonlySet<string> = new Set([
  'cold',
  'warm',
  'fresh',
  'big',
  'small',
  'little',
  'tiny',
  'huge',
  'giant',
  'new',
  'old',
  'good',
  'bad',
  'more',
  'extra',
  'own',
  'favorite',
  'whole',
  'entire',
  'lot',
  'daily',
  'late',
  'early',
])

function compact(s: string): string {
  return s.replaceAll(' ', '')
}

function contentTokens(norm: string): string[] {
  return tokens(norm).filter(
    (t: string) => t.length >= MIN_TOKEN_LEN && !STOP_WORDS.has(t),
  )
}

/**
 * Tile aliases plus their re-keyed forms, so boards stored before a
 * normalisation change still match ("staring" stored, "stare" guessed).
 */
function aliasesOf(tile: MatchTile): string[] {
  const out: string[] = []
  for (const a of [tile.key, ...tile.aliases]) {
    if (a.length === 0) continue
    out.push(a)
    const rekeyed = canonical(normalise(a))
    if (rekeyed.length > 0) out.push(rekeyed)
  }
  return [...new Set(out)]
}

/** Edit distance between key and alias if they are `similar` (as-is or with spaces removed), else null. */
function fuzzyDistance(key: string, alias: string): number | null {
  if (similar(key, alias)) return editDistance(key, alias)
  const ck = compact(key)
  const ca = compact(alias)
  if (similar(ck, ca)) return editDistance(ck, ca)
  return null
}

/**
 * Containment score: fraction of the longer side's content tokens covered by the
 * shorter side, or 0 when no containment match. Tokens must match exactly (after
 * normalisation): fuzzy tokens let "walking" hit "washing machine".
 */
function containment(guessKey: string, aliasKey: string): number {
  // One-word vs one-word is the fuzzy step's job; containment needs a phrase.
  if (tokens(guessKey).length < 2 && tokens(aliasKey).length < 2) return 0
  const guessTokens = contentTokens(guessKey)
  const aliasTokens = contentTokens(aliasKey)
  if (guessTokens.length === 0 || aliasTokens.length === 0) return 0
  const guessIsShorter = guessTokens.length <= aliasTokens.length
  const shorter = guessIsShorter ? guessTokens : aliasTokens
  const longer = guessIsShorter ? aliasTokens : guessTokens
  if (!shorter.every(t => longer.includes(t))) return 0
  if (!guessIsShorter) {
    // Guess adds words to the answer: only plain modifiers are allowed.
    const extra = guessTokens.filter(t => !aliasTokens.includes(t))
    if (!extra.every(t => MODIFIERS.has(t))) return 0
  }
  return shorter.length / longer.length
}

/** Returns the index of the tile the guess matches, or -1. */
export function matchGuess(guess: string, tiles: readonly MatchTile[]): number {
  const key = answerKey(guess)
  if (!key) return -1
  const ck = compact(key)
  const lists = tiles.map(aliasesOf)

  for (let i = 0; i < lists.length; i++) {
    if (lists[i]?.some(a => a === key || compact(a) === ck)) return i
  }

  let best = -1
  let bestDist = Number.POSITIVE_INFINITY
  for (let i = 0; i < lists.length; i++) {
    for (const alias of lists[i] ?? []) {
      const d = fuzzyDistance(key, alias)
      if (d !== null && d < bestDist) {
        best = i
        bestDist = d
      }
    }
  }
  if (best >= 0) return best

  let bestScore = 0
  for (let i = 0; i < lists.length; i++) {
    for (const alias of lists[i] ?? []) {
      const score = containment(key, alias)
      if (score > bestScore) {
        best = i
        bestScore = score
      }
    }
  }
  return best
}

/** True when the guess equals or is `similar` to a previously missed key. */
export function isRepeatMiss(
  guess: string,
  missKeys: readonly string[],
): boolean {
  const key = answerKey(guess)
  if (!key) return false
  const ck = compact(key)
  return missKeys.some(m => m === key || compact(m) === ck || similar(m, key))
}

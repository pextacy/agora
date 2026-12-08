/**
 * Text normalisation for answer clustering and guess matching.
 * Pure module: no Devvit, no Node APIs, no I/O.
 */

/** Leading words dropped from a normalised answer. */
const LEADING_STOP = new Set(['a', 'an', 'the', 'my', 'your', 'our', 'some'])

/** Irregular plural -> singular. */
const IRREGULAR: Readonly<Record<string, string>> = {
  children: 'child',
  people: 'person',
  men: 'man',
  women: 'woman',
  mice: 'mouse',
  feet: 'foot',
  teeth: 'tooth',
  geese: 'goose',
  // -ves -> -f / -fe (common list)
  wolves: 'wolf',
  leaves: 'leaf',
  loaves: 'loaf',
  thieves: 'thief',
  shelves: 'shelf',
  halves: 'half',
  calves: 'calf',
  elves: 'elf',
  scarves: 'scarf',
  hooves: 'hoof',
  knives: 'knife',
  wives: 'wife',
  lives: 'life',
  // -oes -> -o
  potatoes: 'potato',
  tomatoes: 'tomato',
  heroes: 'hero',
  echoes: 'echo',
  mangoes: 'mango',
  volcanoes: 'volcano',
  mosquitoes: 'mosquito',
  dominoes: 'domino',
  torpedoes: 'torpedo',
  quizzes: 'quiz',
}

/** Words that look plural but must not be changed. */
const INVARIANT = new Set([
  'news',
  'series',
  'species',
  'means',
  'lens',
  'atlas',
  'canvas',
  'christmas',
  'texas',
  'chaos',
  'pancreas',
])

/** Singular stems ending in -ie, so "-ies" plural keeps the "ie". */
const IE_STEMS = new Set([
  'cookie',
  'movie',
  'pie',
  'tie',
  'lie',
  'die',
  'zombie',
  'hippie',
  'selfie',
  'rookie',
  'brownie',
  'smoothie',
  'calorie',
  'genie',
  'goalie',
  'hoodie',
  'sweetie',
  'prairie',
  'collie',
  'beanie',
  'auntie',
  'veggie',
  'freebie',
  'birdie',
  'budgie',
  'boogie',
  'roomie',
  'foodie',
  'newbie',
  'groupie',
  'pixie',
  'kiddie',
])

/** Singular stems ending in -s whose plural is "-ses". */
const SES_STEMS = new Set([
  'bus',
  'gas',
  'lens',
  'virus',
  'bonus',
  'campus',
  'circus',
  'cactus',
  'census',
  'iris',
  'atlas',
  'canvas',
  'walrus',
  'octopus',
  'platypus',
  'hippopotamus',
  'chorus',
  'genius',
  'status',
  'fetus',
  'plus',
  'christmas',
])

/** Ligatures / letters that NFKD does not decompose. */
const LETTER_FOLD: Readonly<Record<string, string>> = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ı: 'i',
}

/** Latin-style combining diacritics (other scripts' marks are kept). */
const DIACRITICS = /[̀-ͯ᪰-᫿᷀-᷿⃐-⃿︠-︯]/g
const APOSTROPHES = /['‘’‛ʼʹ`´′]/g
const NON_WORD = /[^\p{L}\p{N}\p{M}]+/gu
const FOLDABLE = /[ßæœøłđðþı]/g

export function singularise(word: string): string {
  const w = word
  const irregular = IRREGULAR[w]
  if (irregular !== undefined) return irregular
  if (INVARIANT.has(w) || w.length <= 3) return w
  if (w.endsWith('ies')) {
    const ie = w.slice(0, -1)
    if (IE_STEMS.has(ie)) return ie
    if (w.length > 4) return `${w.slice(0, -3)}y`
    return ie
  }
  if (w.endsWith('es')) {
    const stem = w.slice(0, -2)
    if (stem.endsWith('s')) {
      if (stem.endsWith('ss') || SES_STEMS.has(stem)) return stem
      return w.slice(0, -1)
    }
    if (stem.endsWith('z')) {
      return stem.endsWith('zz') ? stem : w.slice(0, -1)
    }
    if (stem.endsWith('x') || stem.endsWith('sh')) return stem
    if (stem.endsWith('ch')) {
      return w.endsWith('aches') ? w.slice(0, -1) : stem
    }
  }
  if (
    w.endsWith('s') &&
    !w.endsWith('ss') &&
    !w.endsWith('us') &&
    !w.endsWith('is')
  ) {
    return w.slice(0, -1)
  }
  return w
}

/** Irregular verb forms -> base form (past tense / participles people type as answers). */
const IRREGULAR_VERB: Readonly<Record<string, string>> = {
  slept: 'sleep',
  overslept: 'oversleep',
  ate: 'eat',
  eaten: 'eat',
  ran: 'run',
  went: 'go',
  gone: 'go',
  bought: 'buy',
  forgot: 'forget',
  forgotten: 'forget',
  lost: 'lose',
  took: 'take',
  taken: 'take',
  made: 'make',
  wrote: 'write',
  written: 'write',
  drove: 'drive',
  driven: 'drive',
  swam: 'swim',
  sang: 'sing',
  began: 'begin',
  fell: 'fall',
  fallen: 'fall',
  kept: 'keep',
  woke: 'wake',
  wore: 'wear',
  broke: 'break',
  broken: 'break',
  spoke: 'speak',
  drank: 'drink',
  gave: 'give',
  given: 'give',
  came: 'come',
  told: 'tell',
  sold: 'sell',
  thought: 'think',
  brought: 'bring',
  caught: 'catch',
  taught: 'teach',
  fought: 'fight',
  threw: 'throw',
  thrown: 'throw',
  grew: 'grow',
  knew: 'know',
  flew: 'fly',
  drew: 'draw',
  hid: 'hide',
  sat: 'sit',
  stood: 'stand',
  met: 'meet',
  paid: 'pay',
  said: 'say',
  spent: 'spend',
  sent: 'send',
  built: 'build',
  hung: 'hang',
  dug: 'dig',
  stuck: 'stick',
  won: 'win',
  chose: 'choose',
  froze: 'freeze',
  rode: 'ride',
  shook: 'shake',
  stole: 'steal',
  lying: 'lie',
  dying: 'die',
  tying: 'tie',
  changing: 'change',
  changed: 'change',
  arranging: 'arrange',
  arranged: 'arrange',
}

/** -ing / -ed words that are nouns or adjectives in their own right; never stemmed. */
const STEM_KEEP = new Set([
  'boxing',
  'dressing',
  'ceiling',
  'evening',
  'morning',
  'wedding',
  'pudding',
  'clothing',
  'icing',
  'stuffing',
  'frosting',
  'seasoning',
  'bedding',
  'lightning',
  'sibling',
  'darling',
  'viking',
  'herring',
  'nothing',
  'something',
  'anything',
  'everything',
  'hundred',
  'naked',
  'wicked',
  'sacred',
  'kindred',
])

const VOWEL = /[aeiouy]/
const isVowel = (c: string | undefined): boolean =>
  c !== undefined && 'aeiou'.includes(c)

/** Endings after which a stripped "-ing"/"-ed" never needs its "e" back (listen, open, visit, travel). */
const NO_E_ENDINGS = [
  'en',
  'er',
  'el',
  'et',
  'on',
  'om',
  'an',
  'al',
  'or',
  'it',
]

/** Restores a dropped final "e" after stripping -ing/-ed: stare, dance, charge, drive, upvote. */
function restoreE(stem: string): string {
  const last = stem.at(-1) ?? ''
  const before = stem.at(-2)
  if (last === 'v') return `${stem}e`
  if (last === 'z' && before !== 'z') return `${stem}e`
  if ((last === 'c' || last === 'g') && !isVowel(before)) {
    return before === 'n' && last === 'g' ? stem : `${stem}e`
  }
  if (last === 'u') return `${stem}e`
  const cvc =
    !isVowel(last) &&
    !'wxy'.includes(last) &&
    isVowel(before) &&
    !isVowel(stem.at(-3)) &&
    stem.at(-3) !== undefined
  if (!cvc) return stem
  const tail = stem.slice(-2)
  const minLen = tail === 'en' || tail === 'er' || tail === 'el' ? 4 : 5
  if (stem.length >= minLen && NO_E_ENDINGS.includes(tail)) return stem
  return `${stem}e`
}

/** Undoubles a final consonant left by -ing/-ed (running -> run), keeping ll/ss/zz. */
function undouble(stem: string): string | null {
  const last = stem.at(-1)
  if (last === undefined || last !== stem.at(-2) || isVowel(last)) return null
  if (last === 'l' || last === 's' || last === 'z') return stem
  return stem.slice(0, -1)
}

/** Light verb stemming: -ing / -ed forms -> base form, so "staring" meets "stare". */
export function stemVerb(word: string): string {
  const irregular = IRREGULAR_VERB[word]
  if (irregular !== undefined) return irregular
  if (STEM_KEEP.has(word)) return word
  let stem: string
  if (word.endsWith('ing')) {
    stem = word.slice(0, -3)
  } else if (word.endsWith('ied') && word.length > 4) {
    return `${word.slice(0, -3)}y`
  } else if (word.endsWith('ed') && !word.endsWith('eed')) {
    stem = word.slice(0, -2)
  } else {
    return word
  }
  if (stem.length < 3 || !VOWEL.test(stem)) return word
  return undouble(stem) ?? restoreE(stem)
}

export function normalise(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return ''
  let s = raw.normalize('NFKD').replace(DIACRITICS, '').toLowerCase()
  s = s.replace(FOLDABLE, c => LETTER_FOLD[c] ?? c)
  s = s.replace(/&/g, ' and ').replace(APOSTROPHES, '')
  s = s.replace(NON_WORD, ' ').normalize('NFC')
  const words = tokens(s)
  while (words.length > 0 && LEADING_STOP.has(words[0] ?? '')) words.shift()
  return words.map(w => stemVerb(singularise(w))).join(' ')
}

const CONTROL = /[\p{Cc}​‎‏‪-‮⁠⁦-⁩﻿]/gu

export function cleanDisplay(raw: string): string {
  if (typeof raw !== 'string') return ''
  const s = raw.replace(CONTROL, ' ').replace(/\s+/gu, ' ').trim()
  const first = s.codePointAt(0)
  if (first === undefined) return ''
  const head = String.fromCodePoint(first)
  const upper = head.toUpperCase()
  if (upper === head || [...upper].length !== 1) return s
  return upper + s.slice(head.length)
}

export function tokens(norm: string): string[] {
  return norm.split(/\s+/u).filter(t => t.length > 0)
}

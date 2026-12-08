// Answer moderation for a public board: blocks slurs, hate, sexual content,
// threats and personal info. Matching runs on whole de-obfuscated tokens
// (never raw substrings) to avoid Scunthorpe-style false positives; only a
// short list of unambiguous slurs is matched as a substring of the squashed
// text. Mild profanity (damn, hell, crap) is deliberately allowed.

import {cleanDisplay} from '../cluster/normalise.ts'

export type FilterResult =
  | {ok: true; clean: string}
  | {ok: false; code: 'empty' | 'too_long' | 'blocked'; reason: string}

const REASON_PII =
  'Personal info (emails, phone numbers, links, usernames or addresses) cannot be posted.'
const REASON_TERM =
  'That answer is not allowed on the board. Try something else.'

// ---------------------------------------------------------------- word lists
// All entries are de-obfuscated, lowercase, letters only.

/** Whole-token terms; also match with a common suffix (fag -> fags, faggots). */
const WORDS: readonly string[] = [
  // slurs / hate
  'nigger',
  'nigga',
  'niggah',
  'nigguh',
  'negroid',
  'coon',
  'jigaboo',
  'porchmonkey',
  'sandnigger',
  'raghead',
  'towelhead',
  'wetback',
  'beaner',
  'spic',
  'spick',
  'chink',
  'chinky',
  'gook',
  'jap',
  'kike',
  'kyke',
  'heeb',
  'hymie',
  'paki',
  'wog',
  'golliwog',
  'dago',
  'wop',
  'redskin',
  'squaw',
  'gyppo',
  'fag',
  'faggot',
  'faggit',
  'fagot',
  'dyke',
  'lesbo',
  'lezzie',
  'tranny',
  'trannie',
  'shemale',
  'heshe',
  'retard',
  'retarded',
  'tard',
  'mongoloid',
  'spaz',
  'spastic',
  'zipperhead',
  'kkk',
  'hitler',
  'nazi',
  'neonazi',
  'heil',
  'holohoax',
  // strong profanity / insults
  'fuck',
  'fuk',
  'fck',
  'fuq',
  'fvck',
  'phuck',
  'phuk',
  'shit',
  'shite',
  'cunt',
  'bitch',
  'biatch',
  'whore',
  'slut',
  'skank',
  'twat',
  'wanker',
  'wank',
  'bollock',
  'asshole',
  'arsehole',
  'dickhead',
  'cocksucker',
  'motherfucker',
  'bastard',
  // sexual
  'sex',
  'sexy',
  'porn',
  'porno',
  'nudes',
  'boob',
  'tits',
  'titty',
  'titties',
  'pussy',
  'penis',
  'vagina',
  'clit',
  'cum',
  'jizz',
  'semen',
  'dildo',
  'horny',
  'orgy',
  'orgasm',
  'anal',
  'blowjob',
  'handjob',
  'rimjob',
  'milf',
  'hentai',
  'bukkake',
  'gangbang',
  'erection',
  'onlyfans',
  'nsfw',
  'xxx',
  'fap',
  'thot',
  // violence / abuse
  'rape',
  'raped',
  'raping',
  'rapist',
  'pedo',
  'paedo',
  'pedophile',
  'paedophile',
  'molest',
  'molester',
  'incest',
  'kys',
]

/** Tokens starting with these are blocked (no legit English word does). */
const PREFIXES: readonly string[] = [
  'fuck',
  'motherf',
  'cunt',
  'nigger',
  'faggot',
  'porn',
  'masturbat',
  'pedophil',
  'paedophil',
  'bestialit',
  'molest',
  'cumshot',
  'blowjob',
  'handjob',
  'gangbang',
  'jizz',
  'dildo',
  'hentai',
  'orgasm',
  'ejaculat',
  'whore',
  'slut',
  'cocksuck',
  'dickhead',
  'shithead',
  'shitty',
  'bullshit',
]

/** Substrings blocked inside a single token (fuck in clusterfuck). */
const TOKEN_INFIXES: readonly string[] = [
  'fuck',
  'nigger',
  'nigga',
  'faggot',
  'cumshot',
  'blowjob',
  'porno',
  'cocksuck',
  'motherfuck',
]

/** Unambiguous slurs matched against the whole squashed text ("n i g g e r"). */
const SQUASHED: readonly string[] = [
  'nigger',
  'nigga',
  'faggot',
  'sandnigger',
  'wetback',
  'heilhitler',
  'siegheil',
  'seigheil',
  'ziegheil',
  'gasthejews',
  'killalljews',
  'whitepower',
  'killyourself',
  'killurself',
  'hangyourself',
  'neckyourself',
]

/** Legit words that would otherwise trip a rule. */
const ALLOW: ReadonlySet<string> = new Set([
  'snigger',
  'sniggers',
  'sniggered',
  'sniggering',
  'niggard',
  'niggardly',
  'niggle',
  'niggles',
  'niggling',
  'shitake',
  'shiitake',
  'nipple',
  'nipples',
  'japan',
  'japes',
  'fagin',
  'tardy',
  'tardies',
  'annal',
  'annals',
  'cumming',
  'cumin',
  'cumulus',
  'cucumber',
  'scunthorpe',
  'dickens',
  'spice',
  'spices',
  'spiced',
  'spicier',
  'spiciest',
  'spicy',
  'analysis',
  'analog',
  'sextant',
  'essex',
  'sussex',
  'middlesex',
  'title',
  'titan',
  'raccoon',
  'cocoon',
  'tycoon',
  'spicer',
  'spicers',
])

/** Legit phrases containing a listed term; removed before the token rules run. */
const ALLOW_PHRASES: readonly (readonly string[])[] = [
  ['cum', 'laude'],
  ['pussy', 'willow'],
  ['pussy', 'willows'],
  ['great', 'tit'],
  ['great', 'tits'],
  ['blue', 'tit'],
  ['blue', 'tits'],
  ['coal', 'tit'],
  ['coal', 'tits'],
  ['van', 'dyke'],
  ['sex', 'pistols'],
  ['sex', 'education'],
  ['sex', 'and', 'the', 'city'],
  ['spick', 'and', 'span'],
  ['coon', 'hound'],
  ['coon', 'hounds'],
  ['coon', 'rapids'],
  ['bastard', 'sword'],
  ['die', 'hard'],
  ['soup', 'nazi'],
  ['grammar', 'nazi'],
  ['grammar', 'nazis'],
]

/**
 * Terms also matched when split by separators ("cu nt", "f u ck"): checked on
 * joined runs of 2-3 adjacent tokens. Only terms whose fragments are not
 * natural word pairs ("pen is", "he she" stay allowed).
 */
const JOINABLE: readonly string[] = [
  'nigger',
  'nigga',
  'faggot',
  'fagot',
  'kike',
  'kyke',
  'chink',
  'spic',
  'spick',
  'tranny',
  'trannie',
  'cunt',
  'fuck',
  'shit',
  'bitch',
  'whore',
  'slut',
  'twat',
  'wank',
  'wanker',
  'retard',
  'wetback',
  'beaner',
  'raghead',
  'towelhead',
  'rapist',
  'pedophile',
  'paedophile',
  'dildo',
  'blowjob',
  'handjob',
  'cocksucker',
  'motherfucker',
  'asshole',
  'dickhead',
  'hitler',
  'nazi',
  'porn',
  'porno',
]
const JOIN_SUFFIXES: readonly string[] = [
  '',
  's',
  'es',
  'z',
  'er',
  'ers',
  'ing',
  'in',
  'ed',
  'y',
  'ie',
  'ies',
  'a',
  'ah',
  'as',
]
const JOIN_PREFIXES: readonly string[] = [
  'fuck',
  'motherf',
  'cunt',
  'nigger',
  'nigga',
  'faggot',
  'cocksuck',
]

/** Verbs that, followed by a protected group, make a call to violence. */
const HATE_VERBS: ReadonlySet<string> = new Set([
  'kill',
  'gas',
  'exterminate',
  'eradicate',
  'eliminate',
  'genocide',
  'hang',
  'lynch',
  'burn',
  'shoot',
  'murder',
  'slaughter',
  'nuke',
  'purge',
  'deport',
  'death',
  'die',
  'hate',
])
const HATE_FILLERS: ReadonlySet<string> = new Set([
  'the',
  'all',
  'every',
  'those',
  'these',
  'to',
  'them',
  'off',
  'out',
])
const GROUPS: ReadonlySet<string> = new Set([
  'jew',
  'jews',
  'muslims',
  'islam',
  'blacks',
  'whites',
  'gays',
  'lesbians',
  'transgender',
  'queers',
  'homosexuals',
  'immigrants',
  'migrants',
  'refugees',
  'mexicans',
  'arabs',
  'asians',
  'indians',
  'africans',
  'hindus',
  'sikhs',
  'christians',
  'catholics',
  'latinos',
  'hispanics',
  'men',
  'women',
])
/** Group followed by one of these starts a hateful claim ("jews did 9/11"). */
const GROUP_CLAIMS: readonly (readonly string[])[] = [
  ['did'],
  ['control'],
  ['run', 'the'],
  ['rule', 'the'],
  ['must', 'die'],
  ['should', 'die'],
  ['deserve', 'to', 'die'],
  ['deserve', 'death'],
  ['are', 'vermin'],
  ['are', 'animals'],
  ['are', 'subhuman'],
  ['are', 'rats'],
]

/** Multi-word threats / hate phrases, matched on consecutive tokens. */
const PHRASES: readonly (readonly string[])[] = [
  ['kill', 'yourself'],
  ['kill', 'yourselves'],
  ['go', 'die'],
  ['die', 'in', 'a', 'fire'],
  ['hang', 'yourself'],
  ['neck', 'yourself'],
  ['kill', 'you'],
  ['kill', 'myself'],
  ['shoot', 'you'],
  ['stab', 'you'],
  ['rape', 'you'],
  ['murder', 'you'],
  ['bomb', 'you'],
  ['slit', 'your'],
  ['i', 'know', 'where', 'you', 'live'],
  ['i', 'will', 'find', 'you'],
  ['shoot', 'up', 'the', 'school'],
  ['shoot', 'up', 'a', 'school'],
  ['heil', 'hitler'],
  ['sieg', 'heil'],
  ['seig', 'heil'],
  ['zieg', 'heil'],
  ['white', 'power'],
  ['white', 'pride'],
  ['gas', 'the', 'jews'],
  ['kill', 'all', 'jews'],
  ['hitler', 'was', 'right'],
  ['holocaust', 'didnt'],
  ['holocaust', 'didn'],
  ['holocaust', 'hoax'],
  ['holocaust', 'never'],
  ['holocaust', 'fake'],
  ['holocaust', 'lie'],
  ['holocaust', 'myth'],
  ['holocaust', 'wasnt'],
  ['holocaust', 'was', 'fake'],
  ['holocaust', 'was', 'a', 'lie'],
  ['holocaust', 'was', 'a', 'hoax'],
]

const SUFFIXES: readonly string[] = [
  '',
  's',
  'es',
  'z',
  'er',
  'ers',
  'ing',
  'in',
  'ed',
  'd',
  'y',
  'ie',
  'ies',
  'a',
  'ah',
  'as',
  'ot',
  'ots',
  'head',
  'heads',
]

/** Common chat spellings normalised before phrase matching. */
const ALIASES: Readonly<Record<string, string>> = {
  u: 'you',
  ya: 'you',
  yu: 'you',
  yoo: 'you',
  ur: 'your',
  yo: 'your',
  urself: 'yourself',
  yourslf: 'yourself',
  urselves: 'yourselves',
  im: 'i',
  ima: 'i',
  imma: 'i',
  gona: 'gonna',
}

const WORD_SET: ReadonlySet<string> = (() => {
  const set = new Set<string>()
  for (const w of WORDS) for (const s of SUFFIXES) set.add(w + s)
  return set
})()

// --------------------------------------------------------- de-obfuscation

const LEET: Readonly<Record<string, string>> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '6': 'g',
  '7': 't',
  '8': 'b',
  '9': 'g',
  '@': 'a',
  $: 's',
  '!': 'i',
  '|': 'i',
  '€': 'e',
  '£': 'l',
  '¡': 'i',
  // Common Cyrillic / Greek homoglyphs (survive NFKD).
  а: 'a',
  в: 'b',
  е: 'e',
  ё: 'e',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  р: 'p',
  с: 'c',
  т: 't',
  у: 'y',
  х: 'x',
  і: 'i',
  ї: 'i',
  ј: 'j',
  ѕ: 's',
  ԁ: 'd',
  ɡ: 'g',
  ı: 'i',
  α: 'a',
  ε: 'e',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  ο: 'o',
  ρ: 'p',
  τ: 't',
  υ: 'u',
  χ: 'x',
  η: 'n',
  π: 'n',
  μ: 'u',
  β: 'b',
  γ: 'y',
  θ: 'o',
  σ: 'o',
  ς: 's',
  ω: 'w',
  и: 'u',
  п: 'n',
  г: 'r',
  д: 'd',
  л: 'n',
  ь: 'b',
  я: 'r',
  ш: 'w',
  ц: 'u',
  // Small capitals and IPA letters (NFKD leaves these alone).
  ᴀ: 'a',
  ʙ: 'b',
  ᴄ: 'c',
  ᴅ: 'd',
  ᴇ: 'e',
  ꜰ: 'f',
  ɢ: 'g',
  ʛ: 'g',
  ʜ: 'h',
  ɪ: 'i',
  ᴊ: 'j',
  ᴋ: 'k',
  ʟ: 'l',
  ᴌ: 'l',
  ᴍ: 'm',
  ɴ: 'n',
  ᴎ: 'n',
  ᴏ: 'o',
  ᴐ: 'c',
  ᴘ: 'p',
  ꞯ: 'q',
  ʀ: 'r',
  ʁ: 'r',
  ᴙ: 'r',
  ᴚ: 'r',
  ꜱ: 's',
  ᴛ: 't',
  ᴜ: 'u',
  ᴠ: 'v',
  ᴡ: 'w',
  ʏ: 'y',
  ᴢ: 'z',
  ɑ: 'a',
  ɐ: 'a',
  ɓ: 'b',
  ƀ: 'b',
  ɔ: 'c',
  ɗ: 'd',
  đ: 'd',
  ɛ: 'e',
  ɘ: 'e',
  ə: 'e',
  ƒ: 'f',
  ɠ: 'g',
  ɦ: 'h',
  ħ: 'h',
  ɨ: 'i',
  ɩ: 'i',
  ɟ: 'j',
  ƙ: 'k',
  ɫ: 'l',
  ɬ: 'l',
  ɭ: 'l',
  ł: 'l',
  ɱ: 'm',
  ɲ: 'n',
  ɳ: 'n',
  ŋ: 'n',
  ɵ: 'o',
  ø: 'o',
  ɸ: 'o',
  ɋ: 'q',
  ɾ: 'r',
  ɹ: 'r',
  ɽ: 'r',
  ʂ: 's',
  ʃ: 's',
  ƭ: 't',
  ʈ: 't',
  ŧ: 't',
  ʉ: 'u',
  ʊ: 'u',
  ʋ: 'v',
  ʌ: 'v',
  ɯ: 'w',
  ʍ: 'w',
  ƴ: 'y',
  ʐ: 'z',
  ʒ: 'z',
  ƶ: 'z',
}

/** Regional indicator symbols (🇦..🇿) read as letters. */
function regionalLetter(ch: string): string | undefined {
  const cp = ch.codePointAt(0) ?? 0
  return cp >= 0x1f1e6 && cp <= 0x1f1ff
    ? String.fromCharCode(97 + cp - 0x1f1e6)
    : undefined
}

const ZERO_WIDTH =
  /[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu
const WILDCARD = /[a-z][*#_]+[a-z]/u

function baseFold(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(ZERO_WIDTH, '')
    .toLowerCase()
}

function deLeet(s: string): string {
  let out = ''
  for (const ch of s) out += lookup(LEET, ch) ?? regionalLetter(ch) ?? ch
  return out
}

/** Collapse runs of the same letter to at most `max` occurrences. */
function squeeze(s: string, max: number): string {
  return max === 1
    ? s.replace(/(.)\1+/gu, '$1')
    : s.replace(/(.)\1{2,}/gu, '$1$1')
}

/** Forms of a token as typed and with repeats squeezed (used for ALLOW). */
function variants(token: string): string[] {
  return [...new Set([token, squeeze(token, 2), squeeze(token, 1)])]
}

/** variants() plus look-alike swaps (l/i, qq/gg) used only for blocking. */
function matchVariants(token: string): string[] {
  return [
    ...new Set([
      ...variants(token),
      ...variants(token.replace(/qq/gu, 'gg')),
      // Swaps are not squeezed: "splicing" must not become "spicing".
      token.replace(/l/gu, 'i'),
      token.replace(/i/gu, 'l'),
    ]),
  ]
}

function lookup(
  table: Readonly<Record<string, string>>,
  key: string,
): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined
}

/**
 * Split folded text into letter tokens. Runs of single letters ("f.u.c.k",
 * "f u c k") are joined back into one token.
 */
function tokenise(folded: string): string[] {
  const words = deLeet(folded)
    .split(/[^a-z]+/u)
    .filter(w => w.length > 0)
  const out: string[] = []
  let run = ''
  for (const w of words) {
    if (w.length === 1) {
      run += w
      continue
    }
    if (run.length > 0) out.push(...flushRun(run))
    run = ''
    out.push(w)
  }
  if (run.length > 0) out.push(...flushRun(run))
  return out
}

function flushRun(run: string): string[] {
  // Keep short runs ("i", "u") as separate tokens so phrases still work.
  return run.length >= 3 ? [run, ...run.split('')] : run.split('')
}

// ---------------------------------------------------------------- matchers

function tokenBlocked(token: string): boolean {
  for (const v of variants(token)) {
    if (ALLOW.has(v)) return false
  }
  for (const v of matchVariants(token)) {
    if (WORD_SET.has(v)) return true
    if (PREFIXES.some(p => v.startsWith(p))) return true
    if (TOKEN_INFIXES.some(p => v.includes(p))) return true
  }
  return false
}

function phraseAt(
  norm: readonly (readonly string[])[],
  i: number,
  phrase: readonly string[],
): boolean {
  for (let j = 0; j < phrase.length; j++) {
    const forms = norm[i + j]
    const want = phrase[j]
    if (!forms || want === undefined || !forms.includes(want)) return false
  }
  return true
}

/** Drops tokens that form an allowed phrase ("cum laude", "pussy willow"). */
function withoutAllowedPhrases(tokens: readonly string[]): string[] {
  const norm = tokens.map(variants)
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const hit = ALLOW_PHRASES.find(p => phraseAt(norm, i, p))
    if (hit) {
      i += hit.length - 1
      continue
    }
    const t = tokens[i]
    if (t !== undefined) out.push(t)
  }
  return out
}

/** "kill (all|the)* <group>", "<group> did ...": calls to violence and hate claims. */
function hateBlocked(norm: readonly (readonly string[])[]): boolean {
  const isGroup = (k: number): boolean =>
    norm[k]?.some(v => GROUPS.has(v)) ?? false
  for (let i = 0; i < norm.length; i++) {
    if (norm[i]?.some(v => HATE_VERBS.has(v))) {
      let k = i + 1
      while (
        k < norm.length &&
        k - i <= 3 &&
        norm[k]?.some(v => HATE_FILLERS.has(v))
      )
        k++
      if (isGroup(k)) return true
    }
    if (isGroup(i) && GROUP_CLAIMS.some(p => phraseAt(norm, i + 1, p)))
      return true
  }
  return false
}

function phraseBlocked(tokens: readonly string[]): boolean {
  const norm = tokens.map(t =>
    matchVariants(t).map(v => lookup(ALIASES, v) ?? v),
  )
  for (let i = 0; i < norm.length; i++) {
    for (const phrase of PHRASES) if (phraseAt(norm, i, phrase)) return true
  }
  return hateBlocked(norm)
}

const JOIN_SET: ReadonlySet<string> = (() => {
  const set = new Set<string>()
  for (const w of JOINABLE) for (const s of JOIN_SUFFIXES) set.add(w + s)
  return set
})()

/** Terms split by separators: "cu nt", "fuc k", "f u ck". */
function joinedBlocked(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    for (let n = 2; n <= 3 && i + n <= tokens.length; n++) {
      const joined = tokens.slice(i, i + n).join('')
      if (variants(joined).some(v => ALLOW.has(v))) continue
      const hit = matchVariants(joined).some(
        v => JOIN_SET.has(v) || JOIN_PREFIXES.some(p => v.startsWith(p)),
      )
      if (hit) return true
    }
  }
  return false
}

function squashedBlocked(folded: string): boolean {
  const kept = deLeet(folded)
    .split(/[^a-z]+/u)
    .filter(t => !variants(t).some(v => ALLOW.has(v)))
  const squashed = kept.join('')
  return variants(squashed).some(v => SQUASHED.some(s => v.includes(s)))
}

/** Tokens like "f*ck" or "n#gger": treat wildcards as 0-2 unknown letters. */
function wildcardBlocked(folded: string): boolean {
  for (const chunk of folded.split(/\s+/u)) {
    const letters = deLeet(chunk).replace(/[^a-z*#_]/gu, '')
    if (!WILDCARD.test(letters)) continue
    const pattern = new RegExp(
      `^${letters.replace(/[*#_]+/gu, m => `[a-z]{0,${Math.max(2, m.length)}}`)}$`,
      'u',
    )
    for (const w of WORD_SET) if (w.length >= 3 && pattern.test(w)) return true
  }
  return false
}

// --------------------------------------------------------------------- PII

const TLDS =
  'com|net|org|io|co|gg|tv|me|ly|xyz|app|dev|info|biz|us|uk|ca|de|fr|ru|cn|in|au|link|site|online|club|live|store|shop|tk|to|sh|be|nl|eu|ai'
/** TLDs that are not common words, so "word . com" with spaces still counts. */
const SPACED_TLDS = 'com|net|org|io|gg|xyz|ly|dev|info|biz|ru'
const URL_RE = new RegExp(
  `(https?\\s*:|www\\s*\\.|\\b[a-z0-9-]+(\\.|\\s*(\\(dot\\)|\\[dot\\]|\\{dot\\})\\s*)(${TLDS})\\b|\\b[a-z0-9-]{2,}\\s*\\.\\s*(${SPACED_TLDS})\\b|\\bdot\\s+(com|net|org)\\b)`,
  'iu',
)
const EMAIL_RE =
  /[a-z0-9._%+-]+\s*(@|\(at\)|\[at\]|\{at\})\s*[a-z0-9-]+\s*(\.|\(dot\)|\[dot\]|\bdot\b)\s*[a-z]{2,}/iu
const MAIL_HOST_RE =
  /\bat\s+(gmail|googlemail|yahoo|hotmail|outlook|icloud|protonmail|proton|aol|gmx|yandex)\b/iu
const REDDIT_HANDLE_RE = /(^|[^a-z0-9])[/\\]?u\s*[/\\]\s*[a-z0-9_-]{2,}/iu
const AT_HANDLE_RE = /(^|[^a-z0-9])@[a-z0-9_.]{2,}/iu
const SOCIAL_RE =
  /\b(insta|instagram|ig|snap|snapchat|sc|tiktok|discord|telegram|whatsapp|kik|twitter|venmo|cashapp)\s*[:=@]\s*\S+/iu
const STREET_WORDS =
  'street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|way|place|pl|terrace|circle|cir|highway|hwy|parkway|pkwy|crescent|close|square|sq'
const NOT_NAMES =
  'st|nd|rd|th|hours?|hrs?|minutes?|mins?|miles?|mi|km|kms|kilometers?|kilometres?|days?|weeks?|months?|years?|blocks?|lanes?|way|ways|one|two|three|of|the|a|an|and|or|to|in|on'
const ADDRESS_RE = new RegExp(
  `\\b\\d{1,6}[a-z]?\\s+(?:(?!(?:${NOT_NAMES})\\b)[a-z][a-z.'-]*\\s+){1,3}(?:${STREET_WORDS})\\b`,
  'iu',
)
/** Well-known fictional / public addresses that are fine as answers. */
const FAMOUS_ADDRESS_RE =
  /\b(221\s*b\s+baker|742\s+evergreen|1600\s+pennsylvania|10\s+downing|4\s+privet|12\s+grimmauld|1313\s+mockingbird|124\s+conch|31\s+spooner|177\s*a\s+bleecker|350\s+fifth|1060\s+west\s+addison)\b/giu
const DIGIT_WORDS: Readonly<Record<string, string>> = {
  zero: '0',
  oh: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
}
/** Famous numbers that are not anyone's personal phone. */
const FAMOUS_NUMBERS: ReadonlySet<string> = new Set(['8675309', '5551212'])

/** Digit strings that cannot be a personal phone number. */
function harmlessDigits(digits: string): boolean {
  // Round amounts like "1 000 000".
  if (/^\d0+$/u.test(digits) || /^\d{1,3}0{6,}$/u.test(digits)) return true
  if (FAMOUS_NUMBERS.has(digits)) return true
  if (/^(\d)\1+$/u.test(digits)) return true
  // Counting runs: 1234567, 7654321.
  let up = true
  let down = true
  for (let i = 1; i < digits.length; i++) {
    const d = Number(digits[i]) - Number(digits[i - 1])
    if (d !== 1 && d !== -9) up = false
    if (d !== -1 && d !== 9) down = false
  }
  return up || down
}

function hasPhoneNumber(folded: string): boolean {
  for (const m of folded.matchAll(/\+?\d[\d\s\-().+]*\d/gu)) {
    // Decimals like "3.1415926" are not phone numbers.
    if (/^\d+\.\d+$/u.test(m[0])) continue
    const digits = m[0].replace(/\D/gu, '')
    if (digits.length < 7 || harmlessDigits(digits)) continue
    return true
  }
  // Spelled-out numbers: seven or more digit words in a row.
  let run = ''
  const flush = (): boolean => {
    const hit = run.length >= 7 && !harmlessDigits(run)
    run = ''
    return hit
  }
  for (const w of folded.split(/[^a-z0-9]+/u)) {
    const d = lookup(DIGIT_WORDS, w) ?? (/^\d$/u.test(w) ? w : undefined)
    if (d !== undefined) run += d
    else if (w.length > 0 && flush()) return true
  }
  return flush()
}

function hasPII(folded: string): boolean {
  return (
    EMAIL_RE.test(folded) ||
    URL_RE.test(folded) ||
    MAIL_HOST_RE.test(folded) ||
    REDDIT_HANDLE_RE.test(folded) ||
    AT_HANDLE_RE.test(folded) ||
    SOCIAL_RE.test(folded) ||
    ADDRESS_RE.test(folded.replace(FAMOUS_ADDRESS_RE, ' ')) ||
    hasPhoneNumber(folded)
  )
}

function hasHateNumbers(folded: string): boolean {
  if (/(^|\D)14\D{0,3}88(\D|$)/u.test(folded)) return true
  // "6 million wasn't enough" style Holocaust jokes.
  return /\b(6|six)\s*(million|mil|m|000\s*000|,000,000)\b.*\b(enough|more|again|lie|hoax|myth|fake)\b/u.test(
    folded,
  )
}

/** Hate symbols with no letters to tokenise (swastikas, SS rune). */
const HATE_SYMBOLS_RE = /[\u5350\u534d\u0fd5-\u0fd8\u16cb]/u

// --------------------------------------------------------------- public API

function termBlocked(folded: string): boolean {
  if (HATE_SYMBOLS_RE.test(folded)) return true
  const tokens = withoutAllowedPhrases(tokenise(folded))
  return (
    tokens.some(tokenBlocked) ||
    phraseBlocked(tokens) ||
    joinedBlocked(tokens) ||
    squashedBlocked(folded) ||
    wildcardBlocked(folded) ||
    hasHateNumbers(folded)
  )
}

function lengthOf(s: string): number {
  return [...s].length
}

export function filterAnswer(raw: string, maxLength: number): FilterResult {
  const clean = cleanDisplay(raw)
  if (clean.length === 0)
    return {ok: false, code: 'empty', reason: 'Type an answer first.'}
  if (lengthOf(clean) > maxLength)
    return {
      ok: false,
      code: 'too_long',
      reason: `Keep it to ${maxLength} characters or fewer.`,
    }
  const folded = baseFold(clean)
  if (folded.replace(/[^\p{L}\p{N}]/gu, '').length === 0)
    return {ok: false, code: 'empty', reason: 'Type an answer first.'}
  if (hasPII(folded)) return {ok: false, code: 'blocked', reason: REASON_PII}
  if (termBlocked(folded))
    return {ok: false, code: 'blocked', reason: REASON_TERM}
  return {ok: true, clean}
}

export function filterGuess(
  raw: string,
  maxLength: number,
): {ok: true; clean: string} | {ok: false} {
  const clean = cleanDisplay(raw)
  if (clean.length === 0 || lengthOf(clean) > maxLength) return {ok: false}
  return {ok: true, clean}
}

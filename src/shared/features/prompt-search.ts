// Feature "prompt-search": search every past question and its revealed answers by keyword from a
// hub panel. Only fully public boards (see on-this-day isBoardPublic) are searchable, so a search
// can never spoil a board that still counts. Contract for GET api/f/prompt-search/search?q=...
// The normalising and matching helpers are pure and shared with the tests.

export const PROMPT_SEARCH_ID = 'prompt-search'

export const PromptSearchEndpoint = {
  Search: 'api/f/prompt-search/search',
} as const

export const SEARCH_QUERY_MIN = 2
export const SEARCH_QUERY_MAX = 40
/** Results returned per search. */
export const SEARCH_RESULTS_MAX = 20
/** Words of a query that are used; the rest are ignored. */
export const SEARCH_TOKENS_MAX = 5

export type SearchTile = {
  rank: number
  label: string
  share: number
  /** True when this answer matched the search. */
  hit: boolean
}

export type SearchResult = {
  /** Day the question was asked (the board's day). */
  day: number
  prompt: string
  /** Board built from example answers, not real votes. */
  seeded: boolean
  totalAnswers: number
  tileCount: number
  /** True when the question text itself matched. */
  inPrompt: boolean
  tiles: SearchTile[]
}

export type SearchRsp = {
  query: string
  results: SearchResult[]
  /** More matches exist than were returned. */
  more: boolean
  /** Older boards are still being indexed; searching again may find more. */
  partial: boolean
  /** Newest searchable board day; -1 when none is public yet. */
  newestDay: number
}

/** Lowercase, accents and punctuation stripped, whitespace collapsed. */
export function normaliseSearch(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Words too common in questions to narrow a search ("Name something people..."). */
export const SEARCH_STOP_WORDS: ReadonlySet<string> = new Set([
  'name',
  'an',
  'the',
  'and',
  'of',
  'to',
  'at',
  'in',
  'on',
  'for',
  'you',
  'your',
  'something',
  'thing',
  'people',
])

/** Distinct search words of at least two characters, stop words dropped, at most SEARCH_TOKENS_MAX. */
export function searchTokens(q: string): string[] {
  const out: string[] = []
  for (const w of normaliseSearch(q.slice(0, SEARCH_QUERY_MAX)).split(' ')) {
    if (w.length < SEARCH_QUERY_MIN || SEARCH_STOP_WORDS.has(w)) continue
    if (out.includes(w)) continue
    out.push(w)
    if (out.length >= SEARCH_TOKENS_MAX) break
  }
  return out
}

/**
 * Pure: a board matches when every token appears somewhere in its question or answers
 * ("pizza pineapple" finds the topping board). `inPrompt`: the question alone holds every
 * token. `hits[i]`: answer i holds at least one token.
 */
export function matchBoard(
  prompt: string,
  labels: readonly string[],
  tokens: readonly string[],
): {match: boolean; inPrompt: boolean; hits: boolean[]} {
  const np = normaliseSearch(prompt)
  const nl = labels.map(normaliseSearch)
  if (tokens.length === 0) {
    return {match: false, inPrompt: false, hits: nl.map(() => false)}
  }
  return {
    match: tokens.every(t => np.includes(t) || nl.some(l => l.includes(t))),
    inPrompt: tokens.every(t => np.includes(t)),
    hits: nl.map(l => tokens.some(t => l.includes(t))),
  }
}

/** Splits `text` into plain and matched parts for highlighting (case-insensitive, accent-naive). */
export function highlightParts(
  text: string,
  tokens: readonly string[],
): {text: string; hit: boolean}[] {
  if (tokens.length === 0 || text === '') return [{text, hit: false}]
  const lower = text.toLowerCase()
  const marks = new Array<boolean>(text.length).fill(false)
  for (const t of tokens) {
    let i = lower.indexOf(t)
    while (i >= 0) {
      for (let j = i; j < i + t.length; j++) marks[j] = true
      i = lower.indexOf(t, i + t.length)
    }
  }
  const out: {text: string; hit: boolean}[] = []
  for (let i = 0; i < text.length; i++) {
    const hit = marks[i] === true
    const last = out[out.length - 1]
    if (last && last.hit === hit) last.text += text[i]
    else out.push({text: text[i] ?? '', hit})
  }
  return out
}

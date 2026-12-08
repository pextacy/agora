// Filter tester (feature "filter-tester"): moderators type any text and see whether the answer
// filter and their custom blocklist would block it, and which rule did. Nothing is stored.

export const FILTER_TESTER_ID = 'filter-tester'

export const FilterTesterEndpoint = {
  /** POST FilterTestReq -> FilterTestRsp (mods only). */
  Test: 'api/f/filter-tester/test',
} as const

/** Longest text accepted for a test (well above any answer or prompt). */
export const FILTER_TEST_MAX = 200

export type FilterRuleId =
  | 'length'
  | 'personal_info'
  | 'blocked_terms'
  | 'custom_blocklist'

/** pass: the rule lets it through; block: it stops it; skip: an earlier rule already decided. */
export type FilterRuleResult = 'pass' | 'block' | 'skip'

export type FilterRuleView = {
  id: FilterRuleId
  label: string
  result: FilterRuleResult
  detail: string
}

export type FilterTestReq = {text: string}
export type FilterTestRsp = {
  /** The text after the same cleanup answers get ('' when nothing is left). */
  cleaned: string
  /** Key answers are grouped by on the board ('' when nothing is left). */
  groupKey: string
  /** Would it be accepted as an answer? */
  verdict: 'allowed' | 'blocked'
  rules: FilterRuleView[]
  answerMax: number
}

/** stateExtras: UI hint only; the route re-checks. */
export type FilterTesterExtras = {isMod: boolean}

export function isFilterTesterExtras(v: unknown): v is FilterTesterExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as Record<string, unknown>).isMod === 'boolean'
  )
}

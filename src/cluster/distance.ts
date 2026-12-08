// Optimal string alignment distance (restricted Damerau-Levenshtein):
// insert / delete / substitute / adjacent transposition each cost 1.
// Uses three rolling rows that are reused between calls.

let prev2 = new Int32Array(32)
let prev = new Int32Array(32)
let cur = new Int32Array(32)

function ensureCapacity(size: number): void {
  if (cur.length >= size) return
  let cap = cur.length
  while (cap < size) cap *= 2
  prev2 = new Int32Array(cap)
  prev = new Int32Array(cap)
  cur = new Int32Array(cap)
}

export function editDistance(a: string, b: string, max?: number): number {
  if (a === b) return 0
  // Keep `b` as the shorter string so rows are as small as possible.
  if (a.length < b.length) {
    const t = a
    a = b
    b = t
  }
  const n = a.length
  const m = b.length
  const limit = max === undefined ? Number.POSITIVE_INFINITY : max
  if (n - m > limit) return n - m
  if (m === 0) return n

  ensureCapacity(m + 1)
  let rowPrev2 = prev2
  let rowPrev = prev
  let rowCur = cur
  for (let j = 0; j <= m; j++) rowPrev[j] = j

  let prevA = 0
  for (let i = 1; i <= n; i++) {
    const ca = a.charCodeAt(i - 1)
    rowCur[0] = i
    let rowMin = i
    for (let j = 1; j <= m; j++) {
      const cb = b.charCodeAt(j - 1)
      const cost = ca === cb ? 0 : 1
      const del = (rowPrev[j] ?? 0) + 1
      const ins = (rowCur[j - 1] ?? 0) + 1
      const sub = (rowPrev[j - 1] ?? 0) + cost
      let v = Math.min(del, ins, sub)
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && prevA === cb) {
        const tr = (rowPrev2[j - 2] ?? 0) + 1
        if (tr < v) v = tr
      }
      rowCur[j] = v
      if (v < rowMin) rowMin = v
    }
    // Row minimum never decreases further down; bail out once it exceeds the limit.
    // (Transpositions read two rows back, but still cost >= the previous row's min.)
    if (rowMin > limit) return rowMin
    prevA = ca
    const t = rowPrev2
    rowPrev2 = rowPrev
    rowPrev = rowCur
    rowCur = t
  }
  return rowPrev[m] ?? 0
}

/**
 * Typo budget by word length. Short everyday words differ by one letter far too
 * often (cake/coke, beer/bear, pasta/paste), so they get no free edits.
 */
export function maxEditsFor(length: number): number {
  if (length <= 4) return 0
  if (length <= 8) return 1
  return 2
}

/** True when `long` is `short` with one letter doubled ("pizza" vs "piza"). */
function isDoubledLetter(short: string, long: string): boolean {
  if (long.length !== short.length + 1) return false
  for (let i = 1; i < long.length; i++) {
    if (
      long[i] === long[i - 1] &&
      long.slice(0, i) + long.slice(i + 1) === short
    )
      return true
  }
  return false
}

function sortedChars(s: string): string {
  return [...s].sort().join('')
}

/**
 * Typo-level equality. Differences in the first letter are never typos
 * (hiking/biking, coffee/toffee). Words of 4 letters only match with a doubled
 * letter; at 5 letters a single substitution is not allowed (pasta/paste), only
 * an inserted/deleted letter or a swap of two neighbours.
 */
export function similar(a: string, b: string): boolean {
  if (a === b) return true
  if (a.length === 0 || b.length === 0 || a[0] !== b[0]) return false
  const short = a.length <= b.length ? a : b
  const long = short === a ? b : a
  const min = short.length
  if (min === 4) return isDoubledLetter(short, long)
  const max = maxEditsFor(min)
  if (max === 0) return false
  if (editDistance(a, b, max) > max) return false
  if (min === 5 && a.length === b.length && max === 1) {
    // Same length, distance 1: a substitution or a transposition.
    return sortedChars(a) === sortedChars(b)
  }
  return true
}

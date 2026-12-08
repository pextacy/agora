import {maxEditsFor, similar} from './distance.ts'
import {cleanDisplay, normalise, tokens} from './normalise.ts'
import {canonical} from './synonyms.ts'
import type {BuiltBoard, Cluster, ModDecisions, StoredTile} from './types.ts'

/** Largest edit budget `similar` can ever allow (maxEditsFor caps at 2). */
const MAX_EDITS = 2

/**
 * Symmetric-delete neighbourhood: every string reachable by deleting up to
 * maxEditsFor(key.length) characters (key itself included). Two keys within
 * `similar` distance always share at least one entry.
 */
function deletes(key: string): Set<string> {
  const out = new Set<string>([key])
  let frontier = [key]
  for (let d = maxEditsFor(key.length); d > 0; d--) {
    const next: string[] = []
    for (const w of frontier) {
      for (let i = 0; i < w.length; i++) {
        const v = w.slice(0, i) + w.slice(i + 1)
        if (!out.has(v)) {
          out.add(v)
          next.push(v)
        }
      }
    }
    frontier = next
  }
  return out
}

/** Keys up to this length use the delete index; longer ones the segment index. */
const SHORT_MAX = 11
const SEGMENTS = 5

/** Start offsets of SEGMENTS near-equal contiguous segments (plus end). */
function segmentBounds(len: number): number[] {
  const b: number[] = []
  for (let i = 0; i <= SEGMENTS; i++) b.push(Math.floor((i * len) / SEGMENTS))
  return b
}

/**
 * Candidate index for `similar` lookups over a growing list of keys.
 * Short keys: symmetric-delete index. Long keys (>= SHORT_MAX + 1): split into
 * 5 segments; <= 2 OSA edits touch at most 4 segments, so one segment occurs
 * verbatim in the other key shifted by at most 2. Memory stays O(n) for long keys.
 * Candidates are always verified with `similar`.
 */
type SimilarIndex = {
  add: (key: string, id: number) => void
  /** Lowest id < `below` whose key is `similar` to `key`, else -1. */
  first: (key: string, below: number) => number
}

function push(map: Map<string, number[]>, k: string, id: number): void {
  const list = map.get(k)
  if (list) list.push(id)
  else map.set(k, [id])
}

function createSimilarIndex(keyOf: (id: number) => string): SimilarIndex {
  const byDelete = new Map<string, number[]>()
  const bySegment = new Map<string, number[]>()
  return {
    add(key, id) {
      if (key.length <= SHORT_MAX) {
        for (const d of deletes(key)) push(byDelete, d, id)
        return
      }
      const b = segmentBounds(key.length)
      for (let i = 0; i < SEGMENTS; i++) {
        push(bySegment, `${key.length}|${i}|${key.slice(b[i], b[i + 1])}`, id)
      }
    },
    first(key, below) {
      let best = below
      const check = (ids: readonly number[] | undefined): void => {
        if (!ids) return
        for (const id of ids) {
          if (id >= best) return
          const other = keyOf(id)
          if (
            Math.abs(other.length - key.length) <= MAX_EDITS &&
            similar(other, key)
          ) {
            best = id
            return
          }
        }
      }
      const len = key.length
      if (len <= SHORT_MAX + MAX_EDITS) {
        for (const d of deletes(key)) check(byDelete.get(d))
      }
      if (len > SHORT_MAX - MAX_EDITS) {
        const lo = Math.max(SHORT_MAX + 1, len - MAX_EDITS)
        for (let other = lo; other <= len + MAX_EDITS; other++) {
          const b = segmentBounds(other)
          for (let i = 0; i < SEGMENTS; i++) {
            const start = b[i] ?? 0
            const segLen = (b[i + 1] ?? 0) - start
            for (let shift = -MAX_EDITS; shift <= MAX_EDITS; shift++) {
              const at = start + shift
              if (at < 0 || at + segLen > len) continue
              check(
                bySegment.get(`${other}|${i}|${key.slice(at, at + segLen)}`),
              )
            }
          }
        }
      }
      return best < below ? best : -1
    },
  }
}

export function answerKey(raw: string): string {
  return canonical(normalise(raw))
}

function noSpace(key: string): string {
  return key.replaceAll(' ', '')
}

/** Short glue words ignored when comparing token sets ("mac and cheese" = "mac cheese"). */
const GLUE = new Set(['and', 'the', 'for', 'with', 'from', 'into', 'onto'])

/**
 * Sorted unique set of content tokens (>= 3 letters, no glue words), so
 * "stare at it" groups with "stare" and "cheese mac" with "mac and cheese".
 * Null when nothing is left.
 */
function tokenSetKey(key: string): string | null {
  const t = tokens(key).filter(w => w.length >= 3 && !GLUE.has(w))
  if (t.length === 0) return null
  return [...new Set(t)].sort().join(' ')
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function byCountThenKey(a: Cluster, b: Cluster): number {
  return b.count - a.count || cmpStr(a.key, b.key)
}

function bump(map: Map<string, number>, k: string, n: number): void {
  map.set(k, (map.get(k) ?? 0) + n)
}

/** Most common spelling; ties -> shortest, then alphabetical. */
function pickLabel(spellings: Map<string, number>, fallback: string): string {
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

type Building = {
  key: string
  count: number
  variants: Record<string, number>
  spellings: Map<string, number>
}

export function clusterAnswers(answers: readonly string[]): Cluster[] {
  const keyCounts = new Map<string, number>()
  const keySpellings = new Map<string, Map<string, number>>()
  for (const raw of answers) {
    const key = answerKey(raw)
    if (!key) continue
    bump(keyCounts, key, 1)
    let sp = keySpellings.get(key)
    if (!sp) {
      sp = new Map()
      keySpellings.set(key, sp)
    }
    bump(sp, cleanDisplay(raw), 1)
  }

  const keys = [...keyCounts.keys()].sort(
    (a, b) => (keyCounts.get(b) ?? 0) - (keyCounts.get(a) ?? 0) || cmpStr(a, b),
  )

  const built: Building[] = []
  // First (lowest-index) cluster for each no-space form / token set.
  const byNoSpace = new Map<string, number>()
  const byTokenSet = new Map<string, number>()
  const near = createSimilarIndex(id => built[id]?.key ?? '')

  for (const key of keys) {
    const n = keyCounts.get(key) ?? 0
    const ns = noSpace(key)
    const ts = tokenSetKey(key)
    let target = byNoSpace.get(ns) ?? Number.POSITIVE_INFINITY
    if (ts !== null) {
      target = Math.min(target, byTokenSet.get(ts) ?? Number.POSITIVE_INFINITY)
    }
    // Earliest `similar` cluster; only those created before `target` matter.
    const hit = near.first(key, Math.min(target, built.length))
    if (hit >= 0) target = hit

    let c = Number.isFinite(target) ? built[target] : undefined
    if (!c) {
      c = {key, count: 0, variants: {}, spellings: new Map()}
      const idx = built.length
      built.push(c)
      if (!byNoSpace.has(ns)) byNoSpace.set(ns, idx)
      if (ts !== null && !byTokenSet.has(ts)) byTokenSet.set(ts, idx)
      near.add(key, idx)
    }
    c.count += n
    c.variants[key] = (c.variants[key] ?? 0) + n
    for (const [s, sn] of keySpellings.get(key) ?? []) bump(c.spellings, s, sn)
  }

  return built
    .map(b => ({
      key: b.key,
      label: pickLabel(b.spellings, cleanDisplay(b.key)),
      count: b.count,
      variants: b.variants,
    }))
    .sort(byCountThenKey)
}

/**
 * Resolves a decision key to the current cluster key. Decisions are saved with
 * the cluster keys seen at review time; a cluster's key is its most common
 * variant and can change as more answers arrive, so old keys are looked up
 * among the variants too.
 */
function decisionResolver(
  clusters: readonly Cluster[],
): (k: string) => string | undefined {
  const byKey = new Set<string>()
  const byVariant = new Map<string, string>()
  for (const c of clusters) {
    byKey.add(c.key)
    for (const v of Object.keys(c.variants)) {
      if (!byVariant.has(v)) byVariant.set(v, c.key)
    }
  }
  return k => (byKey.has(k) ? k : byVariant.get(k))
}

export function applyModDecisions(
  clusters: readonly Cluster[],
  decisions: ModDecisions | null,
): Cluster[] {
  const map = new Map<string, Cluster>()
  for (const c of clusters) {
    map.set(c.key, {...c, variants: {...c.variants}})
  }
  if (decisions) {
    const resolve = decisionResolver(clusters)
    const parent = new Map<string, string>()
    const root = (k: string): string => {
      let cur = k
      for (let guard = 0; guard <= parent.size; guard++) {
        const p = parent.get(cur)
        if (p === undefined) return cur
        cur = p
      }
      return cur
    }
    for (const [rawFrom, rawInto] of decisions.merges) {
      const from = resolve(rawFrom)
      const into = resolve(rawInto)
      if (from === undefined || into === undefined || from === into) continue
      if (parent.has(from)) continue
      if (root(into) === from) continue // would create a cycle
      parent.set(from, into)
    }
    for (const from of parent.keys()) {
      const src = map.get(from)
      const dst = map.get(root(from))
      if (!src || !dst || src === dst) continue
      dst.count += src.count
      for (const [v, n] of Object.entries(src.variants)) {
        dst.variants[v] = (dst.variants[v] ?? 0) + n
      }
    }
    for (const from of parent.keys()) map.delete(from)
    for (const k of decisions.rejected) {
      const key = resolve(k)
      if (key !== undefined) map.delete(key)
    }
  }
  return [...map.values()].sort(byCountThenKey)
}

function aliasesOf(c: Cluster): string[] {
  return [...new Set([c.key, ...Object.keys(c.variants)])]
}

export function buildBoard(
  clusters: readonly Cluster[],
  opts: {size: number; minCount: number},
): BuiltBoard {
  let total = 0
  for (const c of clusters) total += c.count
  const tiles: StoredTile[] = clusters
    .filter(c => c.count >= opts.minCount)
    .slice(0, Math.max(0, opts.size))
    .map(c => ({
      key: c.key,
      label: c.label,
      count: c.count,
      share: total > 0 ? Math.round((c.count / total) * 100) : 0,
      aliases: aliasesOf(c),
    }))
  return {tiles, total, ranked: [...clusters]}
}

export function seedBoard(
  seed: readonly [string, number][],
  size: number,
): BuiltBoard {
  const map = new Map<string, Cluster>()
  for (const [label, count] of seed) {
    const key = answerKey(label)
    if (!key) continue
    const ns = noSpace(key)
    const existing = map.get(key)
    if (existing) {
      existing.count += count
      continue
    }
    const variants: Record<string, number> = {[key]: count}
    if (ns !== key) variants[ns] = count
    map.set(key, {key, label: cleanDisplay(label), count, variants})
  }
  const ranked = [...map.values()].sort((a, b) => b.count - a.count)
  let total = 0
  for (const c of ranked) total += c.count
  const tiles: StoredTile[] = ranked.slice(0, Math.max(0, size)).map(c => {
    const ns = noSpace(c.key)
    return {
      key: c.key,
      label: c.label,
      count: c.count,
      share: total > 0 ? Math.round((c.count / total) * 100) : 0,
      aliases: ns === c.key ? [c.key] : [c.key, ns],
    }
  })
  return {tiles, total, ranked}
}

type RankLookup = {
  /** key/variant -> first cluster index. */
  exact: Map<string, number>
  /** Fuzzy index over every key/variant; ids index into `owner`. */
  near: SimilarIndex
  /** Cluster index for each fuzzy-index id (ids follow rank order). */
  owner: number[]
  /** Answer key -> cluster index (-1 for none); many answerers share keys. */
  memo: Map<string, number>
}

/** Lookup tables memoised per ranked array (rollover ranks every answerer). */
const rankCache = new WeakMap<readonly Cluster[], RankLookup>()

function rankLookup(ranked: readonly Cluster[]): RankLookup {
  const cached = rankCache.get(ranked)
  if (cached) return cached
  const exact = new Map<string, number>()
  const names: string[] = []
  const owner: number[] = []
  const near = createSimilarIndex(id => names[id] ?? '')
  for (let i = 0; i < ranked.length; i++) {
    const c = ranked[i]
    if (!c) continue
    for (const k of [c.key, ...Object.keys(c.variants)]) {
      if (exact.has(k)) continue
      exact.set(k, i)
      const id = names.length
      names.push(k)
      owner.push(i)
      near.add(k, id)
    }
  }
  const lookup: RankLookup = {exact, near, owner, memo: new Map()}
  rankCache.set(ranked, lookup)
  return lookup
}

export function rankOf(
  ranked: readonly Cluster[],
  raw: string,
): {index: number; cluster: Cluster} | null {
  const key = answerKey(raw)
  if (!key) return null
  const lookup = rankLookup(ranked)
  let index = lookup.memo.get(key)
  if (index === undefined) {
    index = lookup.exact.get(key) ?? -1
    if (index < 0) {
      // Lowest id = earliest (best-ranked) cluster with a similar key/variant.
      const id = lookup.near.first(key, lookup.owner.length)
      index = id >= 0 ? (lookup.owner[id] ?? -1) : -1
    }
    lookup.memo.set(key, index)
  }
  const cluster = index >= 0 ? ranked[index] : undefined
  return cluster ? {index, cluster} : null
}

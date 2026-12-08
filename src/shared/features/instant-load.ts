// Instant load + offline detection (feature "instant-load"): contract for GET
// api/f/instant-load/ping, the extras payload in StateRsp.extras['instant-load'], and the pure
// helpers behind the per-post "last seen" preview cache kept in localStorage.
//
// The cache never stores the raw StateRsp: snapshotOf() keeps only what the preview banner shows
// (day, prompts, counts, score) and drops anything personal or spoiler-ish (username, the
// player's answer text, tile labels, misses, feature extras). Entries are keyed by post id + a
// one-way tag of the user id, so a second account on the same device never sees the first one's
// preview.
import type {GuessStatus, StateRsp} from '../api.ts'
import {fnv1aHex} from '../util.ts'

export const INSTANT_LOAD_ID = 'instant-load'

export const InstantLoadEndpoint = {
  /** Tiny connectivity probe used before refreshing after the device comes back online. */
  Ping: 'api/f/instant-load/ping',
} as const

/** Bump when Snapshot changes shape: older caches are discarded on load. */
export const CACHE_VERSION = 1
/** localStorage key prefix; the current key is `${CACHE_KEY_PREFIX}v${CACHE_VERSION}`. */
export const CACHE_KEY_PREFIX = 'agora:f:instant-load:'
/** Cached previews older than this are ignored and pruned. */
export const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000
/** Posts remembered at most (oldest evicted first). */
export const CACHE_MAX_ENTRIES = 12
/** Serialized cache size cap in UTF-16 code units (oldest entries evicted to fit). */
export const CACHE_MAX_CHARS = 16_000
/** Prompts are trimmed to this many characters in the cache. */
export const PROMPT_MAX_CHARS = 200

export function cacheKey(version: number = CACHE_VERSION): string {
  return `${CACHE_KEY_PREFIX}v${version}`
}

/** GET api/f/instant-load/ping response. */
export type PingRsp = {
  ok: true
  /** Server time (epoch ms). */
  now: number
  /** Live day for the subreddit (lets the client tell a rollover happened while offline). */
  currentDay: number
}

/** StateRsp.extras['instant-load']. */
export type InstantLoadExtras = {
  /** Cache schema the server expects; the client wipes its cache when this differs. */
  v: number
  /** Max age of a cached preview in ms (server-tunable, clamped client side). */
  maxAgeMs: number
}

/** What the preview banner needs, nothing more. */
export type Snapshot = {
  subreddit: string
  day: number
  currentDay: number
  isCurrentDay: boolean
  guess: {
    prompt: string
    status: GuessStatus
    score: number
    found: number
    tiles: number
    strikes: number
    strikesMax: number
    seeded: boolean
  } | null
  ask: {
    prompt: string
    open: boolean
    answered: boolean
    answerCount: number
    closesAt: number
  }
  streak: number
}

export type CacheEntry = {savedAt: number; snap: Snapshot}
export type CacheFile = {v: number; entries: {[key: string]: CacheEntry}}

// ------------------------------------------------------------------ helpers

function clampInt(n: unknown, lo: number, hi: number): number | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  return Math.min(hi, Math.max(lo, Math.round(n)))
}

function clipText(s: unknown, max: number = PROMPT_MAX_CHARS): string | null {
  if (typeof s !== 'string') return null
  const t = s.trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** FNV-1a 32-bit hex: a short, non-reversible tag so raw user ids never sit in storage. */
export {fnv1aHex as hashTag}

/** Cache entry key for a post + user (logged-out users share the 'anon' tag). */
export function entryKey(
  postId: string,
  userId: string | null | undefined,
): string {
  return `${postId}|${userId ? fnv1aHex(userId) : 'anon'}`
}

/** Strips a StateRsp down to the preview fields (see the file header for what is dropped). */
export function snapshotOf(s: StateRsp): Snapshot {
  const g = s.guess
  return {
    subreddit: String(s.subreddit ?? '').slice(0, 64),
    day: s.day,
    currentDay: s.currentDay,
    isCurrentDay: s.isCurrentDay,
    guess: g
      ? {
          prompt: clipText(g.prompt) ?? '',
          status: g.status,
          score: g.score,
          found: g.tiles.filter(t => t.found).length,
          tiles: g.tiles.length,
          strikes: g.strikes,
          strikesMax: g.strikesMax,
          seeded: g.seeded,
        }
      : null,
    ask: {
      prompt: clipText(s.ask.prompt) ?? '',
      open: s.ask.open,
      answered: s.ask.myAnswer !== null,
      answerCount: s.ask.answerCount,
      closesAt: s.ask.closesAt,
    },
    streak: s.streak.current,
  }
}

/** Validates an untrusted (parsed localStorage) snapshot; null if anything is off. */
export function parseSnapshot(v: unknown): Snapshot | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const day = clampInt(o.day, 0, 1e6)
  const currentDay = clampInt(o.currentDay, 0, 1e6)
  const streak = clampInt(o.streak, 0, 1e6)
  if (day === null || currentDay === null || streak === null) return null
  if (typeof o.subreddit !== 'string' || typeof o.isCurrentDay !== 'boolean')
    return null
  const a = o.ask as Record<string, unknown> | null
  if (!a || typeof a !== 'object') return null
  const askPrompt = clipText(a.prompt)
  const answerCount = clampInt(a.answerCount, 0, 1e9)
  const closesAt = clampInt(a.closesAt, 0, 8.64e15)
  if (
    askPrompt === null ||
    answerCount === null ||
    closesAt === null ||
    typeof a.open !== 'boolean' ||
    typeof a.answered !== 'boolean'
  )
    return null
  let guess: Snapshot['guess'] = null
  if (o.guess !== null) {
    const g = o.guess as Record<string, unknown> | undefined
    if (!g || typeof g !== 'object') return null
    const prompt = clipText(g.prompt)
    const tiles = clampInt(g.tiles, 0, 100)
    const found = clampInt(g.found, 0, 100)
    const score = clampInt(g.score, 0, 1e6)
    const strikes = clampInt(g.strikes, 0, 100)
    const strikesMax = clampInt(g.strikesMax, 0, 100)
    const status = g.status
    if (
      prompt === null ||
      tiles === null ||
      found === null ||
      score === null ||
      strikes === null ||
      strikesMax === null ||
      typeof g.seeded !== 'boolean' ||
      (status !== 'playing' && status !== 'won' && status !== 'lost')
    )
      return null
    guess = {
      prompt,
      status,
      score,
      found: Math.min(found, tiles),
      tiles,
      strikes: Math.min(strikes, strikesMax),
      strikesMax,
      seeded: g.seeded,
    }
  }
  return {
    subreddit: o.subreddit.slice(0, 64),
    day,
    currentDay,
    isCurrentDay: o.isCurrentDay,
    guess,
    ask: {
      prompt: askPrompt,
      open: a.open,
      answered: a.answered,
      answerCount,
      closesAt,
    },
    streak,
  }
}

export function emptyCache(): CacheFile {
  return {v: CACHE_VERSION, entries: {}}
}

/**
 * Parses the stored cache JSON: wrong version, malformed JSON, invalid or expired entries are
 * dropped (never thrown). Entries saved "in the future" (clock changes) count as expired.
 */
export function parseCache(
  raw: string | null | undefined,
  now: number,
  maxAgeMs: number = CACHE_MAX_AGE_MS,
): CacheFile {
  const out = emptyCache()
  if (!raw) return out
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return out
  }
  if (!parsed || typeof parsed !== 'object') return out
  const p = parsed as {v?: unknown; entries?: unknown}
  if (p.v !== CACHE_VERSION || !p.entries || typeof p.entries !== 'object')
    return out
  for (const [key, value] of Object.entries(p.entries as object)) {
    if (typeof key !== 'string' || key.length > 80) continue
    const e = value as {savedAt?: unknown; snap?: unknown} | null
    if (!e || typeof e !== 'object') continue
    const savedAt = e.savedAt
    if (typeof savedAt !== 'number' || !isFresh(savedAt, now, maxAgeMs))
      continue
    const snap = parseSnapshot(e.snap)
    if (snap) out.entries[key] = {savedAt, snap}
  }
  return out
}

export function isFresh(
  savedAt: number,
  now: number,
  maxAgeMs: number = CACHE_MAX_AGE_MS,
): boolean {
  const age = now - savedAt
  // Allow a minute of clock skew into the future.
  return age >= -60_000 && age <= maxAgeMs
}

/**
 * Adds/replaces one entry and enforces the caps: expired entries go first, then the oldest until
 * at most CACHE_MAX_ENTRIES remain and the JSON fits in `maxChars`. Returns the cache and the JSON
 * to store (if even the new entry alone is too big, the result is an empty cache).
 */
export function putEntry(
  cache: CacheFile,
  key: string,
  snap: Snapshot,
  now: number,
  opts: {
    maxEntries?: number
    maxChars?: number
    maxAgeMs?: number
  } = {},
): {cache: CacheFile; json: string} {
  const maxEntries = opts.maxEntries ?? CACHE_MAX_ENTRIES
  const maxChars = opts.maxChars ?? CACHE_MAX_CHARS
  const maxAgeMs = opts.maxAgeMs ?? CACHE_MAX_AGE_MS
  const entries: [string, CacheEntry][] = Object.entries(cache.entries).filter(
    ([k, e]) => k !== key && isFresh(e.savedAt, now, maxAgeMs),
  )
  entries.push([key, {savedAt: now, snap}])
  // Newest first; keep the head.
  entries.sort((a, b) => b[1].savedAt - a[1].savedAt)
  let kept = entries.slice(0, Math.max(1, maxEntries))
  let next: CacheFile = {v: CACHE_VERSION, entries: Object.fromEntries(kept)}
  let json = JSON.stringify(next)
  while (json.length > maxChars && kept.length > 0) {
    kept = kept.slice(0, -1)
    next = {v: CACHE_VERSION, entries: Object.fromEntries(kept)}
    json = JSON.stringify(next)
  }
  return {cache: next, json}
}

/** "just now", "5m ago", "2h ago" (cache entries are at most hours old). */
export function agoText(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return 'just now'
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  return `${hr}h ago`
}

/** One-line summary of a snapshot for the preview banner (also its accessible text). */
export function previewSummary(s: Snapshot): string {
  const parts: string[] = []
  const g = s.guess
  if (g) {
    if (g.status === 'playing') {
      parts.push(`${g.found} of ${g.tiles} found`)
      parts.push(
        `${Math.max(0, g.strikesMax - g.strikes)} ${g.strikesMax - g.strikes === 1 ? 'strike' : 'strikes'} left`,
      )
    } else {
      parts.push(
        `${g.status === 'won' ? 'Won' : 'Finished'}: ${g.found} of ${g.tiles}`,
      )
    }
    parts.push(`${g.score} pts`)
  } else if (s.ask.open) {
    parts.push(s.ask.answered ? 'You answered' : 'Answers open')
  }
  if (s.ask.answerCount > 0)
    parts.push(
      `${s.ask.answerCount} ${s.ask.answerCount === 1 ? 'answer' : 'answers'} collected`,
    )
  return parts.join(' · ')
}

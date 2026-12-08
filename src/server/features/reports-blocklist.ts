// Feature "reports": the moderators' custom blocklist (pure matching + Redis storage).
// Matching uses the same idea as src/server/moderation.ts: text and entries are folded
// (NFKD, marks and zero-width characters stripped, lowercased, look-alikes and leetspeak
// mapped to letters), split into whole tokens, and compared token by token, never as raw
// substrings ("ass" must not block "class"). Bypasses handled like the core filter:
// - spaced-out letters ("b a d") and 2-3 split pieces ("sp oiler", "spo-iler") are joined back;
// - l/i look-alikes ("spoi1er", "ki11") compare equal (both sides reduced to an l->i skeleton);
// - masked letters ("sp*iler", "k#ll") act as 0-2 unknown letters;
// - leading/trailing digit runs ("trump2024") and x-decorations ("xtrumpx") are stripped.
// An entry ending in "*" matches any token starting with it ("spoil*" -> "spoilers").
import {redis} from '@devvit/web/server'
import {
  BLOCKLIST_ENTRY_MAX,
  BLOCKLIST_MAX_ENTRIES,
} from '../../shared/features/reports.ts'

/** string: JSON string[] of the moderators' custom blocklist entries (display form). */
export const BLOCKLIST_KEY = 'agora:f:reports:blocklist'

/** Minimum letters before a trailing "*" (avoids "a*" blocking everything). */
const PREFIX_MIN = 3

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
  // Cyrillic / Greek homoglyphs that survive NFKD.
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
  μ: 'u',
  β: 'b',
  ω: 'w',
  ς: 's',
  // Small capitals.
  ᴀ: 'a',
  ʙ: 'b',
  ᴄ: 'c',
  ᴅ: 'd',
  ᴇ: 'e',
  ꜰ: 'f',
  ɢ: 'g',
  ʜ: 'h',
  ɪ: 'i',
  ᴊ: 'j',
  ᴋ: 'k',
  ʟ: 'l',
  ᴍ: 'm',
  ɴ: 'n',
  ᴏ: 'o',
  ᴘ: 'p',
  ʀ: 'r',
  ꜱ: 's',
  ᴛ: 't',
  ᴜ: 'u',
  ᴠ: 'v',
  ᴡ: 'w',
  ʏ: 'y',
  ᴢ: 'z',
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ħ: 'h',
}

const ZERO_WIDTH = /[­؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯﻿]/gu

function fold(raw: string): string {
  const base = raw
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .replace(ZERO_WIDTH, '')
    .toLowerCase()
  let out = ''
  for (const ch of base) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
      // Regional indicator symbols (🇦..🇿) read as letters.
      out += String.fromCharCode(97 + cp - 0x1f1e6)
    } else {
      out += Object.hasOwn(LEET, ch) ? LEET[ch] : ch
    }
  }
  return out
}

function rawTokens(text: string): string[] {
  return fold(text)
    .split(/[^a-z0-9]+/u)
    .filter(t => t.length > 0)
}

/** Tokens with runs of single letters ("b a d", "b.a.d") joined into one token. */
function joinedTokens(tokens: readonly string[]): string[] {
  const out: string[] = []
  let run = ''
  for (const t of tokens) {
    if (t.length === 1) {
      run += t
      continue
    }
    if (run) out.push(run)
    run = ''
    out.push(t)
  }
  if (run) out.push(run)
  return out
}

function squeeze(s: string, max: 1 | 2): string {
  return max === 1
    ? s.replace(/(.)\1+/gu, '$1')
    : s.replace(/(.)\1{2,}/gu, '$1$1')
}

/** l and i (and 1, |, ! which fold to i) are look-alikes: compare on an l->i skeleton. */
function skeleton(s: string): string {
  return s.replace(/l/gu, 'i')
}

/** "xXwordXx" decoration: the word without the surrounding x runs (null if none). */
function undecorated(token: string): string | null {
  const m = /^x+(.{3,}?)x+$/u.exec(token)
  return m?.[1] ?? null
}

/**
 * Forms a text token may take: as typed, repeats squeezed, simple plural stripped, x-decoration
 * removed. All returned as l/i skeletons.
 */
function tokenForms(token: string): Set<string> {
  const out = new Set<string>()
  const bases = [token]
  const bare = undecorated(token)
  if (bare) bases.push(bare)
  for (const b of bases) {
    for (const t of [b, squeeze(b, 2), squeeze(b, 1)]) {
      out.add(skeleton(t))
      if (t.length > 3 && t.endsWith('es')) out.add(skeleton(t.slice(0, -2)))
      if (t.length > 2 && t.endsWith('s')) out.add(skeleton(t.slice(0, -1)))
    }
  }
  return out
}

export type CompiledEntry = {
  /** Display form as the moderator typed it (cleaned). */
  text: string
  /** Folded tokens. */
  tokens: string[]
  /** The tokens squashed together ("bad word" -> "badword"), matched as one token too. */
  squashed: string
  /** Trailing "*": the last token matches as a prefix. */
  prefix: boolean
}

/** Normalises one moderator-typed line; null when it cannot be used. */
export function compileEntry(raw: string): CompiledEntry | null {
  const text = raw.replace(/\s+/gu, ' ').trim()
  if (!text || [...text].length > BLOCKLIST_ENTRY_MAX) return null
  const prefix = text.endsWith('*')
  const tokens = joinedTokens(rawTokens(prefix ? text.slice(0, -1) : text))
  if (tokens.length === 0) return null
  const last = tokens[tokens.length - 1] ?? ''
  if (prefix && last.length < PREFIX_MIN) return null
  return {text, tokens, squashed: tokens.join(''), prefix}
}

function tokenMatches(
  textToken: string,
  entryToken: string,
  prefix: boolean,
): boolean {
  const entryForms = [
    skeleton(entryToken),
    skeleton(squeeze(entryToken, 1)),
    squeeze(skeleton(entryToken), 1),
  ]
  for (const f of tokenForms(textToken)) {
    for (const e of entryForms) {
      if (prefix ? f.startsWith(e) : f === e) return true
    }
  }
  return false
}

function sequenceMatches(
  tokens: readonly string[],
  entry: CompiledEntry,
): boolean {
  const n = entry.tokens.length
  for (let i = 0; i + n <= tokens.length; i++) {
    let ok = true
    for (let j = 0; j < n; j++) {
      const isLast = j === n - 1
      if (
        !tokenMatches(
          tokens[i + j] ?? '',
          entry.tokens[j] ?? '',
          isLast && entry.prefix,
        )
      ) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  // A multi-word entry also matches its words written together ("badword").
  if (n > 1) {
    for (const t of tokens) {
      if (tokenMatches(t, entry.squashed, entry.prefix)) return true
    }
  }
  return false
}

/** Runs of 2-3 adjacent tokens squashed together ("sp oiler" -> "spoiler"). */
function adjacentJoins(tokens: readonly string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    for (let n = 2; n <= 3 && i + n <= tokens.length; n++) {
      out.push(tokens.slice(i, i + n).join(''))
    }
  }
  return out
}

/** Digit runs glued to the start or end of a word ("trump2024", "2024trump") removed. */
function stripEdgeDigits(text: string): string {
  return text
    .replace(/(\p{L})\d+(?![\p{L}\d])/gu, '$1')
    .replace(/(?<![\p{L}\d])\d+(?=\p{L})/gu, '')
}

const MASK = /[a-z0-9][*#_]+[a-z0-9]/u

/** Masked words ("sp*iler", "k#ll"): each mask run stands for 0..max(2, run) unknown letters. */
function wildcardPatterns(text: string): RegExp[] {
  const out: RegExp[] = []
  for (const chunk of fold(text).split(/\s+/u)) {
    const letters = chunk.replace(/[^a-z0-9*#_]/gu, '')
    if (!MASK.test(letters)) continue
    const body = skeleton(letters).replace(
      /[*#_]+/gu,
      m => `[a-z]{0,${Math.max(2, m.length)}}`,
    )
    out.push(new RegExp(`^${body}$`, 'u'))
  }
  return out
}

function wildcardMatches(
  patterns: readonly RegExp[],
  e: CompiledEntry,
): boolean {
  if (patterns.length === 0) return false
  const forms = [skeleton(e.squashed), skeleton(squeeze(e.squashed, 1))]
  return patterns.some(p => forms.some(f => f.length >= 3 && p.test(f)))
}

/** Pure: the first entry that `text` matches (whole tokens), or null. */
export function matchBlocklist(
  text: string,
  entries: readonly CompiledEntry[],
): CompiledEntry | null {
  if (entries.length === 0) return null
  const sequences: string[][] = []
  const joins: string[] = []
  const texts = [text]
  const stripped = stripEdgeDigits(text)
  if (stripped !== text) texts.push(stripped)
  for (const t of texts) {
    const plain = rawTokens(t)
    if (plain.length === 0) continue
    const joined = joinedTokens(plain)
    sequences.push(plain)
    if (joined.length !== plain.length) sequences.push(joined)
    joins.push(...adjacentJoins(plain))
  }
  if (sequences.length === 0) return null
  const patterns = wildcardPatterns(text)
  for (const entry of entries) {
    if (sequences.some(seq => sequenceMatches(seq, entry))) return entry
    // Split pieces of one word (or of a multi-word entry written together).
    if (joins.some(j => tokenMatches(j, entry.squashed, entry.prefix)))
      return entry
    if (wildcardMatches(patterns, entry)) return entry
  }
  return null
}

export type ParsedBlocklist = {entries: string[]; skipped: string[]}

/** Parses the moderators' text (one entry per line or comma-separated) into unique entries. */
export function parseBlocklistText(text: string): ParsedBlocklist {
  const entries: string[] = []
  const skipped: string[] = []
  const seen = new Set<string>()
  for (const line of text.split(/[\n\r,]+/u)) {
    const trimmed = line.replace(/\s+/gu, ' ').trim()
    if (!trimmed) continue
    const compiled = compileEntry(trimmed)
    if (!compiled) {
      skipped.push(trimmed.slice(0, BLOCKLIST_ENTRY_MAX + 5))
      continue
    }
    const id = `${compiled.tokens.join(' ')}${compiled.prefix ? '*' : ''}`
    if (seen.has(id)) continue
    if (entries.length >= BLOCKLIST_MAX_ENTRIES) {
      skipped.push(trimmed)
      continue
    }
    seen.add(id)
    entries.push(compiled.text)
  }
  return {entries, skipped}
}

// ------------------------------------------------------------------ storage

/** Short per-instance cache so the answer gate does not re-parse on every answer. */
const CACHE_MS = 15_000
let cache: {at: number; raw: string; compiled: CompiledEntry[]} | null = null

function parseStored(raw: string | undefined | null): string[] {
  if (!raw) return []
  try {
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === 'string')
          .slice(0, BLOCKLIST_MAX_ENTRIES)
      : []
  } catch (err) {
    console.error('reports: bad blocklist JSON in redis', err)
    return []
  }
}

export async function getBlocklist(): Promise<string[]> {
  return parseStored(await redis.get(BLOCKLIST_KEY))
}

export async function saveBlocklist(entries: readonly string[]): Promise<void> {
  const list = entries.slice(0, BLOCKLIST_MAX_ENTRIES)
  if (list.length === 0) await redis.del(BLOCKLIST_KEY)
  else await redis.set(BLOCKLIST_KEY, JSON.stringify(list))
  cache = null
}

async function compiledBlocklist(): Promise<CompiledEntry[]> {
  const now = Date.now()
  if (cache && now - cache.at < CACHE_MS) return cache.compiled
  const raw = (await redis.get(BLOCKLIST_KEY)) ?? ''
  if (cache && cache.raw === raw) {
    cache.at = now
    return cache.compiled
  }
  const compiled = parseStored(raw)
    .map(compileEntry)
    .filter((e): e is CompiledEntry => e !== null)
  cache = {at: now, raw, compiled}
  return compiled
}

/**
 * True if `text` contains a whole-token match for an entry of the moderators' custom
 * blocklist. For answers, community prompts and any other player-visible text.
 */
export async function isCustomBlocked(text: string): Promise<boolean> {
  return (await customBlockMatch(text)) !== null
}

/** The matching entry's display text, or null. */
export async function customBlockMatch(text: string): Promise<string | null> {
  const entries = await compiledBlocklist()
  return matchBlocklist(text, entries)?.text ?? null
}

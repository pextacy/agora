// Small pure helpers shared by client and server code.

/** "1 answer", "3 answers". `many` defaults to `one` + "s". */
export function plural(
  n: number,
  one: string,
  many: string = `${one}s`,
): string {
  return `${n} ${n === 1 ? one : many}`
}

/** Like plural, with the number locale-formatted ("1,234 answers"); en-US when omitted. */
export function pluralLocale(
  n: number,
  one: string,
  many: string = `${one}s`,
  locales?: string,
): string {
  return `${n.toLocaleString(locales ?? 'en-US')} ${n === 1 ? one : many}`
}

/** Parses a base-10 integer (e.g. a Redis value); 0 when missing or not a number. */
export function toInt(v: string | null | undefined): number {
  const n = Number.parseInt(v ?? '', 10)
  return Number.isFinite(n) ? n : 0
}

/** Like toInt, but anything below 1 also becomes 0. */
export function toPosInt(v: string | null | undefined): number {
  return Math.max(toInt(v), 0)
}

const dayMs = 24 * 60 * 60 * 1000

/** Monday 00:00 UTC of the ISO week containing `ms`. */
export function isoWeekStart(ms: number): number {
  const d = new Date(ms)
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())
  const dow = (d.getUTCDay() + 6) % 7 // Monday = 0
  return midnight - dow * dayMs
}

/** ISO-8601 week id ("2026-W49") of the UTC date containing `ms`. */
export function isoWeekId(ms: number): string {
  const monday = isoWeekStart(ms)
  // The ISO week-year is the year of that week's Thursday.
  const thursday = new Date(monday + 3 * dayMs)
  const year = thursday.getUTCFullYear()
  const jan1 = Date.UTC(year, 0, 1)
  const week = Math.floor((thursday.getTime() - jan1) / dayMs / 7) + 1
  return `${year}-W${String(week).padStart(2, '0')}`
}

/** 32-bit FNV-1a hash of a string (UTF-16 code units), unsigned: stable across runtimes. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

/** fnv1a as 8 lowercase hex digits. */
export function fnv1aHex(text: string): string {
  return fnv1a(text).toString(16).padStart(8, '0')
}

/** fnv1a plus the murmur3 fmix32 finaliser: FNV's low bits barely change between "...:1" and "...:2". */
export function fnv1aMixed(text: string): number {
  let h = fnv1a(text)
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b) >>> 0
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35) >>> 0
  h ^= h >>> 16
  return h >>> 0
}

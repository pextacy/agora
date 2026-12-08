// Perfect gallery (feature "perfect-gallery"): every board the player perfected (all tiles
// found), recorded on the server when the game finishes. Contract for
// GET api/f/perfect-gallery/list, StateRsp.extras['perfect-gallery'] and
// GuessRsp.extras['perfect-gallery'] (finish).

import type {GuessView} from '../api.ts'

export const PerfectGalleryEndpoint = {
  List: 'api/f/perfect-gallery/list',
} as const

/** Entries kept per player; the oldest are dropped past this. */
export const GALLERY_MAX = 60
/** Longest prompt kept on an entry. */
export const GALLERY_PROMPT_MAX = 200

export type GalleryEntry = {
  /** Post day the board was played on. */
  day: number
  prompt: string
  /** Epoch ms of the finish. */
  at: number
  strikes: number
  strikesMax: number
  /** Final score after adjustments. */
  score: number
  tiles: number
  seeded: boolean
}

export type PerfectGalleryRsp = {
  entries: GalleryEntry[]
  /** Perfect boards without a strike. */
  flawless: number
}

/** StateRsp extras: just the count (the list is fetched when the panel opens). */
export type PerfectGalleryStateExtras = {count: number}

/** Finish extras when the game just perfected a board. */
export type PerfectGalleryFinishExtras = {
  count: number
  added: GalleryEntry
}

/** All tiles found and the game won. */
export function isPerfectGame(
  view: Pick<GuessView, 'status' | 'tiles'>,
): boolean {
  return (
    view.status === 'won' &&
    view.tiles.length > 0 &&
    view.tiles.every(t => t.found)
  )
}

/** "No strikes", "1 strike", "2 strikes". */
export function strikesText(n: number): string {
  if (!(n > 0)) return 'No strikes'
  return `${n} ${n === 1 ? 'strike' : 'strikes'}`
}

/** "8 Dec 2026" in UTC, so every player sees the same date. */
export function galleryDate(at: number): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ]
  const d = new Date(at)
  if (!Number.isFinite(d.getTime())) return ''
  return `${d.getUTCDate()} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

export function isGalleryEntry(v: unknown): v is GalleryEntry {
  if (!v || typeof v !== 'object') return false
  const e = v as GalleryEntry
  return (
    Number.isInteger(e.day) &&
    e.day > 0 &&
    typeof e.prompt === 'string' &&
    typeof e.at === 'number' &&
    Number.isFinite(e.at) &&
    Number.isInteger(e.strikes) &&
    e.strikes >= 0 &&
    Number.isInteger(e.strikesMax) &&
    typeof e.score === 'number' &&
    Number.isFinite(e.score) &&
    Number.isInteger(e.tiles) &&
    typeof e.seeded === 'boolean'
  )
}

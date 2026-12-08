// Hub organisation (feature "hub-organise"): the "✦ More" hub groups its tiles into labelled
// categories, filters them with a search box and pins favourites (per device) at the top.
// Pure helpers shared by the client hub and the tests; no DOM here.

export const HUB_CATEGORIES = [
  {id: 'play', label: 'Play'},
  {id: 'progress', label: 'Progress'},
  {id: 'community', label: 'Community'},
  {id: 'stats', label: 'Stats'},
  {id: 'settings', label: 'Settings and help'},
  {id: 'mod', label: 'Moderation'},
  {id: 'more', label: 'More'},
] as const

export type HubCategory = (typeof HUB_CATEGORIES)[number]['id']

/** localStorage key (under the client's 'agora:' namespace) for pinned tiles. */
export const HUB_FAVOURITES_KEY = 'hub-organise:favourites'
/** More pins than this stop being a shortcut and become a second hub. */
export const HUB_FAVOURITES_MAX = 8
/** Search box text is cut to this length. */
export const HUB_QUERY_MAX = 40

/** The fields of a hub item these helpers look at. */
export type HubTileInfo = {
  id: string
  label: string
  description?: string
  category?: HubCategory
}

export type HubGroup<T> = {
  id: HubCategory | 'pinned'
  label: string
  items: T[]
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

export function isHubCategory(v: unknown): v is HubCategory {
  return typeof v === 'string' && HUB_CATEGORIES.some(c => c.id === v)
}

/** Lowercase, accents stripped, whitespace collapsed. */
export function foldText(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/** True when every word of the query appears in the label, description or category name. */
export function matchesQuery(item: HubTileInfo, query: string): boolean {
  const words = foldText(query.slice(0, HUB_QUERY_MAX))
    .split(' ')
    .filter(Boolean)
  if (words.length === 0) return true
  const cat = HUB_CATEGORIES.find(c => c.id === (item.category ?? 'more'))
  const hay = foldText(
    `${item.label} ${item.description ?? ''} ${cat?.label ?? ''}`,
  )
  return words.every(w => hay.includes(w))
}

/** Cleans a stored favourites list: valid ids only, no duplicates, capped. */
export function parseFavourites(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string' || !ID_RE.test(v) || out.includes(v)) continue
    out.push(v)
    if (out.length >= HUB_FAVOURITES_MAX) break
  }
  return out
}

/** Adds or removes `id`. Adding to a full list drops the oldest pin. */
export function toggleFavourite(list: readonly string[], id: string): string[] {
  if (!ID_RE.test(id)) return [...list]
  if (list.includes(id)) return list.filter(x => x !== id)
  const next = [...list, id]
  return next.slice(Math.max(0, next.length - HUB_FAVOURITES_MAX))
}

/**
 * Splits the shown items into a "Pinned" group (in pin order) followed by one group per
 * category, in HUB_CATEGORIES order, each keeping registration order. Pinned items are not
 * repeated in their category. Empty groups are dropped.
 */
export function groupHubItems<T extends HubTileInfo>(
  items: readonly T[],
  favourites: readonly string[],
  query = '',
): HubGroup<T>[] {
  const shown = items.filter(i => matchesQuery(i, query))
  const pinned = favourites
    .map(id => shown.find(i => i.id === id))
    .filter((i): i is T => i !== undefined)
  const pinnedIds = new Set(pinned.map(i => i.id))
  const groups: HubGroup<T>[] = []
  if (pinned.length > 0)
    groups.push({id: 'pinned', label: 'Pinned', items: pinned})
  for (const c of HUB_CATEGORIES) {
    const list = shown.filter(
      i =>
        !pinnedIds.has(i.id) &&
        (isHubCategory(i.category) ? i.category : 'more') === c.id,
    )
    if (list.length > 0) groups.push({id: c.id, label: c.label, items: list})
  }
  return groups
}

/** "3 results" / "1 result" / "No matches" for the live region under the search box. */
export function resultsLabel(n: number): string {
  if (n === 0) return 'No matches'
  return `${n} ${n === 1 ? 'result' : 'results'}`
}

// Feature "hub": one toolbar "✦ More" button opening a grid of secondary feature panels, so
// features do not each add a header icon. Feature modules call registerHubItem() at import time
// (module top level); the grid is built when the modal opens, so import order does not matter.
// hub-organise: tiles are grouped by category, filtered by a search box and favourites are
// pinned at the top (per device). feature-toggles: mods can hide items subreddit-wide.
import {
  groupHubItems,
  HUB_FAVOURITES_KEY,
  HUB_QUERY_MAX,
  type HubCategory,
  parseFavourites,
  resultsLabel,
  toggleFavourite,
} from '../../shared/features/hub-organise.ts'
import {h} from '../dom.ts'
import {loadLocal, saveLocal} from '../prefs.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

export type {HubCategory}

export type HubItem = {
  /** Feature id (unique). */
  id: string
  icon: string
  label: string
  /** One short line under the label. */
  description?: string
  /** Section of the hub; items without one go under "More". */
  category?: HubCategory
  /** Hide the tile when this returns false (e.g. mods only, logged-in only). */
  visible?(ctx: FeatureCtx): boolean
  /** Small badge text on the tile (e.g. "3" unread), or null. */
  badge?(ctx: FeatureCtx): string | null
  /** Called when the tile is chosen; the hub modal is closed first. */
  open(ctx: FeatureCtx): void
}

const items: HubItem[] = []

/**
 * Entries left out of the menu because another entry already covers them (practice modes,
 * records, streak tools) or because they only add another points system. The features still
 * load, so scores and stored data are unchanged; delete an id here to bring its entry back.
 */
/** Entries listed first in their section, in this order; the rest follow in load order. */
const FIRST = [
  'archive',
  'tutorial-board',
  'hard-mode',
  'hints',
  'predict',
  'profile-card',
  'achievements',
  'personal-bests',
  'streak-freeze',
  'weekly-recap',
  'community-prompts',
  'hall-of-fame',
  'stats',
  'answer-history',
  'help',
  'settings',
  'mod-dashboard',
]

function firstRank(id: string): number {
  const i = FIRST.indexOf(id)
  return i === -1 ? FIRST.length : i
}

const RETIRED = new Set([
  // Practice: Archive, Practice board, Time attack, Survival and the three quiz modes remain.
  'blitz',
  'speedrun',
  'bonus-round',
  'ghost-replay',
  'prompt-search',
  'holiday-prompts',
  // Score add-ons with their own currencies.
  'combo',
  'daily-wager',
  'golden-guess',
  'mystery-tile',
  'drachma-shop',
  'xp-levels',
  'titles',
  'avatars',
  'daily-quests',
  'weekly-goal',
  'weekly-challenge',
  'tile-bingo',
  'seasons',
  // Records: Hall of Fame, Personal bests and Your stats cover these.
  'perfect-gallery',
  'board-records',
  'streak-milestones',
  'monthly-recap',
  'weekday-stats',
  'guess-efficiency',
  'category-mastery',
  'originality',
  'answer-timeline',
  'word-cloud',
  'bookmarks',
  // Social: Duels, Friends, Shout-outs and Inbox cover these.
  'rival-target',
  'gift-freeze',
  'referrals',
  'teams',
  'tile-reactions',
  'cheers',
  'realtime',
  'community-goal',
  'whats-new',
])

/** Features that keep working but have nothing worth opening from the menu. */
const NO_MENU_ENTRY = new Set(['instant-load', 'typo-guard', 'sound'])

export function featureRetired(id: string): boolean {
  return RETIRED.has(id)
}
/** Ids switched off by the subreddit's mods (feature-toggles). */
let switchedOff = new Set<string>()
/** Only search when there are enough tiles for scanning to be slow. */
const SEARCH_MIN_ITEMS = 8

export function registerHubItem(item: HubItem): void {
  if (items.some(x => x.id === item.id))
    throw Error(`duplicate hub item ${item.id}`)
  items.push(item)
}

export function hubItems(): readonly HubItem[] {
  return items
}

/** Replaces the set of hub items hidden for everyone (called by feature-toggles). */
export function setHubSwitchedOff(ids: Iterable<string>): void {
  switchedOff = new Set(ids)
}

export function hubItemSwitchedOff(id: string): boolean {
  return switchedOff.has(id)
}

function safe<T>(id: string, fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch (err) {
    console.error(`hub item ${id} failed`, err)
    return fallback
  }
}

function loadFavourites(): string[] {
  return parseFavourites(loadLocal<unknown>(HUB_FAVOURITES_KEY, []))
}

let uid = 0

export function openHub(ctx: FeatureCtx): void {
  const shown = items
    .filter(
      i =>
        !RETIRED.has(i.id) &&
        !NO_MENU_ENTRY.has(i.id) &&
        !switchedOff.has(i.id) &&
        safe(i.id, () => i.visible?.(ctx) ?? true, false),
    )
    .sort((a, b) => firstRank(a.id) - firstRank(b.id))
  let close: () => void = () => {}
  if (shown.length === 0) {
    close = ctx.openModal(
      'Menu',
      h('p', {class: 'muted', text: 'Nothing here yet.'}),
      {wide: true},
    )
    return
  }
  const n = ++uid
  let favourites = loadFavourites()
  let query = ''
  const badges = new Map(
    shown.map(i => [i.id, safe(i.id, () => i.badge?.(ctx) ?? null, null)]),
  )

  const groupsEl = h('div', {class: 'f-hub-groups'})
  const status = h('p', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })

  const tile = (i: HubItem): HTMLElement => {
    const pinned = favourites.includes(i.id)
    const badge = badges.get(i.id) ?? null
    const btn = h(
      'button',
      {
        class: 'f-hub-tile',
        attrs: {type: 'button', 'data-hub': i.id},
      },
      h('span', {class: 'f-hub-label', text: i.label}),
      i.description
        ? h('span', {class: 'f-hub-desc muted', text: i.description})
        : null,
      badge ? h('span', {class: 'f-hub-badge', text: badge}) : null,
    )
    btn.addEventListener('click', () => {
      close()
      safe(i.id, () => i.open(ctx), undefined)
    })
    const pin = h('button', {
      class: `f-hub-pin${pinned ? ' is-pinned' : ''}`,
      text: pinned ? '★' : '☆',
      attrs: {
        type: 'button',
        'aria-pressed': String(pinned),
        'aria-label': pinned ? `Unpin ${i.label}` : `Pin ${i.label} to the top`,
        title: pinned ? 'Unpin' : 'Pin to the top',
      },
    })
    pin.addEventListener('click', () => {
      favourites = toggleFavourite(favourites, i.id)
      saveLocal(HUB_FAVOURITES_KEY, favourites)
      render(i.id)
    })
    return h('div', {class: 'f-hub-cell', attrs: {role: 'listitem'}}, btn, pin)
  }

  /** Re-renders the groups; `refocus` keeps keyboard focus on that item's pin button. */
  const render = (refocus?: string): void => {
    const groups = groupHubItems(shown, favourites, query)
    const count = groups.reduce((a, g) => a + g.items.length, 0)
    groupsEl.replaceChildren(
      ...groups.map(g => {
        const headId = `f-hub-head-${n}-${g.id}`
        return h(
          'section',
          {
            class: `f-hub-group f-hub-group-${g.id}`,
            attrs: {'aria-labelledby': headId},
          },
          h('h3', {class: 'f-hub-head', text: g.label, attrs: {id: headId}}),
          h(
            'div',
            {class: 'f-hub-grid', attrs: {role: 'list'}},
            ...g.items.map(tile),
          ),
        )
      }),
    )
    if (count === 0) {
      groupsEl.append(
        h('p', {class: 'muted f-hub-empty', text: 'Nothing matches that.'}),
      )
    }
    status.textContent = query ? resultsLabel(count) : ''
    if (refocus) {
      groupsEl
        .querySelector<HTMLElement>(`[data-hub="${refocus}"] + .f-hub-pin`)
        ?.focus()
    }
  }

  let search: HTMLElement | null = null
  if (shown.length >= SEARCH_MIN_ITEMS) {
    const inputId = `f-hub-search-${n}`
    const input = h('input', {
      class: 'f-hub-search-input',
      attrs: {
        id: inputId,
        type: 'search',
        placeholder: 'Search',
        autocomplete: 'off',
        enterkeyhint: 'search',
        maxlength: String(HUB_QUERY_MAX),
      },
    })
    input.addEventListener('input', () => {
      query = input.value
      render()
    })
    // Enter opens the only match, so search + Enter works as a launcher.
    input.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter') return
      const tiles = groupsEl.querySelectorAll<HTMLButtonElement>('.f-hub-tile')
      if (tiles.length === 1) {
        ev.preventDefault()
        tiles[0]?.click()
      }
    })
    search = h(
      'div',
      {class: 'f-hub-search'},
      h('label', {
        class: 'visually-hidden',
        text: 'Search features',
        attrs: {for: inputId},
      }),
      input,
    )
  }

  render()
  close = ctx.openModal(
    'Menu',
    h('div', {class: 'f-hub stack'}, search, status, groupsEl),
    {wide: true},
  )
}

let mounted = false
registerFeature({
  id: 'hub',
  mount(ctx) {
    if (mounted) return
    mounted = true
    const btn = toolbarButton('Menu', 'Menu', () => openHub(ctx))
    btn.classList.add('tool-btn-text')
    btn.setAttribute('aria-keyshortcuts', 'M')
    ctx.slots.toolbar.append(btn)
  },
})

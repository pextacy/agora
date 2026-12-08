// Main screen vs menu. The main screen shows only the game: board, results, today's question and
// the leaderboard, plus the few features listed in MAIN_SCREEN. Every other feature still mounts
// and updates as before, but into its own off-screen panel; the menu (hub.ts) opens that panel in
// a dialog. Features that already register a menu entry keep it; the rest get one here.
import {h} from './dom.ts'
import {
  featureRetired,
  type HubCategory,
  hubItems,
  registerHubItem,
} from './features/hub.ts'
import type {FeatureCtx, Slots} from './features/registry.ts'

/** Features allowed to draw on the main screen (banners that block play, input helpers). */
const MAIN_SCREEN = new Set([
  'client-errors',
  'loading-skeletons',
  'instant-load',
  'account-gate',
  'game-pause',
  'typo-guard',
  'draft-saver',
  'keyboard-shortcuts',
  'subreddit-settings',
  'focus-mode',
  'text-size',
  'results-tidy',
  'hub',
  // After the game, under one "More stats" disclosure (results-tidy.ts):
  'popular-misses',
  'score-distribution',
  'tile-find-rates',
  'tile-breakdown',
  'first-guess',
  'first-finders',
])

/** Menu section for features that get their menu entry from this module. */
const CATEGORY: Record<string, HubCategory> = {
  help: 'settings',
  settings: 'settings',
  sound: 'settings',
  stats: 'stats',
  insights: 'stats',
  achievements: 'progress',
  'streak-freeze': 'progress',
  'hard-mode': 'play',
  hints: 'play',
  predict: 'play',
  archive: 'play',
  'weekly-recap': 'community',
  'community-prompts': 'community',
  'reddit-comments': 'community',
  realtime: 'community',
  cheers: 'community',
  content: 'community',
  flair: 'progress',
  'near-miss': 'stats',
  'results-polish': 'stats',
  'mod-dashboard': 'mod',
  reports: 'mod',
  'welcome-back': 'progress',
  'ask-polish': 'play',
  leaderboards: 'stats',
  'author-impact': 'stats',
  'reveal-recap': 'stats',
}

/** Menu titles; panels not listed here are named after their own heading. */
const LABEL: Record<string, string> = {
  predict: 'Predict tomorrow’s #1',
  'hard-mode': 'Hard mode',
  hints: 'Hints',
  'weekly-recap': 'Weekly recap',
  cheers: 'Cheers',
  realtime: 'Who is playing',
  content: 'Today’s theme',
}

/** One-line descriptions for entries made here (the others bring their own). */
const DESCRIPTION: Record<string, string> = {
  help: 'Rules, scoring and a short walkthrough',
  settings: 'Theme, contrast, motion, text size',
  sound: 'Turn game sounds on or off',
  stats: 'Games, wins, streaks and averages',
  achievements: 'Badges you have earned',
  archive: 'Replay past boards for practice',
  'weekly-recap': 'The subreddit’s week in answers',
  'mod-dashboard': 'Review answers, merge groups, remove tiles',
  reports: 'Player reports on answers',
  'hard-mode': 'Fewer strikes, higher score',
  predict: 'Guess which answer will rank first',
  'community-prompts': 'Propose and vote on future questions',
  'reddit-comments': 'Post your result as a comment',
  insights: 'How today’s board compares',
  hints: 'Reveal the first letter of an answer',
}

type Parked = {id: string; panel: HTMLElement; toolbar: HTMLElement}

const parked = new Map<string, Parked>()
const ctxCache = new Map<string, FeatureCtx>()
/** Off-screen host that keeps parked panels in the document (some features check isConnected). */
let host: HTMLElement | null = null

function hostEl(): HTMLElement {
  if (host) return host
  host = h('div', {class: 'parked', attrs: {hidden: '', 'aria-hidden': 'true'}})
  document.body.append(host)
  return host
}

function park(id: string): Parked {
  const known = parked.get(id)
  if (known) return known
  const panel = h('div', {
    class: 'parked-panel stack',
    attrs: {'data-feature': id},
  })
  const toolbar = h('div', {class: 'parked-toolbar'})
  hostEl().append(panel, toolbar)
  const p = {id, panel, toolbar}
  parked.set(id, p)
  return p
}

/**
 * The context feature `id` sees: the real slots for main-screen features, a panel otherwise,
 * and null for a retired feature (it does not run).
 */
export function contextFor(id: string, base: FeatureCtx): FeatureCtx | null {
  if (featureRetired(id)) return null
  if (MAIN_SCREEN.has(id)) return base
  const cached = ctxCache.get(id)
  if (cached && cached.state === base.state) return cached
  const p = park(id)
  const slots: Slots = {
    toolbar: p.toolbar,
    header: p.panel,
    guessExtra: p.panel,
    resultsExtra: p.panel,
    askExtra: p.panel,
    footer: p.panel,
  }
  const ctx = {...base, slots}
  ctxCache.set(id, ctx)
  return ctx
}

function hasContent(el: HTMLElement): boolean {
  for (const child of el.children) {
    if (
      child instanceof HTMLElement &&
      !child.hidden &&
      child.childElementCount + (child.textContent?.trim().length ?? 0) > 0
    )
      return true
  }
  return false
}

function headingOf(el: HTMLElement): string | null {
  const head = el.querySelector('h2, h3, .card-title')
  const text = head?.textContent?.replace(/\s+/g, ' ').trim()
  return text ? text.replace(/^[^\p{L}\p{N}“"]+/u, '').slice(0, 40) : null
}

const comparable = (s: string): string =>
  s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/**
 * The dialog header already shows the panel's title: hide the panel's own first heading when it
 * says the same thing, along with a small label right above it.
 */
function hideRepeatedTitle(panel: HTMLElement, title: string): void {
  for (const el of panel.querySelectorAll('.is-repeat-title')) {
    el.classList.remove('is-repeat-title')
  }
  const head = panel.querySelector<HTMLElement>('h2, h3, .card-title')
  if (!head || comparable(head.textContent ?? '') !== comparable(title)) return
  head.classList.add('is-repeat-title')
  const before = head.previousElementSibling
  if (
    before instanceof HTMLElement &&
    before.childElementCount === 0 &&
    (before.textContent?.length ?? 0) < 24
  ) {
    before.classList.add('is-repeat-title')
  }
}

function titleCase(id: string): string {
  const s = id.replace(/-/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

/**
 * Called once after features mount: turns parked toolbar buttons and parked panels into menu
 * entries, unless the feature already has an entry of its own.
 */
export function registerParkedMenuItems(): void {
  const taken = new Set(hubItems().map(i => i.id))
  for (const p of parked.values()) {
    const category = CATEGORY[p.id] ?? 'more'
    for (const btn of p.toolbar.querySelectorAll<HTMLButtonElement>('button')) {
      const label =
        LABEL[p.id] ?? btn.getAttribute('aria-label') ?? titleCase(p.id)
      const id = taken.has(p.id) ? `${p.id}:${label}` : p.id
      if (taken.has(id)) continue
      taken.add(id)
      registerHubItem({
        id,
        icon: '',
        label,
        description: DESCRIPTION[p.id],
        category,
        visible: () => btn.isConnected && !btn.hidden,
        open: () => btn.click(),
      })
    }
    if (taken.has(p.id)) continue
    taken.add(p.id)
    registerHubItem({
      id: p.id,
      icon: '',
      get label() {
        return LABEL[p.id] ?? headingOf(p.panel) ?? titleCase(p.id)
      },
      description: DESCRIPTION[p.id],
      category,
      visible: () => hasContent(p.panel),
      open: ctx => {
        const title = LABEL[p.id] ?? headingOf(p.panel) ?? titleCase(p.id)
        p.panel.classList.add('is-open')
        hideRepeatedTitle(p.panel, title)
        // Features redraw their panel when data arrives; check the title again after each redraw.
        const watch =
          typeof MutationObserver === 'function'
            ? new MutationObserver(() => hideRepeatedTitle(p.panel, title))
            : null
        watch?.observe(p.panel, {childList: true, subtree: true})
        ctx.openModal(title, p.panel, {
          wide: true,
          onClose: () => {
            watch?.disconnect()
            p.panel.classList.remove('is-open')
            hostEl().append(p.panel)
          },
        })
      },
    })
  }
}

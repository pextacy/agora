// Feature "whats-new": a short changelog shown once per app version (remembered in
// localStorage), and a "What's new" hub tile to read it again. First-time players are not shown
// it (everything is new to them): their version is recorded silently instead.
import {
  parseSeen,
  shouldAutoShow,
  unseenEntries,
  WHATS_NEW,
  WHATS_NEW_ID,
  WHATS_NEW_VERSION,
  type WhatsNewEntry,
} from '../../shared/features/whats-new.ts'
import {h} from '../dom.ts'
import {loadLocal, saveLocal} from '../prefs.ts'
import {tourActive} from './help-tour.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = WHATS_NEW_ID
const SEEN_KEY = `f:${ID}:seen`
/** Written by the welcome tour (help-tour.ts) once a player has been onboarded. */
const ONBOARDED_KEY = 'f:help:onboarded'
/** Wait for the first render (and any welcome UI) before opening on our own. */
const AUTO_DELAY_MS = 1500

function seenVersion(): string | null {
  return parseSeen(loadLocal<unknown>(SEEN_KEY, null))
}

function markSeen(): void {
  saveLocal(SEEN_KEY, {seen: WHATS_NEW_VERSION, at: Date.now()})
}

function entryView(e: WhatsNewEntry): HTMLElement {
  return h(
    'section',
    {class: 'f-whats-new-entry', attrs: {'aria-label': `Changes on ${e.date}`}},
    h('h3', {class: 'f-whats-new-date', text: e.date}),
    h(
      'ul',
      {class: 'f-whats-new-list'},
      ...e.items.map(i => h('li', {text: i})),
    ),
  )
}

function open(ctx: FeatureCtx, entries: readonly WhatsNewEntry[]): void {
  markSeen()
  let close: () => void = () => {}
  const ok = h('button', {
    class: 'btn btn-primary',
    text: 'Got it',
    attrs: {type: 'button'},
    on: {click: () => close()},
  })
  const body = h(
    'div',
    {class: 'stack f-whats-new'},
    ...entries.map(entryView),
    h('div', {class: 'row f-whats-new-actions'}, ok),
  )
  close = ctx.openModal('What’s new', body)
}

function anyModalOpen(): boolean {
  const root = document.getElementById('modal-root')
  return !!root && root.childElementCount > 0
}

registerHubItem({
  id: ID,
  icon: '📰',
  label: 'What’s new',
  category: 'settings',
  description: 'Recent changes to the game',
  badge: () => (seenVersion() === WHATS_NEW_VERSION ? null : 'New'),
  open: ctx => open(ctx, WHATS_NEW),
})

function isTyping(): boolean {
  const el = document.activeElement
  if (!(el instanceof HTMLElement)) return false
  return (
    el.isContentEditable ||
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement
  )
}

registerFeature({
  id: ID,
  mount(ctx) {
    const seen = seenVersion()
    const firstVisit = loadLocal<unknown>(ONBOARDED_KEY, null) === null
    if (!shouldAutoShow(seen, WHATS_NEW_VERSION, firstVisit)) {
      if (seen !== WHATS_NEW_VERSION) markSeen()
      return
    }
    const fresh = unseenEntries(seen)
    if (fresh.length === 0) {
      markSeen()
      return
    }
    setTimeout(() => {
      // Never stack on top of another dialog; try again on the next visit instead.
      if (anyModalOpen() || seenVersion() === WHATS_NEW_VERSION) return
      // Nor steal focus from a player who is typing or taking the tour.
      if (tourActive() || isTyping()) return
      open(ctx, fresh)
    }, AUTO_DELAY_MS)
  },
})

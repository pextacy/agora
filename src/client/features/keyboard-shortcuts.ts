// Feature "keyboard-shortcuts": one global key map ("/" guess box, "m" More, "l" leaderboard,
// "s" settings, "h" how to play, "?" this sheet). The help feature already listened for "/" and
// "?"; this listener runs first (capture phase) and marks handled keys with preventDefault, which
// help's own listener respects, so each key does exactly one thing. Nothing fires while the
// player types, while a dialog is open (Esc belongs to the dialog) or during the walkthrough.
import {
  actionFor,
  SHORTCUTS,
  type ShortcutAction,
} from '../../shared/features/keyboard-shortcuts.ts'
import {h} from '../dom.ts'
import {tourActive} from './help-tour.ts'
import {openHub, registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'
import {SETTINGS_OPEN_EVENT} from './settings.ts'

const ID = 'keyboard-shortcuts'
const C = `f-${ID}`
const HELP_OPEN_EVENT = 'agora:help-open'

let ctxRef: FeatureCtx | null = null

function sheet(): HTMLElement {
  return h(
    'div',
    {class: `${C} stack`},
    h(
      'table',
      {class: `${C}-table`},
      h('caption', {class: 'visually-hidden', text: 'Keyboard shortcuts'}),
      h(
        'tbody',
        {},
        ...SHORTCUTS.map(s =>
          h(
            'tr',
            {},
            h(
              'th',
              {attrs: {scope: 'row'}},
              ...s.keys.map(k => h('kbd', {class: `${C}-kbd`, text: k})),
            ),
            h('td', {text: s.label}),
          ),
        ),
      ),
    ),
    h('p', {
      class: `${C}-note muted`,
      text: 'Shortcuts pause while you type in a box.',
    }),
  )
}

function openSheet(ctx: FeatureCtx): void {
  ctx.openModal('Keyboard shortcuts', sheet())
}

function focusInput(): boolean {
  const input =
    document.querySelector<HTMLInputElement>('#guess-input:not(:disabled)') ??
    document.querySelector<HTMLInputElement>('#ask .ask-input:not(:disabled)')
  if (!input) return false
  input.scrollIntoView({block: 'center'})
  input.focus()
  return true
}

function goLeaderboard(): boolean {
  const lb = document.getElementById('leaderboard')
  if (!lb || lb.hidden || lb.getClientRects().length === 0) return false
  if (!lb.hasAttribute('tabindex')) lb.setAttribute('tabindex', '-1')
  lb.scrollIntoView({block: 'start'})
  lb.focus({preventScroll: true})
  return true
}

function run(action: ShortcutAction, ctx: FeatureCtx): boolean {
  switch (action) {
    case 'focus-input':
      return focusInput()
    case 'leaderboard':
      return goLeaderboard()
    case 'hub':
      openHub(ctx)
      return true
    case 'settings':
      document.dispatchEvent(new Event(SETTINGS_OPEN_EVENT))
      return true
    case 'help':
      document.dispatchEvent(new Event(HELP_OPEN_EVENT))
      return true
    case 'sheet':
      openSheet(ctx)
      return true
  }
}

function onKey(ev: KeyboardEvent): void {
  const ctx = ctxRef
  if (!ctx || ev.defaultPrevented) return
  if (document.body.classList.contains('modal-open') || tourActive()) return
  const t = ev.target instanceof HTMLElement ? ev.target : null
  const action = actionFor({
    key: ev.key,
    ctrlKey: ev.ctrlKey,
    metaKey: ev.metaKey,
    altKey: ev.altKey,
    repeat: ev.repeat,
    targetTag: t?.tagName,
    targetType: t instanceof HTMLInputElement ? t.type : undefined,
    targetEditable: t?.isContentEditable,
  })
  if (!action) return
  if (run(action, ctx)) ev.preventDefault()
}

/** Only devices with a keyboard-like pointer get the tile; it is noise on phones. */
function hasKeyboard(): boolean {
  try {
    return matchMedia('(hover: hover) and (pointer: fine)').matches
  } catch {
    return false
  }
}

registerHubItem({
  id: ID,
  category: 'settings',
  icon: '',
  label: 'Shortcuts',
  description: 'Keys for the main actions',
  visible: hasKeyboard,
  open: openSheet,
})

let mounted = false
registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    if (mounted) return
    mounted = true
    document.addEventListener('keydown', onKey, true)
  },
})

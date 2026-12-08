// Settings feature (#3 settings modal, #4 colour-blind mode), plus the "Reading and layout"
// group: text size (text-size.ts) and Classic mode (focus-mode.ts).
// All preferences are per device (src/client/prefs.ts → localStorage) and are reflected on <html>
// as data-theme / data-motion / data-colorblind / data-contrast; public/styles.css reacts to those.
import {
  TEXT_SIZE_DEFAULT,
  TEXT_SIZES,
  type TextSize,
  textSizeNote,
} from '../../shared/features/text-size.ts'
import {h, vibrate} from '../dom.ts'
import {
  applyPrefsToDocument,
  getPrefs,
  onPrefsChange,
  type Prefs,
  setPrefs,
} from '../prefs.ts'
import './focus-mode.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'
import {currentTextSize, setTextSize} from './text-size.ts'

const ID = 'settings'
/** Other features (keyboard shortcuts) open Settings with this DOM event. */
export const SETTINGS_OPEN_EVENT = 'agora:settings-open'

type Choice<V extends string> = {
  value: V
  label: string
}

const THEMES: readonly Choice<Prefs['theme']>[] = [
  {value: 'system', label: 'System'},
  {value: 'light', label: 'Light'},
  {value: 'dark', label: 'Dark'},
]

const MOTIONS: readonly Choice<Prefs['motion']>[] = [
  {value: 'system', label: 'System'},
  {value: 'reduced', label: 'Reduced'},
  {value: 'full', label: 'Full'},
]

type ToggleKey =
  | 'haptics'
  | 'sound'
  | 'highContrast'
  | 'colorblind'
  | 'classicMode'

const TEXT_SIZE_CHOICES: readonly Choice<TextSize>[] = TEXT_SIZES.map(s => ({
  value: s.value,
  label: s.value === 'xl' ? 'Largest' : s.name,
}))

const CLASSIC = {
  key: 'classicMode',
  label: 'Classic mode',
  hint: 'Just the daily game: the board, the question and the leaderboard. Extras are hidden.',
} as const

const TOGGLES: readonly {key: ToggleKey; label: string; hint: string}[] = [
  {
    key: 'sound',
    label: 'Sound effects',
    hint: 'Soft chimes for hits, misses and the final tally.',
  },
  {
    key: 'haptics',
    label: 'Haptics',
    hint: 'A short buzz on hits and misses, on devices that support it.',
  },
  {
    key: 'highContrast',
    label: 'High contrast',
    hint: 'Stronger text, outlines and colors.',
  },
  {
    key: 'colorblind',
    label: 'Color-blind palette',
    hint: 'Blue for found, orange for misses, on the board and in your share text.',
  },
]

const DEFAULTS: Pick<Prefs, 'theme' | 'motion' | ToggleKey | 'textSize'> = {
  theme: 'system',
  motion: 'system',
  textSize: TEXT_SIZE_DEFAULT,
  classicMode: false,
  sound: false,
  haptics: true,
  highContrast: false,
  colorblind: false,
}

// ------------------------------------------------------------------ environment helpers

function media(query: string): MediaQueryList | null {
  try {
    return typeof matchMedia === 'function' ? matchMedia(query) : null
  } catch {
    return null
  }
}

const darkQuery = media('(prefers-color-scheme: dark)')
const reducedQuery = media('(prefers-reduced-motion: reduce)')

function systemTheme(): 'light' | 'dark' {
  return darkQuery?.matches ? 'dark' : 'light'
}

function systemMotion(): 'reduced' | 'full' {
  return reducedQuery?.matches ? 'reduced' : 'full'
}

/** True when animations should be skipped, honouring the in-game setting over the OS. */
export function motionIsReduced(p: Prefs = getPrefs()): boolean {
  if (p.motion === 'reduced') return true
  if (p.motion === 'full') return false
  return systemMotion() === 'reduced'
}

/** Keeps <meta name="color-scheme"> in step so native controls/scrollbars match the forced theme. */
function syncColorSchemeMeta(p: Prefs): void {
  const meta = document.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]',
  )
  if (!meta) return
  meta.content = p.theme === 'system' ? 'light dark' : p.theme
}

let vibrateGuarded = false

/**
 * dom.ts vibrate() does not know about prefs; guard the platform call so "Haptics off" takes
 * effect immediately for every feature without each one checking the preference.
 */
function guardVibrate(): void {
  if (vibrateGuarded) return
  vibrateGuarded = true
  try {
    type Vibrate = (pattern: VibratePattern) => boolean
    const nav = navigator as Navigator & {vibrate?: unknown}
    if (typeof nav.vibrate !== 'function') return
    const original = nav.vibrate as Vibrate
    const guarded = (pattern: VibratePattern): boolean =>
      getPrefs().haptics ? original.call(nav, pattern) : false
    Object.defineProperty(nav, 'vibrate', {
      configurable: true,
      writable: true,
      value: guarded,
    })
  } catch {
    // Read-only navigator: haptics-off then relies on callers checking prefs.haptics.
  }
}

function vibrateSupported(): boolean {
  try {
    return typeof navigator.vibrate === 'function'
  } catch {
    return false
  }
}

// ------------------------------------------------------------------ colour-blind share text

const SHARE_MAP: Record<string, string> = {
  '🟩': '🟦',
  '🟥': '🟧',
}

export function colorblindShare(text: string): string {
  return text.replace(/🟩|🟥/gu, m => SHARE_MAP[m] ?? m)
}

// ------------------------------------------------------------------ modal UI

type Ui = {
  root: HTMLElement
  sync(p: Prefs): void
}

let ui: Ui | null = null
let uid = 0

function segmented<V extends string>(
  name: string,
  legend: string,
  choices: readonly Choice<V>[],
  current: () => V,
  onPick: (v: V) => void,
  note: HTMLElement,
): {el: HTMLElement; sync: () => void} {
  const group = `f-settings-${name}-${++uid}`
  const inputs: HTMLInputElement[] = []
  const options = choices.map(c => {
    const input = h('input', {
      class: 'f-settings-seg-input',
      attrs: {
        type: 'radio',
        name: group,
        value: c.value,
      },
    })
    input.addEventListener('change', () => {
      if (input.checked) onPick(c.value)
    })
    inputs.push(input)
    return h(
      'label',
      {class: 'f-settings-seg-opt'},
      input,
      h('span', {class: 'f-settings-seg-label', text: c.label}),
    )
  })
  const el = h(
    'fieldset',
    {class: 'f-settings-group'},
    h('legend', {class: 'f-settings-legend', text: legend}),
    h('div', {class: 'f-settings-seg'}, ...options),
    note,
  )
  const sync = (): void => {
    const v = current()
    for (const i of inputs) i.checked = i.value === v
  }
  sync()
  return {el, sync}
}

function toggleRow(
  key: ToggleKey,
  label: string,
  hint: string,
): {el: HTMLElement; sync: () => void} {
  const id = `f-settings-${key}-${++uid}`
  const hintId = `${id}-hint`
  const input = h('input', {
    class: 'f-settings-switch-input',
    attrs: {
      type: 'checkbox',
      role: 'switch',
      id,
      'aria-describedby': hintId,
    },
  })
  input.addEventListener('change', () => {
    const on = input.checked
    input.setAttribute('aria-checked', String(on))
    setPrefs({[key]: on} as Partial<Prefs>)
    if (key === 'haptics' && on) vibrate(20)
  })
  const hintEl = h('span', {
    class: 'f-settings-hint',
    text: hint,
    attrs: {id: hintId},
  })
  const el = h(
    'div',
    {class: 'f-settings-toggle'},
    h(
      'label',
      {class: 'f-settings-toggle-text', attrs: {for: id}},
      h('span', {class: 'f-settings-toggle-label', text: label}),
      hintEl,
    ),
    h(
      'span',
      {class: 'f-settings-switch'},
      input,
      h('span', {
        class: 'f-settings-switch-track',
        attrs: {'aria-hidden': 'true'},
      }),
    ),
  )
  const sync = (): void => {
    const on = getPrefs()[key] === true
    input.checked = on
    input.setAttribute('aria-checked', String(on))
  }
  if (key === 'haptics' && !vibrateSupported()) {
    hintEl.textContent = `${hint} This device doesn’t support vibration.`
  }
  sync()
  return {el, sync}
}

/** Mini sample of the cues the palette affects, so the change is visible inside the modal. */
function preview(): HTMLElement {
  return h(
    'div',
    {class: 'f-settings-preview', attrs: {'aria-hidden': 'true'}},
    h(
      'div',
      {class: 'f-settings-preview-tiles'},
      h(
        'span',
        {class: 'f-settings-sample f-settings-sample-found'},
        h('b', {text: '1'}),
        h('span', {text: 'Found'}),
      ),
      h(
        'span',
        {class: 'f-settings-sample f-settings-sample-missed'},
        h('b', {text: '2'}),
        h('span', {text: 'Missed'}),
      ),
    ),
    h(
      'div',
      {class: 'f-settings-preview-row'},
      h('span', {class: 'f-settings-chip', text: 'wrong guess'}),
      h(
        'span',
        {class: 'f-settings-strikes'},
        h('span', {class: 'f-settings-strike is-used'}),
        h('span', {class: 'f-settings-strike'}),
        h('span', {class: 'f-settings-strike'}),
      ),
      h('span', {class: 'f-settings-emoji', text: ''}),
    ),
  )
}

function buildUi(ctx: FeatureCtx): Ui {
  const themeNote = h('p', {class: 'f-settings-note muted'})
  const motionNote = h('p', {class: 'f-settings-note muted'})
  const theme = segmented(
    'theme',
    'Theme',
    THEMES,
    () => getPrefs().theme,
    v => setPrefs({theme: v}),
    themeNote,
  )
  const motion = segmented(
    'motion',
    'Motion',
    MOTIONS,
    () => getPrefs().motion,
    v => setPrefs({motion: v}),
    motionNote,
  )
  const sizeNote = h('p', {class: 'f-settings-note muted'})
  const size = segmented(
    'text-size',
    'Text size',
    TEXT_SIZE_CHOICES,
    currentTextSize,
    setTextSize,
    sizeNote,
  )
  const classic = toggleRow(CLASSIC.key, CLASSIC.label, CLASSIC.hint)
  const toggles = TOGGLES.map(t => toggleRow(t.key, t.label, t.hint))
  const prev = preview()
  const emoji = prev.querySelector<HTMLElement>('.f-settings-emoji')

  const reset = h('button', {
    class: 'btn btn-ghost f-settings-reset',
    text: 'Reset to defaults',
    attrs: {type: 'button'},
  })
  reset.addEventListener('click', () => {
    setPrefs({...DEFAULTS})
    ctx.toast('Settings reset')
  })

  const root = h(
    'div',
    {class: 'f-settings stack'},
    theme.el,
    motion.el,
    h(
      'fieldset',
      {class: 'f-settings-group'},
      h('legend', {class: 'f-settings-legend', text: 'Reading and layout'}),
      size.el,
      classic.el,
    ),
    h(
      'fieldset',
      {class: 'f-settings-group'},
      h('legend', {
        class: 'f-settings-legend',
        text: 'Feedback and accessibility',
      }),
      ...toggles.map(t => t.el),
    ),
    h(
      'section',
      {class: 'f-settings-group', attrs: {'aria-label': 'Palette preview'}},
      h('p', {class: 'f-settings-legend', text: 'Preview'}),
      prev,
    ),
    h(
      'div',
      {class: 'f-settings-foot'},
      h('p', {
        class: 'muted f-settings-small',
        text: 'Saved on this device and applied instantly.',
      }),
      reset,
    ),
  )

  const sync = (p: Prefs): void => {
    theme.sync()
    motion.sync()
    size.sync()
    classic.sync()
    for (const t of toggles) t.sync()
    sizeNote.textContent = textSizeNote(currentTextSize())
    themeNote.textContent =
      p.theme === 'system'
        ? `Following your device: currently ${systemTheme()}.`
        : `Always ${p.theme}, whatever your device uses.`
    motionNote.textContent =
      p.motion === 'system'
        ? `Following your device: animations are currently ${systemMotion() === 'reduced' ? 'reduced' : 'on'}.`
        : p.motion === 'reduced'
          ? 'Plaque flips, shakes and confetti are switched off.'
          : 'All animations play, even if your device asks for less motion.'
    if (emoji) emoji.textContent = p.colorblind ? '🟦🟧🟦' : '🟩🟥🟩'
  }
  sync(getPrefs())
  return {root, sync}
}

function openSettings(ctx: FeatureCtx): void {
  const built = buildUi(ctx)
  ui = built
  ctx.openModal('Settings', built.root, {
    onClose: () => {
      if (ui === built) ui = null
    },
  })
}

// ------------------------------------------------------------------ registration

function onAnyChange(p: Prefs): void {
  syncColorSchemeMeta(p)
  ui?.sync(p)
}

let mounted = false

registerFeature({
  id: ID,
  mount(ctx) {
    if (mounted) return
    mounted = true
    guardVibrate()
    const p = getPrefs()
    applyPrefsToDocument(p)
    syncColorSchemeMeta(p)
    onPrefsChange(onAnyChange)
    // System changes while the modal is open (or theme 'system') refresh the notes.
    const onSystem = (): void => ui?.sync(getPrefs())
    darkQuery?.addEventListener?.('change', onSystem)
    reducedQuery?.addEventListener?.('change', onSystem)
    document.addEventListener(SETTINGS_OPEN_EVENT, () => openSettings(ctx))
    const btn = toolbarButton('Settings', 'Settings', () => openSettings(ctx))
    btn.setAttribute('aria-keyshortcuts', 'S')
    const bar = ctx.slots.toolbar
    bar.append(btn)
    // Settings is always the last toolbar button, even when another feature appends its
    // button later (e.g. a mod-only button added once state arrives).
    new MutationObserver(() => {
      if (btn.parentElement === bar && bar.lastElementChild !== btn)
        bar.append(btn)
    }).observe(bar, {childList: true})
  },
  transformShare(text) {
    return getPrefs().colorblind ? colorblindShare(text) : text
  },
})

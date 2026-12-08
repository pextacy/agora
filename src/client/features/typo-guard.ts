// Feature "typo-guard": before a guess is sent, a capture-phase submit listener on the guess
// form checks it against this game's misses. A duplicate (same text after case / plural /
// accent normalisation, the same synonym, or one typo away) is held back and an inline chip
// under the board says "You already tried something like that" with "Guess anyway" (or Enter
// again) to send it regardless. Counts of warnings / overrides are kept on this device (prefs)
// and, for logged-in players, verified and tallied by src/server/features/typo-guard.ts.
// The core form (src/client/board.ts) is not modified: the listener runs on `document` in the
// capture phase, before the form's own submit handler.
import {showLoginPrompt} from '@devvit/web/client'
import {answerKey} from '../../cluster/cluster.ts'
import {editDistance} from '../../cluster/distance.ts'
import {normalise} from '../../cluster/normalise.ts'
import {
  makeTally,
  TYPO_GUARD_MAX_EDITS,
  TYPO_GUARD_MIN_FUZZY_LENGTH,
  TypoGuardEndpoint,
  type TypoGuardExtras,
  type TypoGuardKind,
  type TypoGuardOutcome,
  type TypoGuardReportReq,
  type TypoGuardReportRsp,
  type TypoGuardTally,
} from '../../shared/features/typo-guard.ts'
import {plural} from '../../shared/util.ts'
import {h} from '../dom.ts'
import {getPrefs, setPrefs} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'typo-guard'
const PREF_KEY = 'typoGuard'
const CHIP_TEXT_ID = 'f-typo-guard-text'

// ------------------------------------------------------------------ pure helpers
// Keep guardKey / closestMiss identical to src/server/features/typo-guard-match.ts.

export type TypoMatch = {miss: string; kind: TypoGuardKind}

/** Case / plural / accent / verb-form normalised text with spaces removed. */
export function guardKey(raw: string): string {
  if (typeof raw !== 'string') return ''
  return normalise(raw).replaceAll(' ', '')
}

/** The earlier miss `guess` duplicates ('same' beats 'close'), or null. */
export function closestMiss(
  guess: string,
  misses: readonly string[],
): TypoMatch | null {
  const g = guardKey(guess)
  if (!g) return null
  const ga = answerKey(guess)
  let close: TypoMatch | null = null
  for (const miss of misses) {
    if (typeof miss !== 'string') continue
    const k = guardKey(miss)
    if (!k) continue
    if (k === g || (ga !== '' && answerKey(miss) === ga)) {
      return {miss, kind: 'same'}
    }
    if (
      close === null &&
      Math.min(k.length, g.length) >= TYPO_GUARD_MIN_FUZZY_LENGTH &&
      editDistance(k, g, TYPO_GUARD_MAX_EDITS) <= TYPO_GUARD_MAX_EDITS
    ) {
      close = {miss, kind: 'close'}
    }
  }
  return close
}

/** Local (this device) settings + stats, stored under prefs.typoGuard. */
export type LocalGuard = {enabled: boolean; warned: number; overridden: number}

export function parseLocal(v: unknown): LocalGuard {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  const t = makeTally(o.warned, o.overridden)
  return {
    enabled: o.enabled !== false,
    warned: t.warned,
    overridden: t.overridden,
  }
}

export function warningText(m: TypoMatch): string {
  return m.kind === 'same'
    ? `You already tried that: “${m.miss}”.`
    : `You already tried something like that: “${m.miss}”.`
}

export function tallyLine(t: TypoGuardTally): string {
  if (t.warned === 0) return 'No repeats caught yet.'
  const caught = `${plural(t.warned, 'repeat', 'repeats')} caught`
  return t.overridden > 0
    ? `${caught} · ${t.prevented} skipped, ${t.overridden} sent anyway`
    : `${caught} · all skipped`
}

// ------------------------------------------------------------------ state

let fctx: FeatureCtx | null = null
let root: HTMLElement | null = null
let listening = false
/** Guard key of the guess the chip currently warns about. */
let warnedKey: string | null = null
/** Guard key allowed through once (after "Guess anyway"). */
let bypassKey: string | null = null
let serverExtras: TypoGuardExtras | null = null
/** Post day the server extras belong to. */
let extrasDay: number | null = null

function local(): LocalGuard {
  return parseLocal(getPrefs()[PREF_KEY])
}

function saveLocal(patch: Partial<LocalGuard>): LocalGuard {
  const next = {...local(), ...patch}
  setPrefs({[PREF_KEY]: next})
  return next
}

function isExtras(v: unknown): v is TypoGuardExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as TypoGuardExtras
  return (
    !!x.game &&
    !!x.total &&
    typeof x.game.warned === 'number' &&
    typeof x.total.warned === 'number'
  )
}

function guessInput(form: HTMLFormElement): HTMLInputElement | null {
  return form.querySelector<HTMLInputElement>('.guess-input')
}

function guessForm(): HTMLFormElement | null {
  return document.querySelector<HTMLFormElement>('form.guess-form')
}

function isGuessForm(t: EventTarget | null): t is HTMLFormElement {
  return t instanceof HTMLFormElement && t.classList.contains('guess-form')
}

// ------------------------------------------------------------------ server reports

async function report(
  ctx: FeatureCtx,
  guess: string,
  outcome: TypoGuardOutcome,
): Promise<void> {
  if (ctx.state()?.username == null) return
  const body: TypoGuardReportReq = {guess, outcome}
  try {
    const rsp = await ctx.post<TypoGuardReportRsp>(
      TypoGuardEndpoint.Report,
      body,
    )
    if (rsp.ok) {
      serverExtras = {game: rsp.data.game, total: rsp.data.total}
      extrasDay = ctx.state()?.day ?? null
    } else if (rsp.error.code !== 'rate_limited') {
      console.warn('typo-guard: report not counted', rsp.error)
    }
  } catch (err) {
    console.error('typo-guard: report failed', err)
  }
}

// ------------------------------------------------------------------ chip

function hideChip(): void {
  warnedKey = null
  if (root) {
    root.replaceChildren()
    root.hidden = true
  }
  const form = guessForm()
  const input = form ? guessInput(form) : null
  if (input?.getAttribute('aria-describedby') === CHIP_TEXT_ID) {
    input.removeAttribute('aria-describedby')
  }
}

function focusInput(): void {
  const form = guessForm()
  const input = form ? guessInput(form) : null
  input?.focus()
}

function sendAnyway(): void {
  const form = guessForm()
  const input = form ? guessInput(form) : null
  if (!form || !input) {
    hideChip()
    return
  }
  bypassKey = guardKey(input.value)
  if (typeof form.requestSubmit === 'function') form.requestSubmit()
  else form.querySelector<HTMLButtonElement>('button[type="submit"]')?.click()
}

function showChip(
  match: TypoMatch,
  key: string,
  input: HTMLInputElement,
): void {
  if (!root) return
  warnedKey = key
  const anyway = h('button', {
    class: 'btn btn-primary f-typo-guard-anyway',
    text: 'Guess anyway',
    attrs: {type: 'button'},
    on: {click: () => sendAnyway()},
  })
  const edit = h('button', {
    class: 'btn btn-ghost f-typo-guard-edit',
    text: 'Edit guess',
    attrs: {type: 'button'},
    on: {
      click: () => {
        hideChip()
        const form = guessForm()
        const i = form ? guessInput(form) : null
        i?.focus()
        i?.select()
      },
    },
  })
  const chip = h(
    'div',
    {
      class: 'f-typo-guard-chip',
      attrs: {role: 'group', 'aria-labelledby': CHIP_TEXT_ID},
    },
    h(
      'p',
      {class: 'f-typo-guard-text', attrs: {id: CHIP_TEXT_ID, role: 'alert'}},
      h('strong', {text: warningText(match)}),
      ' ',
      h('span', {
        class: 'muted f-typo-guard-hint',
        text: 'Press Enter again to send it anyway.',
      }),
    ),
    h('div', {class: 'f-typo-guard-actions row'}, anyway, edit),
  )
  chip.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') {
      ev.stopPropagation()
      hideChip()
      focusInput()
    }
  })
  root.replaceChildren(chip)
  root.hidden = false
  input.setAttribute('aria-describedby', CHIP_TEXT_ID)
}

// ------------------------------------------------------------------ DOM listeners

function onSubmitCapture(ev: Event): void {
  const ctx = fctx
  const form = ev.target
  if (!ctx || !isGuessForm(form)) return
  const input = guessInput(form)
  // A busy core form ignores the submit itself; nothing to guard.
  if (!input || input.readOnly) return
  const value = input.value.trim()
  const key = guardKey(value)
  if (!key) return

  if (bypassKey !== null && bypassKey === key) {
    bypassKey = null
    hideChip()
    saveLocal({overridden: local().overridden + 1})
    void report(ctx, value, 'overridden')
    return
  }
  bypassKey = null
  // Enter again on the guess the chip warns about = "Guess anyway".
  if (warnedKey !== null && warnedKey === key) {
    hideChip()
    saveLocal({overridden: local().overridden + 1})
    void report(ctx, value, 'overridden')
    return
  }

  const s = ctx.state()
  const view = s?.guess
  if (!local().enabled || !view || view.status !== 'playing') return
  const match = closestMiss(value, view.misses)
  if (!match) {
    hideChip()
    return
  }
  ev.preventDefault()
  ev.stopImmediatePropagation()
  showChip(match, key, input)
  saveLocal({warned: local().warned + 1})
  void report(ctx, value, 'warned')
}

function onInputCapture(ev: Event): void {
  if (warnedKey === null) return
  const t = ev.target
  if (!(t instanceof HTMLInputElement) || !t.classList.contains('guess-input'))
    return
  if (guardKey(t.value) !== warnedKey) hideChip()
}

function onKeydownCapture(ev: KeyboardEvent): void {
  if (warnedKey === null || ev.key !== 'Escape') return
  const t = ev.target
  if (!(t instanceof HTMLInputElement) || !t.classList.contains('guess-input'))
    return
  ev.stopPropagation()
  hideChip()
}

function listen(): void {
  if (listening) return
  listening = true
  document.addEventListener('submit', onSubmitCapture, true)
  document.addEventListener('input', onInputCapture, true)
  document.addEventListener('keydown', onKeydownCapture, true)
}

// ------------------------------------------------------------------ hub panel

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to keep typo-guard stats across devices.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('typo-guard: showLoginPrompt failed', err)
  }
}

function statRow(label: string, t: TypoGuardTally): HTMLElement {
  return h(
    'div',
    {class: 'f-typo-guard-stat'},
    h('dt', {text: label}),
    h('dd', {text: tallyLine(t)}),
  )
}

function openPanel(ctx: FeatureCtx): void {
  const mine = local()
  const toggle = h('input', {
    class: 'f-typo-guard-toggle',
    attrs: {type: 'checkbox', id: 'f-typo-guard-enabled'},
  })
  toggle.checked = mine.enabled
  const live = h('p', {
    class: 'muted f-typo-guard-live',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  toggle.addEventListener('change', () => {
    saveLocal({enabled: toggle.checked})
    if (!toggle.checked) hideChip()
    live.textContent = toggle.checked
      ? 'Typo guard is on.'
      : 'Typo guard is off.'
  })

  const s = ctx.state()
  const x = serverExtras && extrasDay === (s?.day ?? null) ? serverExtras : null
  const stats = h(
    'dl',
    {class: 'f-typo-guard-stats'},
    statRow('This device', makeTally(mine.warned, mine.overridden)),
    x ? statRow('This game', x.game) : null,
    x ? statRow('All your games', x.total) : null,
  )
  const loggedOut = s?.username == null
  const body = h(
    'div',
    {class: 'stack f-typo-guard-panel'},
    h('p', {
      class: 'muted',
      text: 'Warns you before sending a guess that repeats one of your misses or is one typo away from it, so a slip doesn’t cost a strike.',
    }),
    h(
      'label',
      {class: 'f-typo-guard-switch', attrs: {for: 'f-typo-guard-enabled'}},
      toggle,
      h('span', {text: 'Warn me before repeating a miss'}),
    ),
    live,
    h('h3', {class: 'f-typo-guard-sub', text: 'Repeats caught'}),
    stats,
    loggedOut
      ? h('button', {
          class: 'btn btn-ghost',
          text: 'Log in to sync stats',
          attrs: {type: 'button'},
          on: {click: () => promptLogin(ctx)},
        })
      : null,
  )
  ctx.openModal('Typo guard', body)
}

registerHubItem({
  id: ID,
  category: 'settings',
  icon: '↺',
  label: 'Typo guard',
  description: 'Warns before you repeat a miss',
  open: ctx => openPanel(ctx),
})

// ------------------------------------------------------------------ feature

registerFeature({
  id: ID,
  mount(ctx) {
    fctx = ctx
    root = h('div', {class: 'f-typo-guard'})
    root.hidden = true
    ctx.slots.guessExtra.prepend(root)
    listen()
  },
  onState(state, ctx) {
    fctx = ctx
    const v = ctx.extras<unknown>(ID)
    serverExtras = isExtras(v) ? v : null
    extrasDay = serverExtras ? state.day : null
    bypassKey = null
    hideChip()
  },
  onGuess(_rsp, ctx) {
    fctx = ctx
    bypassKey = null
    hideChip()
  },
})

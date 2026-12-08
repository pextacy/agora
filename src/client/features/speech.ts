// Feature "speech": optional spoken announcements through window.speechSynthesis — hits (label,
// rank, share), misses, strikes left and the game result. Off by default; settings (on/off,
// detail, rate, pitch, volume, voice) live in localStorage and are edited in a hub panel.
// Logged-in players may opt in to keeping a copy on their account (api/f/speech/save) so a new
// device starts with the same settings. Every call is a no-op when the API is missing.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  DEFAULT_SPEECH_PREFS,
  guessPhrase,
  isSpeechSyncView,
  resultPhrase,
  SPEECH_PITCH_MAX,
  SPEECH_PITCH_MIN,
  SPEECH_RATE_MAX,
  SPEECH_RATE_MIN,
  type SpeechDetail,
  SpeechEndpoint,
  type SpeechPrefs,
  type SpeechResetRsp,
  type SpeechSaveRsp,
  type SpeechSyncView,
  sameSpeechPrefs,
  sanitizeSpeechPrefs,
} from '../../shared/features/speech.ts'
import {h} from '../dom.ts'
import {loadLocal, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'speech'
const PREFS_KEY = 'f:speech:prefs'
/** true when the player chose to keep a copy of the settings on their account. */
const SYNC_KEY = 'f:speech:sync'
/** Waits for slider drags to settle before saving to the account. */
const SYNC_DELAY_MS = 1200
/** Spoken by the Test button: a typical full-detail hit. */
const SAMPLE =
  'Hit! Olive oil, number 2, 18 percent. 3 of 8 found. 2 strikes left.'

let prefs: SpeechPrefs = sanitizeSpeechPrefs(
  loadLocal<unknown>(PREFS_KEY, null),
)
let hasLocal = loadLocal<unknown>(PREFS_KEY, null) !== null
let syncOn = loadLocal<boolean>(SYNC_KEY, false) === true
let syncTimer: ReturnType<typeof setTimeout> | undefined
/** Re-renders the open panel (voice list arrives late, sync status changes). */
let panelRefresh: (() => void) | null = null
let unlockArmed = false

// ------------------------------------------------------------------ engine

function synth(): SpeechSynthesis | null {
  try {
    if (
      typeof window === 'undefined' ||
      !('speechSynthesis' in window) ||
      typeof SpeechSynthesisUtterance !== 'function'
    ) {
      return null
    }
    return window.speechSynthesis ?? null
  } catch {
    return null
  }
}

export function speechSupported(): boolean {
  return synth() !== null
}

function voices(): SpeechSynthesisVoice[] {
  try {
    return synth()?.getVoices() ?? []
  } catch {
    return []
  }
}

function findVoice(uri: string): SpeechSynthesisVoice | null {
  if (!uri) return null
  return voices().find(v => v.voiceURI === uri) ?? null
}

/** Voices in the page/browser language first, then the rest, each group by name. */
function sortedVoices(): SpeechSynthesisVoice[] {
  const lang = (
    document.documentElement.lang ||
    (typeof navigator !== 'undefined' ? navigator.language : '') ||
    'en'
  )
    .slice(0, 2)
    .toLowerCase()
  const mine = (v: SpeechSynthesisVoice) =>
    v.lang.toLowerCase().startsWith(lang) ? 0 : 1
  return voices()
    .slice()
    .sort((a, b) => mine(a) - mine(b) || a.name.localeCompare(b.name))
}

type SpeakOpts = {
  /** Stop anything queued first (newest guess wins). */
  interrupt?: boolean
  /** Speak even when announcements are off (Test button). */
  force?: boolean
}

function speak(text: string, opts: SpeakOpts = {}): void {
  const s = synth()
  if (!s || !text) return
  const p = prefs
  if (!p.enabled && !opts.force) return
  if (!opts.force && typeof document !== 'undefined' && document.hidden) return
  try {
    if (opts.interrupt) s.cancel()
    const u = new SpeechSynthesisUtterance(text)
    u.rate = p.rate
    u.pitch = p.pitch
    u.volume = p.volume
    const v = findVoice(p.voice)
    if (v) {
      u.voice = v
      u.lang = v.lang
    } else {
      u.lang = document.documentElement.lang || navigator.language || 'en-US'
    }
    u.onerror = ev => {
      // 'interrupted'/'canceled' are expected when a newer guess cuts in.
      const code = (ev as SpeechSynthesisErrorEvent).error
      if (code !== 'interrupted' && code !== 'canceled') {
        console.warn('speech: utterance failed', code)
      }
    }
    // Chrome can get stuck paused after the tab was backgrounded.
    if (s.paused) s.resume()
    s.speak(u)
  } catch (err) {
    console.error('speech: speak failed', err)
  }
}

function silence(): void {
  try {
    synth()?.cancel()
  } catch {
    // ignore
  }
}

/**
 * iOS/Safari only lets speech start from a user gesture: the first tap after load speaks a
 * silent utterance so later (async, post-fetch) announcements are allowed.
 */
function armUnlock(): void {
  if (unlockArmed || !prefs.enabled || !speechSupported()) return
  unlockArmed = true
  const unlock = (): void => {
    document.removeEventListener('pointerdown', unlock, true)
    document.removeEventListener('keydown', unlock, true)
    const s = synth()
    if (!s || s.speaking || s.pending) return
    try {
      const u = new SpeechSynthesisUtterance(' ')
      u.volume = 0
      s.speak(u)
    } catch {
      // ignore
    }
  }
  document.addEventListener('pointerdown', unlock, true)
  document.addEventListener('keydown', unlock, true)
}

// ------------------------------------------------------------------ settings + sync

function loggedIn(ctx: FeatureCtx | null): boolean {
  const name = ctx?.state()?.username
  return typeof name === 'string' && name.length > 0
}

let syncStatus = ''
function setSyncStatus(text: string): void {
  syncStatus = text
  panelRefresh?.()
}

async function pushSync(ctx: FeatureCtx): Promise<void> {
  if (!syncOn || !loggedIn(ctx)) return
  const sent = {...prefs}
  const rsp = await ctx.post<SpeechSaveRsp>(SpeechEndpoint.Save, sent)
  if (!rsp.ok) {
    console.warn('speech: sync failed', rsp.error)
    setSyncStatus(
      rsp.error.code === 'rate_limited'
        ? 'Saved on this device. Account copy will update after a short pause.'
        : 'Saved on this device. Couldn’t update your account copy.',
    )
    if (rsp.error.code === 'rate_limited') scheduleSync(ctx, 60_000)
    return
  }
  setSyncStatus('Saved on this device and your account.')
}

function scheduleSync(ctx: FeatureCtx, delay = SYNC_DELAY_MS): void {
  if (!syncOn || !loggedIn(ctx)) return
  if (syncTimer !== undefined) clearTimeout(syncTimer)
  syncTimer = setTimeout(() => {
    syncTimer = undefined
    void pushSync(ctx)
  }, delay)
}

function update(patch: Partial<SpeechPrefs>, ctx: FeatureCtx | null): void {
  const next = sanitizeSpeechPrefs({...prefs, ...patch})
  const changed = !sameSpeechPrefs(next, prefs) || !hasLocal
  prefs = next
  hasLocal = true
  saveLocal(PREFS_KEY, prefs)
  if (!prefs.enabled) silence()
  else armUnlock()
  if (changed && ctx) scheduleSync(ctx)
}

/** Adopts the account copy on a device that has no local settings yet. */
function adopt(view: SpeechSyncView): void {
  if (hasLocal || !view.prefs) return
  prefs = sanitizeSpeechPrefs(view.prefs)
  hasLocal = true
  syncOn = true
  saveLocal(PREFS_KEY, prefs)
  saveLocal(SYNC_KEY, true)
  armUnlock()
}

async function setSync(ctx: FeatureCtx, on: boolean): Promise<void> {
  if (on && !loggedIn(ctx)) {
    ctx.toast('Log in to keep speech settings on your account.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('speech: showLoginPrompt failed', err)
    }
    panelRefresh?.()
    return
  }
  syncOn = on
  saveLocal(SYNC_KEY, on)
  if (syncTimer !== undefined) clearTimeout(syncTimer)
  syncTimer = undefined
  if (on) {
    setSyncStatus('Saving to your account…')
    await pushSync(ctx)
    return
  }
  setSyncStatus('Removing your account copy…')
  const rsp = await ctx.post<SpeechResetRsp>(SpeechEndpoint.Reset, {})
  if (!rsp.ok) {
    console.warn('speech: reset failed', rsp.error)
    setSyncStatus('Couldn’t remove your account copy. Try again later.')
    return
  }
  setSyncStatus('Settings now stay on this device only.')
}

// ------------------------------------------------------------------ panel

let uid = 0

function fmtRate(n: number): string {
  return `${n.toFixed(1)}×`
}
function fmtPct(n: number): string {
  return `${Math.round(n * 100)}%`
}

function slider(
  label: string,
  min: number,
  max: number,
  step: number,
  value: number,
  fmt: (n: number) => string,
  onInput: (n: number) => void,
): HTMLElement {
  const id = `f-speech-${++uid}`
  const out = h('output', {
    class: 'f-speech-value',
    text: fmt(value),
    attrs: {for: id, 'aria-hidden': 'true'},
  })
  const input = h('input', {
    class: 'f-speech-range',
    attrs: {
      id,
      type: 'range',
      min: String(min),
      max: String(max),
      step: String(step),
      value: String(value),
      'aria-valuetext': fmt(value),
    },
  })
  input.addEventListener('input', () => {
    const n = Number(input.value)
    if (!Number.isFinite(n)) return
    out.textContent = fmt(n)
    input.setAttribute('aria-valuetext', fmt(n))
    onInput(n)
  })
  return h(
    'div',
    {class: 'f-speech-field'},
    h(
      'div',
      {class: 'f-speech-field-head'},
      h('label', {class: 'f-speech-label', text: label, attrs: {for: id}}),
      out,
    ),
    input,
  )
}

function switchRow(
  label: string,
  hint: string,
  checked: boolean,
  disabled: boolean,
  onChange: (on: boolean) => void,
): HTMLElement {
  const id = `f-speech-sw-${++uid}`
  const input = h('input', {
    class: 'f-speech-switch-input',
    attrs: {
      type: 'checkbox',
      role: 'switch',
      id,
      'aria-describedby': `${id}-hint`,
      'aria-checked': String(checked),
    },
  })
  input.checked = checked
  input.disabled = disabled
  input.addEventListener('change', () => {
    input.setAttribute('aria-checked', String(input.checked))
    onChange(input.checked)
  })
  return h(
    'div',
    {class: 'f-speech-toggle'},
    h(
      'label',
      {class: 'f-speech-toggle-text', attrs: {for: id}},
      h('span', {class: 'f-speech-label', text: label}),
      h('span', {
        class: 'f-speech-hint',
        text: hint,
        attrs: {id: `${id}-hint`},
      }),
    ),
    h(
      'span',
      {class: 'f-speech-switch'},
      input,
      h('span', {class: 'f-speech-track', attrs: {'aria-hidden': 'true'}}),
    ),
  )
}

function detailGroup(disabled: boolean, ctx: FeatureCtx): HTMLElement {
  const name = `f-speech-detail-${++uid}`
  const opt = (value: SpeechDetail, label: string, hint: string) => {
    const input = h('input', {
      attrs: {type: 'radio', name, value},
    })
    input.checked = prefs.detail === value
    input.disabled = disabled
    input.addEventListener('change', () => {
      if (input.checked) update({detail: value}, ctx)
    })
    return h(
      'label',
      {class: 'f-speech-choice'},
      input,
      h(
        'span',
        {class: 'f-speech-choice-text'},
        h('span', {class: 'f-speech-label', text: label}),
        h('span', {class: 'f-speech-hint', text: hint}),
      ),
    )
  }
  return h(
    'fieldset',
    {class: 'f-speech-fieldset'},
    h('legend', {class: 'f-speech-label', text: 'Detail'}),
    opt('full', 'Full', 'Label, rank, share, progress and strikes left.'),
    opt('brief', 'Brief', 'Just the answer, “Miss” and the result.'),
  )
}

function voiceSelect(disabled: boolean, ctx: FeatureCtx): HTMLElement {
  const id = `f-speech-voice-${++uid}`
  const list = sortedVoices()
  const select = h(
    'select',
    {class: 'f-speech-select', attrs: {id}},
    h('option', {text: 'System default', attrs: {value: ''}}),
    ...list.map(v =>
      h('option', {
        text: `${v.name} (${v.lang})${v.localService ? '' : ' · online'}`,
        attrs: {value: v.voiceURI},
      }),
    ),
  )
  // A saved voice this device doesn't have: keep it selectable so it isn't silently dropped.
  if (prefs.voice && !list.some(v => v.voiceURI === prefs.voice)) {
    select.append(
      h('option', {
        text: 'Saved voice (not on this device)',
        attrs: {value: prefs.voice},
      }),
    )
  }
  select.value = prefs.voice
  select.disabled = disabled
  select.addEventListener('change', () => update({voice: select.value}, ctx))
  return h(
    'div',
    {class: 'f-speech-field'},
    h('label', {class: 'f-speech-label', text: 'Voice', attrs: {for: id}}),
    select,
    list.length === 0
      ? h('span', {
          class: 'f-speech-hint',
          text: 'Voices are still loading, or this device only has its default voice.',
        })
      : null,
  )
}

function buildPanel(ctx: FeatureCtx): HTMLElement {
  const supported = speechSupported()
  const off = !supported || !prefs.enabled
  const body = h('div', {class: 'f-speech stack'})
  if (!supported) {
    body.append(
      h('p', {
        class: 'f-speech-note f-speech-unsupported',
        text: 'Spoken announcements are not available in this browser or app. Your screen reader (if any) still announces every guess.',
        attrs: {role: 'note'},
      }),
    )
  }
  body.append(
    switchRow(
      'Speak announcements',
      'Reads hits, misses, strikes left and your result aloud.',
      prefs.enabled,
      !supported,
      on => {
        update({enabled: on}, ctx)
        // This change is a user gesture: confirming now also unlocks speech on iOS.
        if (on) speak('Spoken announcements on.', {interrupt: true})
        panelRefresh?.()
      },
    ),
    detailGroup(off, ctx),
    slider(
      'Speed',
      SPEECH_RATE_MIN,
      SPEECH_RATE_MAX,
      0.1,
      prefs.rate,
      fmtRate,
      n => update({rate: n}, ctx),
    ),
    slider(
      'Pitch',
      SPEECH_PITCH_MIN,
      SPEECH_PITCH_MAX,
      0.1,
      prefs.pitch,
      fmtRate,
      n => update({pitch: n}, ctx),
    ),
    slider('Volume', 0, 1, 0.05, prefs.volume, fmtPct, n =>
      update({volume: n}, ctx),
    ),
    voiceSelect(off, ctx),
  )
  for (const r of body.querySelectorAll<HTMLInputElement>('.f-speech-range')) {
    r.disabled = off
  }
  const test = h('button', {
    class: 'btn btn-primary f-speech-test',
    text: 'Test voice',
    attrs: {type: 'button'},
    on: {click: () => speak(SAMPLE, {interrupt: true, force: true})},
  })
  test.disabled = !supported
  const reset = h('button', {
    class: 'btn btn-ghost',
    text: 'Reset voice settings',
    attrs: {type: 'button'},
    on: {
      click: () => {
        const {enabled} = prefs
        update({...DEFAULT_SPEECH_PREFS, enabled}, ctx)
        setSyncStatus('Voice settings reset.')
      },
    },
  })
  reset.disabled = !supported
  body.append(h('div', {class: 'row f-speech-actions'}, test, reset))

  const logged = loggedIn(ctx)
  body.append(
    switchRow(
      'Keep on my account',
      logged
        ? 'Saves a copy so your other devices start with these settings.'
        : 'Log in to keep a copy on your account.',
      syncOn && logged,
      !supported,
      on => void setSync(ctx, on),
    ),
    h('p', {
      class: 'f-speech-note muted',
      text: 'Using a screen reader? It already announces every guess, so this may double up.',
    }),
    h('p', {
      class: 'f-speech-status muted',
      text: syncStatus,
      attrs: {role: 'status', 'aria-live': 'polite'},
    }),
  )
  return body
}

function openPanel(ctx: FeatureCtx): void {
  const holder = h('div', {class: 'f-speech-holder'})
  syncStatus = ''
  const render = (): void => {
    // Keep focus on the control the player was using (matched by its position).
    const active = document.activeElement
    const all = Array.from(
      holder.querySelectorAll<HTMLElement>('input, select, button'),
    )
    const idx = active instanceof HTMLElement ? all.indexOf(active) : -1
    holder.replaceChildren(buildPanel(ctx))
    if (idx >= 0) {
      holder
        .querySelectorAll<HTMLElement>('input, select, button')
        [idx]?.focus()
    }
  }
  render()
  const onVoices = (): void => {
    // Only rebuild when no slider is mid-drag (rebuilding would drop the pointer capture).
    if (!(document.activeElement instanceof HTMLInputElement)) render()
  }
  const s = synth()
  s?.addEventListener?.('voiceschanged', onVoices)
  panelRefresh = render
  ctx.openModal('Spoken announcements', holder, {
    onClose: () => {
      s?.removeEventListener?.('voiceschanged', onVoices)
      panelRefresh = null
    },
  })
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'settings',
  icon: '🗣️',
  label: 'Speak aloud',
  description: 'Spoken hits, misses and results',
  badge: () => (prefs.enabled && speechSupported() ? 'On' : null),
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  mount() {
    // Some browsers load voices lazily; asking once starts the load.
    voices()
    armUnlock()
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) silence()
    })
    window.addEventListener('pagehide', silence)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isSpeechSyncView(v)) adopt(v)
  },
  onGuess(rsp: GuessRsp) {
    if (!prefs.enabled) return
    const misses = rsp.state.misses
    const raw = rsp.result === 'miss' ? misses[misses.length - 1] : undefined
    const text = guessPhrase(
      rsp.result,
      rsp.tileIndex,
      rsp.state,
      prefs.detail,
      raw,
    )
    speak(text, {interrupt: true})
  },
  onFinish(rsp: GuessRsp) {
    if (!prefs.enabled) return
    // Queued after the last hit/miss line (no interrupt).
    speak(resultPhrase(rsp.state, rsp.finalScore, prefs.detail))
  },
})

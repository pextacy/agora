// Feature "sound": synthesised WebAudio effects (hit chime, miss thud, win fanfare, loss motif,
// answer click) plus a toolbar mute/unmute toggle kept in sync with prefs.sound (default off).
// Client-only: no server routes, no stored data beyond the local prefs + a one-time hint flag.
import type {GuessRsp, GuessView} from '../../shared/api.ts'
import {
  getPrefs,
  loadLocal,
  onPrefsChange,
  saveLocal,
  setPrefs,
} from '../prefs.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'
import {
  audioStarted,
  audioSupported,
  ensureAudio,
  play,
  silence,
} from './sound-synth.ts'

const HINT_KEY = 'f:sound:hinted'
/** Lets the hit/miss cue ring before the end-of-game cue starts. */
const FINISH_DELAY_MS = 420
/** Waits for core/other-feature toasts to clear before showing the one-time hint. */
const HINT_DELAY_MS = 2800

let button: HTMLButtonElement | null = null
let hintTimer: ReturnType<typeof setTimeout> | undefined
let finishTimer: ReturnType<typeof setTimeout> | undefined

function enabled(): boolean {
  return getPrefs().sound === true && audioSupported()
}

/** Plays only when the tab is visible and sound is on. */
function cue(c: Parameters<typeof play>[0]): void {
  if (!enabled()) return
  if (typeof document !== 'undefined' && document.hidden) return
  play(c)
}

function hinted(): boolean {
  return loadLocal<boolean>(HINT_KEY, false)
}

function markHinted(): void {
  if (hintTimer !== undefined) clearTimeout(hintTimer)
  hintTimer = undefined
  saveLocal(HINT_KEY, true)
}

function syncButton(): void {
  if (!button) return
  const on = getPrefs().sound === true
  const supported = audioSupported()
  button.textContent = on && supported ? 'Sound on' : 'Sound off'
  // Stable accessible name + aria-pressed (pressed = sound on); the tooltip names the action.
  button.title = !supported
    ? 'Sound is not supported on this device'
    : on
      ? 'Mute sound effects'
      : 'Turn on sound effects'
  button.setAttribute('aria-label', 'Sound effects')
  button.setAttribute('aria-pressed', String(on && supported))
  button.classList.toggle('f-sound-on', on && supported)
  button.disabled = !supported
}

function toggle(ctx: FeatureCtx): void {
  markHinted()
  if (!audioSupported()) {
    ctx.toast('Sound isn’t supported on this device.')
    return
  }
  const next = !(getPrefs().sound === true)
  // setPrefs notifies onPrefsChange, which syncs the button and silences on mute.
  setPrefs({sound: next})
  if (next) {
    // This click is a user gesture: create/resume the context now and confirm audibly.
    ensureAudio()
    play({kind: 'toggle'})
    ctx.toast('Sound on')
  } else {
    ctx.toast('Sound off')
  }
}

/** Unlocks audio on the first user gesture after sound is enabled (browser autoplay rules). */
function onGesture(): void {
  if (getPrefs().sound !== true || !audioSupported()) return
  ensureAudio()
  if (audioStarted()) {
    document.removeEventListener('pointerdown', onGesture, true)
    document.removeEventListener('keydown', onGesture, true)
  }
}

function maybeHint(ctx: FeatureCtx): void {
  if (hinted() || getPrefs().sound === true || !audioSupported()) return
  if (hintTimer !== undefined) return
  hintTimer = setTimeout(() => {
    hintTimer = undefined
    if (hinted() || getPrefs().sound === true) return
    saveLocal(HINT_KEY, true)
    ctx.toast('Sound is off. Turn it on in Settings.')
  }, HINT_DELAY_MS)
}

function hitRank(rsp: GuessRsp): {rank: number; size: number} | null {
  if (rsp.tileIndex === null) return null
  const tile = rsp.state.tiles[rsp.tileIndex]
  if (!tile) return null
  return {rank: tile.rank, size: rsp.state.tiles.length}
}

function finishCue(view: GuessView): void {
  if (view.status === 'won') cue({kind: 'win', perfect: view.strikes === 0})
  else if (view.status === 'lost') cue({kind: 'loss'})
}

registerFeature({
  id: 'sound',

  mount(ctx) {
    button = toolbarButton('Sound off', 'Sound effects', () => toggle(ctx))
    button.classList.add('f-sound-btn')
    ctx.slots.toolbar.append(button)
    syncButton()

    onPrefsChange(p => {
      syncButton()
      if (p.sound === true) {
        markHinted()
      } else {
        if (finishTimer !== undefined) clearTimeout(finishTimer)
        finishTimer = undefined
        silence()
      }
    })

    document.addEventListener('pointerdown', onGesture, true)
    document.addEventListener('keydown', onGesture, true)
    // Another tab may change prefs (localStorage); reflect it on focus.
    window.addEventListener('focus', syncButton)
  },

  onGuess(rsp, ctx) {
    if (rsp.result === 'hit') {
      const r = hitRank(rsp)
      if (r) cue({kind: 'hit', rank: r.rank, boardSize: r.size})
    } else if (rsp.result === 'miss') {
      cue({kind: 'miss'})
    }
    if (rsp.result === 'hit' || rsp.result === 'miss') maybeHint(ctx)
  },

  onFinish(rsp) {
    if (finishTimer !== undefined) clearTimeout(finishTimer)
    const view = rsp.state
    finishTimer = setTimeout(() => {
      finishTimer = undefined
      finishCue(view)
    }, FINISH_DELAY_MS)
  },

  onAnswer() {
    cue({kind: 'answer'})
  },
})

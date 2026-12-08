// Entry point for the inline post preview (bundled to public/splash.js).
// Shows this player's mini-board (found / hidden / missed pips), a countdown to the next board,
// a state-specific call to action, and a quick-answer form so players can answer from the feed.
// Inline rules: taps/clicks only, no scroll capture, everything fits the post height.

import {
  navigateTo,
  requestExpandedMode,
  showLoginPrompt,
} from '@devvit/web/client'
import type {StateRsp} from '../shared/api.ts'
import {getState, postAnswer} from './api.ts'
import {vibrate} from './dom.ts'
import {
  answerErrorText,
  answeredText,
  boardNote,
  boardNoteLabel,
  canQuickAnswer,
  checkAnswer,
  countdownText,
  ctaFor,
  type PipState,
  pipStates,
  pipsLabel,
  SPLASH_ANSWER_MAX,
  statusLine,
  teaser,
} from './features/splash-view.ts'
import {applyPrefsToDocument, getPrefs, type Prefs} from './prefs.ts'

const COUNTDOWN_TICK_MS = 30_000
/** Ignore refresh triggers (focus, visibility) that come closer together than this. */
const MIN_RELOAD_GAP_MS = 4_000
const PREFS_KEY = 'agora:prefs:v1'

function byId<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null
}

function setText(id: string, text: string): void {
  const el = byId(id)
  if (el && el.textContent !== text) el.textContent = text
}

function show(el: HTMLElement | null, visible: boolean): void {
  if (el) el.hidden = !visible
}

// ------------------------------------------------------------------ prefs

/** Reads prefs straight from storage: the expanded game may have changed them meanwhile. */
function freshPrefs(): Prefs {
  const base = getPrefs()
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    return raw ? {...base, ...(JSON.parse(raw) as Partial<Prefs>)} : base
  } catch {
    return base
  }
}

function syncPrefs(): void {
  try {
    applyPrefsToDocument(freshPrefs())
  } catch (err) {
    console.error('splash prefs failed:', err)
  }
}

// ------------------------------------------------------------------ state

let state: StateRsp | null = null
let hasData = false
let loading = false
let lastLoadAt = 0
let pipsAnimated = false

// ------------------------------------------------------------------ pips

const pipGlyph: Record<PipState, string> = {
  found: '✓',
  hidden: '',
  missed: '✕',
}

function renderPips(s: StateRsp): void {
  const list = byId('f-splash-pips')
  if (!list) return
  list.classList.remove('is-loading')
  const g = s.guess
  if (!g || g.tiles.length === 0) {
    list.replaceChildren()
    list.hidden = true
    list.removeAttribute('role')
    list.removeAttribute('aria-label')
    list.setAttribute('aria-hidden', 'true')
    return
  }
  list.hidden = false
  const states = pipStates(g)
  const n = states.length
  list.style.setProperty('--f-splash-n', String(n))
  // Narrow posts wrap into two even rows (8 tiles -> 4 + 4).
  list.style.setProperty(
    '--f-splash-cols',
    String(n <= 5 ? n : Math.min(5, Math.ceil(n / 2))),
  )
  list.setAttribute('role', 'img')
  list.setAttribute('aria-label', pipsLabel(g))
  list.removeAttribute('aria-hidden')
  list.classList.toggle('is-seeded', g.seeded)

  const items = states.map((st, i) => {
    const li = document.createElement('li')
    li.className = `f-splash-pip is-${st}`
    if (!pipsAnimated) {
      li.classList.add('is-entering')
      li.style.setProperty('--f-splash-i', String(i))
    }
    const rank = document.createElement('span')
    rank.className = 'f-splash-pip-rank'
    rank.textContent = String(i + 1)
    const mark = document.createElement('span')
    mark.className = 'f-splash-pip-mark'
    mark.textContent = pipGlyph[st]
    li.append(rank, mark)
    return li
  })
  list.replaceChildren(...items)
  pipsAnimated = true
}

// ------------------------------------------------------------------ countdown

let countdownTimer: ReturnType<typeof setInterval> | undefined
let expiryReloadDone = false

function stopCountdown(): void {
  if (countdownTimer !== undefined) clearInterval(countdownTimer)
  countdownTimer = undefined
}

function tickCountdown(): void {
  const el = byId('f-splash-countdown')
  if (!el || !state) return
  const text = countdownText(state, Date.now())
  show(el, text !== null)
  if (text === null) {
    stopCountdown()
    return
  }
  if (el.textContent !== text) el.textContent = text
  // Once the day closes, fetch state once more a little later so the card reflects the rollover.
  if (state.ask.closesAt <= Date.now() && !expiryReloadDone) {
    expiryReloadDone = true
    setTimeout(() => void load(true), 45_000)
  }
}

function startCountdown(): void {
  stopCountdown()
  tickCountdown()
  if (byId('f-splash-countdown')?.hidden) return
  if (document.visibilityState === 'hidden') return
  countdownTimer = setInterval(tickCountdown, COUNTDOWN_TICK_MS)
}

// ------------------------------------------------------------------ quick answer

const form = byId<HTMLFormElement>('f-splash-answer')
const input = byId<HTMLInputElement>('f-splash-input')
const submit = byId<HTMLButtonElement>('f-splash-submit')
let submitting = false

function setAnswerMsg(text: string, isError = false): void {
  const el = byId('f-splash-answer-msg')
  if (!el) return
  el.textContent = text
  el.classList.toggle('is-error', isError)
}

function loggedIn(): boolean {
  return state?.username != null
}

function updateSubmit(): void {
  if (!submit || !input) return
  if (!loggedIn()) {
    submit.textContent = 'Log in'
    submit.disabled = submitting
    return
  }
  submit.textContent = submitting ? 'Sending…' : 'Answer'
  // Count characters (code points) like the server's filterAnswer: an emoji is one.
  const len = [...input.value.trim()].length
  submit.disabled = submitting || len === 0 || len > SPLASH_ANSWER_MAX
}

function renderAnswer(s: StateRsp): void {
  const answered = byId('f-splash-answered')
  const offer = canQuickAnswer(s)
  show(form, offer)
  if (offer && input) {
    input.placeholder = s.username ? 'Quick answer…' : 'Log in to answer'
    input.disabled = submitting
    updateSubmit()
  }
  if (s.ask.myAnswer !== null && s.isCurrentDay) {
    setText(
      'f-splash-answered',
      answeredText(s.ask.myAnswer, s.ask.answerCount),
    )
    show(answered, true)
  } else {
    show(answered, false)
  }
}

async function onSubmit(ev: SubmitEvent): Promise<void> {
  ev.preventDefault()
  if (submitting || !input || !state) return
  if (!loggedIn()) {
    setAnswerMsg('Log in to answer. Your text stays here.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('showLoginPrompt failed', err)
    }
    return
  }
  const check = checkAnswer(input.value)
  if (!check.ok) {
    setAnswerMsg(check.message, true)
    input.focus()
    return
  }
  submitting = true
  input.disabled = true
  setAnswerMsg('')
  updateSubmit()
  const rsp = await postAnswer(check.text)
  submitting = false
  input.disabled = false
  if (!rsp.ok) {
    const code = rsp.error.code
    if (code === 'login_required') {
      try {
        showLoginPrompt()
      } catch (err) {
        console.error('showLoginPrompt failed', err)
      }
    }
    setAnswerMsg(answerErrorText(code, rsp.error.error), true)
    updateSubmit()
    if (code === 'already_answered' || code === 'closed') void load(true)
    else input.focus()
    return
  }
  if (getPrefs().haptics) vibrate(15)
  input.value = ''
  setAnswerMsg('')
  state = {
    ...state,
    ask: {
      ...state.ask,
      myAnswer: rsp.data.answer,
      answerCount: rsp.data.answerCount,
    },
  }
  render(state)
  byId('f-splash-answered')?.focus()
}

form?.addEventListener('submit', ev => void onSubmit(ev))
input?.addEventListener('input', () => {
  if (byId('f-splash-answer-msg')?.classList.contains('is-error')) {
    setAnswerMsg('')
  }
  updateSubmit()
})

// ------------------------------------------------------------------ render

function render(s: StateRsp): void {
  const main = byId('splash')
  main?.setAttribute('aria-busy', 'false')
  main?.classList.toggle('f-splash-has-form', canQuickAnswer(s))

  setText('splash-day', `r/${s.subreddit} · Day ${s.day}`)
  setText('splash-prompt', teaser(s))
  show(byId('f-splash-seeded'), s.guess?.seeded === true)
  setText(
    'splash-streak',
    s.streak.current > 0 ? `${s.streak.current}-day streak` : '',
  )
  setText('splash-status', statusLine(s))

  renderPips(s)
  const note = byId('f-splash-board-note')
  if (note) {
    note.textContent = boardNote(s)
    note.setAttribute('aria-label', boardNoteLabel(s))
  }

  const cta = ctaFor(s)
  const play = byId('play-btn')
  if (play) {
    play.textContent = cta.label
    play.setAttribute('aria-label', cta.aria)
  }

  const today = byId('f-splash-today')
  show(today, !s.isCurrentDay && !!s.currentPostUrl)

  renderAnswer(s)
  startCountdown()
}

function renderFallback(): void {
  byId('splash')?.setAttribute('aria-busy', 'false')
  setText('splash-day', '')
  setText(
    'splash-prompt',
    'Guess what the square answered yesterday. Can you find the top answers?',
  )
  const list = byId('f-splash-pips')
  if (list) {
    list.classList.remove('is-loading')
    list.setAttribute('aria-hidden', 'true')
    const pips = Array.from({length: 8}, () => {
      const li = document.createElement('li')
      li.className = 'f-splash-pip is-hidden'
      return li
    })
    list.replaceChildren(...pips)
  }
  setText('f-splash-board-note', 'Couldn’t load your board. Tap Play to open.')
  setText('splash-status', 'Open the board to play.')
  setText('play-btn', 'Play')
  show(form, false)
}

// ------------------------------------------------------------------ loading

async function load(force = false): Promise<void> {
  if (loading) return
  if (!force && Date.now() - lastLoadAt < MIN_RELOAD_GAP_MS) return
  loading = true
  lastLoadAt = Date.now()
  const rsp = await getState('splash')
  loading = false
  if (rsp.ok) {
    hasData = true
    state = rsp.data
    render(rsp.data)
  } else {
    console.error('splash state failed:', rsp.error)
    // Keep the last good render; only fall back when we never had data.
    if (!hasData) renderFallback()
  }
}

byId('play-btn')?.addEventListener('click', ev =>
  requestExpandedMode(ev, 'game'),
)
byId('f-splash-today')?.addEventListener('click', () => {
  const url = state?.currentPostUrl
  if (url) navigateTo(url)
})

syncPrefs()
void load(true)

// The web view regains focus when the expanded game closes: refresh pips, status and the button.
window.addEventListener('focus', () => {
  syncPrefs()
  // Focusing the quick-answer input also focuses the window; don't re-render under the typist.
  if (document.activeElement === input) return
  void load()
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    syncPrefs()
    void load()
    if (state) startCountdown()
  } else {
    stopCountdown()
  }
})
window.addEventListener('storage', ev => {
  if (ev.key === PREFS_KEY) syncPrefs()
})

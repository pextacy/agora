// Entry point for the expanded game view (bundled to public/game.js).

import {navigateTo, showLoginPrompt} from '@devvit/web/client'
import type {
  ErrorCode,
  ErrorRsp,
  GuessView,
  LeaderboardRsp,
  StateRsp,
} from '../shared/api.ts'
import {
  getLeaderboard,
  getState,
  postAnswer,
  postGuess,
  withdrawAnswer,
} from './api.ts'
import {renderAsk} from './ask.ts'
import {animateHit, animateMiss, animateReveal, renderGuess} from './board.ts'
import {$, announce, clear, h, prefersReducedMotion, toast} from './dom.ts'
import {renderLeaderboard} from './leaderboard.ts'
import './features/index.ts'
import {featureRetired} from './features/hub.ts'
import {
  emit,
  type FeatureCtx,
  featureApi,
  setFeatureCtxResolver,
} from './features/registry.ts'
import {openModal} from './modal.ts'
import {contextFor, registerParkedMenuItems} from './panels.ts'
import {applyPrefsToDocument} from './prefs.ts'
import {displayScore, renderResults} from './results.ts'

let state: StateRsp | null = null
let leaderboard: LeaderboardRsp | null = null
let leaderboardLoading = false

const errorMessages: Partial<Record<ErrorCode, string>> = {
  login_required: 'Log in to play.',
  rate_limited: 'Slow down a little.',
  empty: 'Type an answer first.',
  too_long: 'That answer is too long.',
  blocked: 'That answer is blocked.',
  closed: 'Answers for this day are closed.',
  already_answered: 'You’ve already answered today.',
  game_over: 'This game is already over.',
  no_board: 'There is no board for this post yet.',
}

function errorText(err: ErrorRsp): string {
  return (err.code && errorMessages[err.code]) || err.error
}

function showError(err: ErrorRsp, retry: () => void): void {
  const box = $('error')
  clear(box)
  $('day-label').textContent = ''
  let action: HTMLElement | null = null
  if (err.code === 'login_required') {
    action = loginButton()
  } else if (err.code !== 'not_found') {
    action = h('button', {
      class: 'btn btn-primary',
      text: 'Try again',
      attrs: {type: 'button'},
      on: {click: retry},
    })
  }
  box.append(h('p', {text: errorText(err)}), action ?? '')
  box.classList.remove('hidden')
}

function loginButton(): HTMLElement {
  return h('button', {
    class: 'btn btn-primary',
    text: 'Log in to play',
    attrs: {type: 'button'},
    on: {click: () => showLoginPrompt()},
  })
}

/** Logged-out players see a login button in place of an input form. */
function gateForm(root: HTMLElement, selector: string): void {
  if (state?.username !== null) return
  const form = root.querySelector(selector)
  if (form) form.replaceWith(loginButton())
}

function renderHeader(s: StateRsp): void {
  $('day-label').textContent = `r/${s.subreddit} · Day ${s.day}`

  const top = $('top')
  top.querySelector('.day-banner')?.remove()
  if (!s.isCurrentDay) {
    const url = state?.currentPostUrl
    top.append(
      h(
        'div',
        {class: 'day-banner muted stack'},
        h('span', {
          text: `This is Day ${s.day}’s post. Today’s game is Day ${s.currentDay}.`,
        }),
        url
          ? h('button', {
              class: 'btn btn-ghost',
              text: 'Go to today’s game',
              attrs: {type: 'button'},
              on: {click: () => navigateTo(url)},
            })
          : null,
      ),
    )
  }
}

function renderGuessSection(): void {
  if (!state) return
  const root = $('guess')
  if (!state.guess) {
    const live = state.isCurrentDay && state.ask.open
    clear(root)
    root.append(
      h(
        'div',
        {class: 'card stack'},
        h('h2', {class: 'card-title', text: 'No board yet'}),
        h('p', {
          class: 'muted',
          text: live
            ? 'The square is still gathering answers. Answer today’s question below and come back tomorrow to guess the top answers.'
            : `This post has no board, and its answers are closed. Today’s game is Day ${state.currentDay}. Find its post in the subreddit.`,
        }),
      ),
    )
    return
  }
  renderGuess(root, state.guess, {onGuess})
  gateForm(root, '.guess-form')
}

function renderResultsSection(justFinished: boolean): void {
  if (!state) return
  const root = $('results')
  const view = state.guess
  if (!view || view.status === 'playing') {
    clear(root)
    root.classList.add('hidden')
    return
  }
  renderResults(root, {
    subreddit: state.subreddit,
    view,
    streak: state.streak,
    postDay: state.day,
    yourAnswer: state.yourAnswer,
    justFinished,
  })
  root.classList.remove('hidden')
}

function renderAskSection(): void {
  if (!state) return
  const root = $('ask')
  renderAsk(root, state.ask, {onAnswer, onWithdraw})
  gateForm(root, '.ask-form')
}

function renderLeaderboardSection(loading: boolean): void {
  renderLeaderboard($('leaderboard'), leaderboard, loading, () => {
    void refreshLeaderboard()
  })
}

async function refreshLeaderboard(): Promise<void> {
  if (leaderboardLoading) return
  leaderboardLoading = true
  renderLeaderboardSection(true)
  const rsp = await getLeaderboard()
  if (rsp.ok) {
    leaderboard = rsp.data
    emit('onLeaderboard', rsp.data, ctx())
  } else console.error('leaderboard failed:', rsp.error)
  leaderboardLoading = false
  renderLeaderboardSection(false)
}

function sameView(a: GuessView | null, b: GuessView | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Indexes of tiles hidden in `before` and revealed in `after`, except `skip`. */
function newlyRevealed(
  before: GuessView | null,
  after: GuessView,
  skip: number | null,
): number[] {
  const out: number[] = []
  after.tiles.forEach((tile, i) => {
    if (i === skip || tile.label === null) return
    if (before?.tiles[i]?.label == null) out.push(i)
  })
  return out
}

function guessAnnouncement(
  result: 'hit' | 'miss',
  view: GuessView,
  tileIndex: number | null,
  score: number,
): string {
  const pts = `${score} pts.`
  if (result === 'hit') {
    const tile = tileIndex === null ? undefined : view.tiles[tileIndex]
    if (!tile?.label) return `Hit. ${pts}`
    return `Hit: ${tile.label}, ${tile.share ?? 0}%, rank ${tile.rank}. ${pts}`
  }
  const left = Math.max(0, view.strikesMax - view.strikes)
  return `Miss. ${left} ${left === 1 ? 'strike' : 'strikes'} left. ${pts}`
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Folds guess-time feature extras into the state extras, but only where the guess payload has
 * the same shape as the state payload (every state key present). Features whose guess/finish
 * payload differs (e.g. {view, reachedNow}) read it from the onGuess/onFinish response instead,
 * so a later local onState never sees a payload its type guard rejects.
 */
function mergeExtras(
  base: StateRsp['extras'],
  fromGuess: StateRsp['extras'],
): StateRsp['extras'] {
  if (!fromGuess) return base
  const out = {...(base ?? {})}
  for (const [id, next] of Object.entries(fromGuess)) {
    const prev = out[id]
    if (
      isPlainObject(prev) &&
      isPlainObject(next) &&
      Object.keys(prev).every(k => k in next)
    ) {
      out[id] = next
    }
  }
  return out
}

async function onGuess(guess: string): Promise<boolean> {
  if (!state) return false
  const rsp = await postGuess(guess)
  if (!rsp.ok) {
    const code = rsp.error.code
    if (code === 'login_required') showLoginPrompt()
    toast(errorText(rsp.error))
    // The board changed elsewhere (finished on another device / no board): resync.
    if (code === 'game_over' || code === 'no_board') void reloadState()
    return false
  }
  const {result, tileIndex, state: view, streak} = rsp.data
  const before: GuessView | null = state.guess
  const wasPlaying = before?.status === 'playing'
  const changed = !sameView(before, view)
  stateEpoch++
  state = {
    ...state,
    guess: view,
    streak,
    extras: mergeExtras(state.extras, rsp.data.extras),
  }
  renderHeader(state)

  const root = $('guess')
  if (result === 'hit' || result === 'miss' || changed) renderGuessSection()
  if (result === 'hit' && tileIndex !== null) animateHit(root, tileIndex)
  else if (result === 'miss') animateMiss(root)
  // After the redraw, so features can decorate the new board (chips, tappable tiles...).
  emit('onGuess', rsp.data, ctx())

  // Once the game is over, announce the adjusted score (hints, hard mode) the results show.
  const score =
    view.status === 'playing'
      ? view.score
      : (rsp.data.finalScore ?? displayScore(view, state.day))
  let message = ''
  if (result === 'hit' || result === 'miss') {
    message = guessAnnouncement(result, view, tileIndex, score)
  } else if (result === 'repeat') {
    // The toast (#toast is a live region) announces these.
    toast('Already tried that')
  } else {
    toast('That guess doesn’t count. Try a word or two.')
  }

  if (wasPlaying && view.status !== 'playing') {
    const found = view.tiles.filter(t => t.found).length
    message += ` Game over: you found ${found} of ${view.tiles.length}, ${score} pts.`
    // Flip the answers the player missed, one after another, then show results.
    const revealMs = animateReveal(
      root,
      newlyRevealed(before, view, result === 'hit' ? tileIndex : null),
    )
    renderResultsSection(true)
    const reduce = prefersReducedMotion()
    setTimeout(
      () => {
        $('results').scrollIntoView({
          behavior: reduce ? 'auto' : 'smooth',
          block: 'start',
        })
      },
      reduce ? 0 : revealMs + 300,
    )
    void refreshLeaderboard()
    emit('onFinish', rsp.data, ctx())
  }
  if (message) announce(message.trim())
  return result !== 'invalid'
}

async function onAnswer(answer: string): Promise<boolean> {
  if (!state) return false
  const rsp = await postAnswer(answer)
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') showLoginPrompt()
    toast(errorText(rsp.error))
    if (rsp.error.code === 'already_answered' || rsp.error.code === 'closed') {
      void reloadState()
    }
    return false
  }
  stateEpoch++
  state = {
    ...state,
    ask: {
      ...state.ask,
      myAnswer: rsp.data.answer,
      answerCount: rsp.data.answerCount,
    },
  }
  renderAskSection()
  emit('onAnswer', rsp.data, ctx())
  toast('Answer recorded. See you tomorrow.')
  return true
}

async function onWithdraw(): Promise<boolean> {
  if (!state) return false
  const rsp = await withdrawAnswer()
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') showLoginPrompt()
    toast(
      rsp.error.code === 'not_found'
        ? 'You have no answer to remove.'
        : errorText(rsp.error),
    )
    if (rsp.error.code === 'closed' || rsp.error.code === 'not_found') {
      void reloadState()
    }
    return false
  }
  stateEpoch++
  state = {
    ...state,
    ask: {...state.ask, myAnswer: null, answerCount: rsp.data.answerCount},
  }
  renderAskSection()
  // No dedicated hook: features that depend on ask.myAnswer (predict...) re-render from onState.
  emit('onState', state, ctx())
  toast('Answer removed.')
  $('ask').querySelector<HTMLInputElement>('.ask-input')?.focus()
  return true
}

function renderAll(): void {
  if (!state) return
  renderHeader(state)
  renderGuessSection()
  renderResultsSection(false)
  renderAskSection()
  emit('onState', state, ctx())
}

let featureCtx: FeatureCtx | null = null
let mounted = false

/** Context handed to feature modules (src/client/features/registry.ts). */
function ctx(): FeatureCtx {
  if (featureCtx) return featureCtx
  const api = featureApi()
  featureCtx = {
    state: () => state,
    extras: <T>(id: string) => state?.extras?.[id] as T | undefined,
    get: api.get,
    post: api.post,
    slots: {
      toolbar: $('slot-toolbar'),
      header: $('slot-header'),
      guessExtra: $('slot-guess-extra'),
      resultsExtra: $('slot-results-extra'),
      askExtra: $('slot-ask-extra'),
      footer: $('slot-footer'),
    },
    openModal,
    toast,
    refresh: () => reloadState(),
    guess: onGuess,
  }
  return featureCtx
}

function mountFeatures(): void {
  if (mounted) return
  mounted = true
  setFeatureCtxResolver(contextFor, featureRetired)
  emit('mount', ctx())
  registerParkedMenuItems()
}

/** Bumped whenever a guess/answer/withdraw response is applied locally. */
let stateEpoch = 0
/** Id of the newest reloadState request; older responses are ignored. */
let reloadSeq = 0

/**
 * Refetches the whole state. A response is dropped when a newer reload was started, and is
 * re-requested (once) when a guess/answer result was applied while it was in flight, so a
 * slow refresh never overwrites a newer board with a stale one.
 */
async function reloadState(retry = true): Promise<void> {
  const id = ++reloadSeq
  const epoch = stateEpoch
  const rsp = await getState()
  if (id !== reloadSeq || !rsp.ok) return
  if (epoch !== stateEpoch) {
    if (retry) await reloadState(false)
    return
  }
  state = rsp.data
  renderAll()
}

// Refetch a failed leaderboard when the player comes back to the view.
window.addEventListener('focus', () => {
  if (state && !leaderboard) void refreshLeaderboard()
})

async function boot(): Promise<void> {
  const loading = $('loading')
  const error = $('error')
  loading.classList.remove('hidden')
  error.classList.add('hidden')

  const rsp = await getState()
  loading.classList.add('hidden')
  if (!rsp.ok) {
    showError(rsp.error, () => void boot())
    return
  }
  state = rsp.data
  mountFeatures()
  renderAll()
  await refreshLeaderboard()
}

applyPrefsToDocument()
void boot()

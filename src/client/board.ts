// Guess board renderer: prompt card, tiles, strikes, score, misses and the guess form.

import type {GuessView, TileView} from '../shared/api.ts'
import {clear, h, prefersReducedMotion, vibrate} from './dom.ts'

/**
 * True when animations should be skipped: the player's Motion setting (data-motion on <html>)
 * wins; 'system' (or unset) follows the OS prefers-reduced-motion query.
 */
export function motionReduced(): boolean {
  const pref =
    typeof document === 'undefined'
      ? undefined
      : document.documentElement.dataset.motion
  if (pref === 'reduced') return true
  if (pref === 'full') return false
  return prefersReducedMotion()
}

/** onGuess resolves true when the guess was accepted (input may be cleared), false to keep the typed text. */
export type BoardHandlers = {onGuess: (guess: string) => Promise<boolean>}

const guessMaxLength = 40

/** Set when the input had focus (or a desktop pointer submitted); the next render restores input focus. */
let refocusInput = false

function isDesktopPointer(): boolean {
  return (
    typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches
  )
}

function tileAriaLabel(tile: TileView): string {
  if (tile.label === null) return `Rank ${tile.rank}: hidden`
  const share = tile.share === null ? '' : `, ${tile.share}%`
  const how = tile.found ? 'found' : 'not found'
  return `Rank ${tile.rank}: ${tile.label}${share} (${how})`
}

function renderTile(tile: TileView, index: number): HTMLElement {
  const revealed = tile.label !== null
  let cls = 'tile'
  if (revealed) cls += ' is-revealed'
  if (tile.found) cls += ' is-found'
  else if (revealed) cls += ' is-missed'
  const rank = String(tile.rank)
  return h(
    'li',
    {
      class: cls,
      attrs: {
        'data-index': String(index),
        'aria-label': tileAriaLabel(tile),
        // The tally bar under a revealed answer is its share of everyone's answers.
        style: tile.share === null ? '' : `--share: ${tile.share}%`,
      },
    },
    h(
      'div',
      {class: 'tile-inner', attrs: {'aria-hidden': 'true'}},
      h(
        'div',
        {class: 'tile-front'},
        h('span', {class: 'tile-rank', text: rank}),
        h('span', {class: 'tile-label'}),
      ),
      h(
        'div',
        {class: 'tile-back'},
        h('span', {class: 'tile-rank', text: rank}),
        h('span', {class: 'tile-label', text: tile.label ?? ''}),
        h('span', {
          class: 'tile-share',
          text: tile.share === null ? '' : `${tile.share}%`,
        }),
        h('span', {class: 'tile-bar'}),
      ),
    ),
  )
}

function renderStrikes(view: GuessView): HTMLElement {
  const marks: HTMLElement[] = []
  for (let i = 0; i < view.strikesMax; i++) {
    marks.push(
      h('span', {
        class: i < view.strikes ? 'strike is-used' : 'strike',
        attrs: {'aria-hidden': 'true'},
      }),
    )
  }
  const left = Math.max(0, view.strikesMax - view.strikes)
  return h(
    'div',
    {
      class: 'strikes',
      attrs: {
        role: 'img',
        'aria-label': `${view.strikes} of ${view.strikesMax} strikes used, ${left} left`,
      },
    },
    ...marks,
  )
}

function renderScore(view: GuessView): HTMLElement {
  return h(
    'div',
    {class: 'score'},
    h('span', {class: 'score-value', text: String(view.score)}),
    h('span', {class: 'score-unit', text: ' pts'}),
  )
}

function renderMisses(view: GuessView): HTMLElement | null {
  if (view.misses.length === 0) return null
  return h(
    'ul',
    {class: 'misses row', attrs: {'aria-label': 'Wrong guesses'}},
    ...view.misses.map(m => h('li', {class: 'miss-chip', text: m})),
  )
}

function renderForm(handlers: BoardHandlers): HTMLFormElement {
  const input = h('input', {
    class: 'guess-input',
    attrs: {
      id: 'guess-input',
      type: 'text',
      name: 'guess',
      maxlength: String(guessMaxLength),
      enterkeyhint: 'go',
      autocomplete: 'off',
      autocapitalize: 'off',
      autocorrect: 'off',
      spellcheck: 'false',
      placeholder: 'Guess a popular answer…',
      required: '',
      'aria-label': 'Your guess',
    },
  })
  const button = h('button', {
    class: 'btn btn-primary',
    text: 'Guess',
    attrs: {type: 'submit'},
  })
  let busy = false
  const form = h(
    'form',
    {
      class: 'guess-form row',
      attrs: {autocomplete: 'off', novalidate: ''},
      on: {
        submit: ev => {
          ev.preventDefault()
          void submit()
        },
      },
    },
    h('label', {
      class: 'hidden',
      text: 'Your guess',
      attrs: {for: 'guess-input'},
    }),
    input,
    button,
  )

  async function submit(): Promise<void> {
    if (busy) return
    const guess = input.value.trim()
    if (!guess) {
      input.focus()
      return
    }
    busy = true
    // readOnly (not disabled) keeps focus, so the mobile keyboard stays open.
    input.readOnly = true
    button.disabled = true
    form.setAttribute('aria-busy', 'true')
    refocusInput = document.activeElement === input || isDesktopPointer()
    let accepted = false
    try {
      accepted = await handlers.onGuess(guess)
    } catch {
      accepted = false
    } finally {
      busy = false
      form.removeAttribute('aria-busy')
      // If the caller did not re-render, this form is still live: re-enable it.
      if (form.isConnected) {
        input.readOnly = false
        button.disabled = false
        if (accepted) input.value = ''
        else input.select()
        if (refocusInput) {
          refocusInput = false
          input.focus()
        }
      }
    }
  }

  return form
}

/** Answers needed for a community board (house rule); null until the settings feature reports it. */
let minAnswersForRealBoard: number | null = null

function seededNoteText(): string {
  const n = minAnswersForRealBoard
  return n === null
    ? 'Seeded board. The community’s own board appears once enough people answer.'
    : `Seeded board. The community’s own board appears once ${n}+ people answer.`
}

/**
 * Sets the subreddit's "answers needed for a community board" threshold (from
 * StateRsp.extras['subreddit-settings']) and updates a seeded label already on screen.
 */
export function setMinAnswersForRealBoard(n: number | null): void {
  minAnswersForRealBoard = n !== null && Number.isInteger(n) && n > 0 ? n : null
  for (const el of document.querySelectorAll<HTMLElement>(
    '[data-seeded-note]',
  )) {
    el.textContent = seededNoteText()
  }
}

export function renderGuess(
  root: HTMLElement,
  view: GuessView,
  handlers: BoardHandlers,
): void {
  clear(root)
  const people = view.totalAnswers === 1 ? 'person' : 'people'
  // Seeded totals are sample counts, not real turnout: never show them as "people".
  const sub = view.seeded
    ? 'Sample answers (seeded board)'
    : `Yesterday’s answers · ${view.totalAnswers} ${people}`
  const playing = view.status === 'playing'
  const form = playing ? renderForm(handlers) : null

  const card = h(
    'div',
    {class: 'card stack'},
    h('p', {class: 'eyebrow', text: 'Guess the top answers'}),
    h('h2', {class: 'card-title prompt', text: view.prompt}),
    h('p', {class: 'card-sub muted'}, sub),
    view.seeded &&
      h('p', {
        class: 'badge badge-seeded',
        text: seededNoteText(),
        attrs: {'data-seeded-note': ''},
      }),
    h(
      'ol',
      {
        class: playing ? 'board' : 'board f-results-polish-over',
        attrs: {'aria-label': 'Answer board', 'data-status': view.status},
      },
      ...view.tiles.map(renderTile),
    ),
    h(
      'div',
      {class: 'board-meta'},
      // Once the game is over the results card shows the score.
      playing ? renderScore(view) : h('span'),
      renderStrikes(view),
    ),
    renderMisses(view),
    form,
  )
  root.append(card)

  if (form && refocusInput) {
    refocusInput = false
    form.querySelector<HTMLInputElement>('.guess-input')?.focus()
  } else if (!playing) {
    refocusInput = false
  }
}

function replayClass(el: Element, cls: string): void {
  el.classList.remove(cls)
  // Force reflow so the animation restarts when the class is re-added.
  void (el as HTMLElement).offsetWidth
  el.classList.add(cls)
  el.addEventListener('animationend', () => el.classList.remove(cls), {
    once: true,
  })
}

export function animateHit(root: HTMLElement, tileIndex: number): void {
  const tile = root.querySelector(`.tile[data-index="${tileIndex}"]`)
  if (tile) tile.classList.add('just-revealed')
  const score = root.querySelector('.score-value')
  if (score) replayClass(score, 'score-pop')
}

/** Stagger between flips when several plaques are revealed at once (game end). */
export const REVEAL_STAGGER_MS = 140
/** Length of one plaque flip (matches the CSS plaque-flip animation). */
export const FLIP_MS = 420
/** Upper bound for the whole staggered sequence so long boards do not drag on. */
const REVEAL_SPREAD_MAX_MS = 1100
/** Gap between the last flip landing and the "settle" sweep over the found plaques. */
const SETTLE_GAP_MS = 120
/** Stagger of the settle sweep across found plaques. */
const SETTLE_STAGGER_MS = 70

let settleTimer: ReturnType<typeof setTimeout> | undefined

/**
 * End-of-game reveal: flips the freshly revealed tiles (the answers the player missed) one after
 * another, in rank order, then sweeps a short highlight across the plaques the player found so the
 * final board "settles". Long boards get a tighter stagger. Returns how long the flips take, in ms
 * (0 when motion is reduced or nothing to do) so the caller can scroll to the results afterwards.
 */
export function animateReveal(
  root: HTMLElement,
  tileIndexes: number[],
): number {
  if (motionReduced()) return 0
  const board = root.querySelector<HTMLElement>('.board')
  const tiles = tileIndexes
    .map(index =>
      root.querySelector<HTMLElement>(`.tile[data-index="${index}"]`),
    )
    .filter((t): t is HTMLElement => t !== null)
    .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
  const stagger =
    tiles.length > 1
      ? Math.min(
          REVEAL_STAGGER_MS,
          Math.floor(REVEAL_SPREAD_MAX_MS / (tiles.length - 1)),
        )
      : 0
  tiles.forEach((tile, i) => {
    tile.style.setProperty('--reveal-delay', `${i * stagger}ms`)
    tile.classList.add('just-revealed')
  })
  const total = tiles.length > 0 ? (tiles.length - 1) * stagger + FLIP_MS : 0

  // Only polish a finished board (game.ts calls this once the game ends).
  if (board?.classList.contains('f-results-polish-over')) {
    board.classList.remove('f-results-polish-settled')
    board.classList.add('f-results-polish-revealing')
    if (settleTimer !== undefined) clearTimeout(settleTimer)
    settleTimer = setTimeout(
      () => {
        settleTimer = undefined
        // The board may have been re-rendered meanwhile: only touch it if it is still live.
        if (!board.isConnected) return
        board.classList.remove('f-results-polish-revealing')
        board
          .querySelectorAll<HTMLElement>('.tile.is-found')
          .forEach((tile, i) => {
            tile.style.setProperty(
              '--settle-delay',
              `${i * SETTLE_STAGGER_MS}ms`,
            )
          })
        board.classList.add('f-results-polish-settled')
      }, // A win has nothing left to flip: wait for the winning plaque's own flip instead.
      Math.max(total, FLIP_MS) + SETTLE_GAP_MS,
    )
  }
  return total
}

export function animateMiss(root: HTMLElement): void {
  const form = root.querySelector('.guess-form')
  if (form) replayClass(form, 'shake')
  vibrate(80)
}

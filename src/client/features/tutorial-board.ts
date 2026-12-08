// Feature "tutorial-board": an interactive practice board for first-time players. A tiny fake
// 4-tile board ("Name a fruit") played entirely in this view, in a modal, with guided callouts
// pointing at the board, the strikes and the input. Reachable from the hub ("✦ More") and
// auto-offered by a dismissible header card to players with no games played. It never touches
// the real board: own DOM (f-tutorial-board-* classes/ids), no ctx.guess(), no core API calls
// besides recording the player's choice (logged-in only, best-effort).
// Server: src/server/features/tutorial-board.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {answerKey} from '../../cluster/cluster.ts'
import {isRepeatMiss, matchGuess} from '../../cluster/match.ts'
import type {StateRsp} from '../../shared/api.ts'
import {
  applyTutorialGuess,
  type Callout,
  isTutorialExtras,
  newTutorialGame,
  parseTutorialLocal,
  shouldOfferTutorial,
  TUTORIAL_GUESS_MAX,
  TUTORIAL_LOCAL_KEY,
  TUTORIAL_PROMPT,
  TUTORIAL_STRIKES,
  TUTORIAL_TILES,
  TutorialBoardEndpoint,
  type TutorialBoardExtras,
  type TutorialChoice,
  type TutorialChoiceRsp,
  type TutorialEvent,
  type TutorialGame,
  type TutorialJudge,
  type TutorialLocal,
  tutorialCallout,
} from '../../shared/features/tutorial-board.ts'
import {announceIn, clear, h, prefersReducedMotion} from '../dom.ts'
import {getPrefs, loadLocal, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'tutorial-board'
/** Wait this long after the first state before showing the offer (lets the page settle). */
const OFFER_DELAY_MS = 900

let offerEl: HTMLElement | null = null
/** Hidden for this view only (opened, or the player made a real guess). */
let offerHiddenThisView = false
let offerTimer: ReturnType<typeof setTimeout> | undefined
let closeModal: (() => void) | null = null

// ------------------------------------------------------------------ helpers

function reduceMotion(): boolean {
  const m = getPrefs().motion
  if (m === 'reduced') return true
  if (m === 'full') return false
  return prefersReducedMotion()
}

function readLocal(): TutorialLocal | null {
  return parseTutorialLocal(loadLocal<unknown>(TUTORIAL_LOCAL_KEY, null))
}

function writeLocal(how: TutorialChoice): void {
  const prev = readLocal()
  // "done" is final; "dismissed" may be upgraded to "done".
  if (prev?.how === 'done') return
  saveLocal(TUTORIAL_LOCAL_KEY, {
    v: 1,
    how,
    at: Date.now(),
  } satisfies TutorialLocal)
}

function loggedIn(ctx: FeatureCtx): boolean {
  const u = ctx.state()?.username
  return typeof u === 'string' && u.length > 0
}

function promptLogin(ctx: FeatureCtx, what: string): void {
  ctx.toast(`Log in to ${what}.`)
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('tutorial-board: showLoginPrompt failed', err)
  }
}

/** Saves the choice on this device and (logged in) on the account; never throws. */
async function remember(
  ctx: FeatureCtx,
  how: TutorialChoice,
  found = 0,
): Promise<void> {
  writeLocal(how)
  if (!loggedIn(ctx)) return
  try {
    const path =
      how === 'done'
        ? TutorialBoardEndpoint.Complete
        : TutorialBoardEndpoint.Dismiss
    const rsp = await ctx.post<TutorialChoiceRsp>(
      path,
      how === 'done' ? {found} : {},
    )
    if (!rsp.ok) console.warn('tutorial-board: save failed', rsp.error.error)
  } catch (err) {
    console.error('tutorial-board: save failed', err)
  }
}

let judgeCache: TutorialJudge | null = null
/** The real game's matcher (plurals, typos, synonyms) over the practice tiles. */
function judge(): TutorialJudge {
  if (judgeCache) return judgeCache
  const tiles = TUTORIAL_TILES.map(t => ({
    key: answerKey(t.label),
    aliases: t.aliases.map(a => answerKey(a)).filter(a => a.length > 0),
  }))
  judgeCache = {
    key: raw => answerKey(raw),
    match: raw => matchGuess(raw, tiles),
    repeatMiss: (raw, missKeys) => isRepeatMiss(raw, missKeys),
  }
  return judgeCache
}

// ------------------------------------------------------------------ practice modal

type View = {
  game: TutorialGame
  step: number
  event: TutorialEvent | null
  seenBefore: TutorialGame['seen']
  /** Tile index just flipped (animated once). */
  fresh: number | null
  recorded: boolean
}

function tileEl(i: number, v: View): HTMLElement {
  const t = TUTORIAL_TILES[i]
  if (!t) return h('li')
  const found = v.game.found[i] === true
  const over = v.game.status !== 'playing'
  const shown = found || over
  const kind = found ? 'is-found' : over ? 'is-missed' : 'is-hidden'
  const speech = shown
    ? `Rank ${t.rank}: ${t.label}, ${t.share}%${found ? ', found' : ', not found'}`
    : `Rank ${t.rank}: hidden`
  return h(
    'li',
    {
      class: `f-tutorial-board-tile ${kind}${v.fresh === i && !reduceMotion() ? ' f-tutorial-board-fresh' : ''}`,
      attrs: {'aria-label': speech},
    },
    h('span', {
      class: 'f-tutorial-board-rank',
      text: String(t.rank),
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {
      class: 'f-tutorial-board-label',
      text: shown ? t.label : '?',
      attrs: {'aria-hidden': 'true'},
    }),
    shown
      ? h('span', {
          class: 'f-tutorial-board-share',
          text: `${t.share}%`,
          attrs: {'aria-hidden': 'true'},
        })
      : null,
  )
}

function strikesEl(game: TutorialGame): HTMLElement {
  const marks: HTMLElement[] = []
  for (let i = 0; i < TUTORIAL_STRIKES; i++) {
    marks.push(
      h('span', {
        class: i < game.strikes ? 'strike is-used' : 'strike',
        attrs: {'aria-hidden': 'true'},
      }),
    )
  }
  const left = TUTORIAL_STRIKES - game.strikes
  return h(
    'div',
    {class: 'f-tutorial-board-strikes'},
    h(
      'div',
      {
        class: 'strikes',
        attrs: {
          role: 'img',
          'aria-label': `${game.strikes} of ${TUTORIAL_STRIKES} strikes used, ${left} left`,
        },
      },
      ...marks,
    ),
    game.misses.length > 0
      ? h('span', {
          class: 'f-tutorial-board-misses muted',
          text: `Missed: ${game.misses.join(', ')}`,
        })
      : null,
  )
}

/** Opens the practice board in a modal (a fresh game every time). */
export function openTutorial(ctx: FeatureCtx): void {
  closeModal?.()
  hideOffer()
  offerHiddenThisView = true
  const v: View = {
    game: newTutorialGame(),
    step: 0,
    event: null,
    seenBefore: {hit: false, miss: false, repeat: false},
    fresh: null,
    recorded: false,
  }
  const uid = Math.random().toString(36).slice(2, 8)
  const calloutId = `f-tutorial-board-callout-${uid}`
  const inputId = `f-tutorial-board-input-${uid}`

  const live = h('div', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'},
  })
  const scoreEl = h('span', {class: 'badge f-tutorial-board-score'})
  const head = h(
    'div',
    {class: 'f-tutorial-board-head'},
    h(
      'div',
      {class: 'f-tutorial-board-q'},
      h('span', {
        class: 'f-tutorial-board-kicker',
        text: 'Practice · not scored',
      }),
      h('p', {class: 'f-tutorial-board-prompt', text: `“${TUTORIAL_PROMPT}”`}),
    ),
    scoreEl,
  )
  const board = h('ol', {
    class: 'f-tutorial-board-board',
    attrs: {'aria-label': `Practice board: ${TUTORIAL_PROMPT}`},
  })
  const strikesSlot = h('div', {class: 'f-tutorial-board-strikes-slot'})
  const input = h('input', {
    class: 'guess-input f-tutorial-board-input',
    attrs: {
      id: inputId,
      type: 'text',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      enterkeyhint: 'send',
      maxlength: String(TUTORIAL_GUESS_MAX),
      placeholder: 'Name a fruit…',
      'aria-describedby': calloutId,
    },
  })
  const submit = h('button', {
    class: 'btn btn-primary f-tutorial-board-go',
    text: 'Guess',
    attrs: {type: 'submit'},
  })
  const form = h(
    'form',
    {
      class: 'f-tutorial-board-form',
      attrs: {'aria-label': 'Practice guess', novalidate: ''},
    },
    h('label', {
      class: 'visually-hidden',
      text: 'Your practice guess',
      attrs: {for: inputId},
    }),
    input,
    submit,
  )
  const end = h('div', {class: 'f-tutorial-board-end'})
  end.hidden = true
  const callout = h('div', {
    class: 'f-tutorial-board-callout',
    attrs: {id: calloutId, role: 'note'},
  })
  const wrap = h(
    'div',
    {class: 'f-tutorial-board stack'},
    head,
    board,
    strikesSlot,
    form,
    end,
    live,
  )
  const targets: Record<Callout['target'], HTMLElement> = {
    board,
    strikes: strikesSlot,
    input: form,
    score: end,
  }

  function renderCallout(c: Callout): void {
    clear(callout)
    callout.dataset.target = c.target
    callout.append(
      h('strong', {class: 'f-tutorial-board-callout-title', text: c.title}),
      h('span', {class: 'f-tutorial-board-callout-body', text: ` ${c.body}`}),
    )
    if (c.next) {
      callout.append(
        h('button', {
          class: 'btn btn-primary f-tutorial-board-next',
          text: 'Got it, let me guess',
          attrs: {type: 'button'},
          on: {
            click: () => {
              v.step = 1
              render()
              input.focus()
            },
          },
        }),
      )
    }
    for (const el of Object.values(targets)) {
      el.classList.remove('f-tutorial-board-target')
    }
    const target = targets[c.target]
    target.classList.add('f-tutorial-board-target')
    wrap.insertBefore(callout, target)
  }

  function renderEnd(): void {
    clear(end)
    const over = v.game.status !== 'playing'
    end.hidden = !over
    if (!over) return
    const s: StateRsp | null = ctx.state()
    const hasBoard = !!s?.guess && s.guess.tiles.length > 0
    const playing = hasBoard && s?.guess?.status === 'playing'
    const ctaText = playing
      ? 'Play today’s board'
      : s?.ask.open
        ? 'Answer today’s question'
        : 'Done'
    const cta = h('button', {
      class: 'btn btn-primary',
      text: ctaText,
      attrs: {type: 'button', 'data-focus': 'cta'},
      on: {click: () => goToRealGame(ctx, playing ? 'guess' : 'ask')},
    })
    const again = h('button', {
      class: 'btn btn-ghost',
      text: 'Practice again',
      attrs: {type: 'button'},
      on: {
        click: () => {
          v.game = newTutorialGame()
          v.step = 1
          v.event = null
          v.fresh = null
          v.seenBefore = {hit: false, miss: false, repeat: false}
          render()
          input.focus()
        },
      },
    })
    end.append(h('div', {class: 'row f-tutorial-board-actions'}, cta, again))
  }

  function render(): void {
    const g = v.game
    scoreEl.textContent = `${g.score} pts`
    scoreEl.setAttribute('aria-label', `Practice score: ${g.score} points`)
    clear(board)
    board.append(...TUTORIAL_TILES.map((_, i) => tileEl(i, v)))
    clear(strikesSlot)
    strikesSlot.append(strikesEl(g))
    const over = g.status !== 'playing'
    const locked = over || v.step === 0
    input.disabled = locked
    submit.disabled = locked
    form.hidden = over
    renderEnd()
    renderCallout(tutorialCallout(g, v.event, v.step, v.seenBefore))
    v.fresh = null
  }

  function onSubmit(ev: Event): void {
    ev.preventDefault()
    if (v.game.status !== 'playing' || v.step === 0) return
    const before = v.game.seen
    const {game, event} = applyTutorialGuess(v.game, input.value, judge())
    if (!event) return
    v.seenBefore = before
    v.game = game
    v.event = event
    v.step = Math.max(1, v.step) + 1
    v.fresh = event.kind === 'hit' ? event.index : null
    if (event.kind === 'hit' || event.kind === 'miss') input.value = ''
    if (
      (event.kind === 'miss' || event.kind === 'invalid') &&
      !reduceMotion()
    ) {
      form.classList.remove('shake')
      void form.offsetWidth
      form.classList.add('shake')
    }
    render()
    const c = tutorialCallout(v.game, v.event, v.step, v.seenBefore)
    announceIn(live, `${c.title}. ${c.body}`)
    if (v.game.status !== 'playing') {
      if (!v.recorded) {
        v.recorded = true
        void remember(ctx, 'done', v.game.hits)
      }
      end.querySelector<HTMLButtonElement>('[data-focus="cta"]')?.focus()
    } else {
      input.focus()
    }
  }

  form.addEventListener('submit', onSubmit)
  form.addEventListener('animationend', () => form.classList.remove('shake'))
  render()
  const close = ctx.openModal('Practice board', wrap, {
    onClose: () => {
      if (closeModal === close) closeModal = null
    },
  })
  closeModal = close
  callout.querySelector<HTMLButtonElement>('.f-tutorial-board-next')?.focus()
}

/** Closes the practice modal and moves focus to the real game's input. */
function goToRealGame(ctx: FeatureCtx, where: 'guess' | 'ask'): void {
  closeModal?.()
  closeModal = null
  if (!loggedIn(ctx)) {
    promptLogin(ctx, where === 'guess' ? 'play today’s board' : 'answer')
    return
  }
  // modal close restores focus to the opener first; move it on the next frame.
  setTimeout(() => {
    const id = where === 'guess' ? 'guess-input' : 'ask-input'
    const el = document.getElementById(id)
    const section = document.getElementById(where === 'guess' ? 'guess' : 'ask')
    section?.scrollIntoView({
      behavior: reduceMotion() ? 'auto' : 'smooth',
      block: 'start',
    })
    if (el instanceof HTMLInputElement && !el.disabled) {
      el.focus({preventScroll: true})
    }
  }, 30)
}

// ------------------------------------------------------------------ auto-offer card

function hideOffer(): void {
  if (offerTimer !== undefined) {
    clearTimeout(offerTimer)
    offerTimer = undefined
  }
  if (offerEl) offerEl.hidden = true
}

function extrasOf(ctx: FeatureCtx): TutorialBoardExtras | null {
  const v = ctx.extras<unknown>(ID)
  return isTutorialExtras(v) ? v : null
}

function wantOffer(state: StateRsp, ctx: FeatureCtx): boolean {
  if (offerHiddenThisView || closeModal) return false
  return shouldOfferTutorial({
    streak: state.streak,
    guess: state.guess,
    local: readLocal(),
    extras: extrasOf(ctx),
  })
}

function buildOffer(ctx: FeatureCtx): HTMLElement {
  const titleId = 'f-tutorial-board-offer-title'
  const el = h(
    'section',
    {
      class: 'card f-tutorial-board-offer',
      attrs: {'aria-labelledby': titleId},
    },
    h(
      'div',
      {class: 'f-tutorial-board-offer-text'},
      h('strong', {text: 'New to Agora?', attrs: {id: titleId}}),
      h('span', {
        class: 'muted',
        text: ' Try a 30-second practice board first. Nothing counts.',
      }),
    ),
    h(
      'div',
      {class: 'row f-tutorial-board-offer-actions'},
      h('button', {
        class: 'btn btn-primary',
        text: 'Try it',
        attrs: {type: 'button'},
        on: {click: () => openTutorial(ctx)},
      }),
      h('button', {
        class: 'btn btn-ghost',
        text: 'No thanks',
        attrs: {
          type: 'button',
          'aria-label': 'No thanks, hide the practice board offer',
        },
        on: {
          click: () => {
            offerHiddenThisView = true
            hideOffer()
            void remember(ctx, 'dismissed')
            ctx.toast('You can find the practice board under More.')
          },
        },
      }),
    ),
  )
  el.hidden = true
  return el
}

function syncOffer(state: StateRsp, ctx: FeatureCtx): void {
  if (!offerEl) return
  if (!wantOffer(state, ctx)) {
    hideOffer()
    return
  }
  if (!offerEl.hidden || offerTimer !== undefined) return
  offerTimer = setTimeout(() => {
    offerTimer = undefined
    const s = ctx.state()
    if (offerEl && s && wantOffer(s, ctx)) offerEl.hidden = false
  }, OFFER_DELAY_MS)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'play',
  icon: '🍎',
  label: 'Practice board',
  description: 'Learn to play on a tiny board',
  open(ctx) {
    openTutorial(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    offerEl = buildOffer(ctx)
    ctx.slots.header.append(offerEl)
  },
  onState(state, ctx) {
    syncOffer(state, ctx)
  },
  onGuess() {
    // A real guess means they are playing: never nag mid-game.
    offerHiddenThisView = true
    hideOffer()
  },
})

// First-visit coach-mark walkthrough (feature "help"): highlights the board, the guess
// input and the ask card one after another. Keyboard accessible, skippable, re-openable.
import type {StateRsp} from '../../shared/api.ts'
import {h, prefersReducedMotion} from '../dom.ts'
import {getPrefs, loadLocal, saveLocal} from '../prefs.ts'

const SEEN_KEY = 'f:help:onboarded'

type Seen = {v: number; at: number; how: 'done' | 'skipped' | 'veteran'}

type Step = {
  /** Candidate selectors, first match wins; none → centred card. */
  targets: string[]
  title: string
  body: string
}

export function tourSeen(): boolean {
  return loadLocal<Seen | null>(SEEN_KEY, null) !== null
}

export function markTourSeen(how: Seen['how']): void {
  saveLocal(SEEN_KEY, {v: 1, at: Date.now(), how} satisfies Seen)
}

export function reduceMotion(): boolean {
  const m = getPrefs().motion
  if (m === 'reduced') return true
  if (m === 'full') return false
  return prefersReducedMotion()
}

function stepsFor(s: StateRsp | null): Step[] {
  const g = s?.guess ?? null
  const strikes = g?.strikesMax ?? 3
  const size = g?.tiles.length ?? 8
  const boardBody = g
    ? `These ${size} stone plaques hide the most popular answers to yesterday’s question, “${g.prompt}”. Find as many as you can.${g.seeded ? ' This one is a seeded board: too few people answered, so it uses pre-written answers.' : ''}`
    : 'Each day this spot holds a board of yesterday’s most popular answers. There is no board on this post yet. Answer below and come back tomorrow.'
  let guessBody = `Type what you think people answered. A hit flips its plaque and adds its share to your score; a wrong guess breaks one of your ${strikes} ostraka (strikes). Repeats are free.`
  if (g && g.status !== 'playing')
    guessBody = `You’ve finished this board. On the next one, type guesses here: hits add their share to your score, and you get ${strikes} strikes.`
  else if (s && s.username === null)
    guessBody = `Log in to guess. Hits add their share to your score; you get ${strikes} strikes before the board reveals itself.`
  const askBody =
    s && !s.ask.open
      ? 'This is where the community answers the daily question. Answers on this post are closed. Today’s question is on the newest Agora post.'
      : 'Answer today’s question in a word or two. Everyone’s answers are grouped, and tomorrow the top ones become the board you guess.'
  return [
    {
      targets: ['#guess .board', '#guess .card', '#guess'],
      title: 'Yesterday’s board',
      body: boardBody,
    },
    {
      targets: ['#guess-input', '#guess .guess-form', '#guess .card', '#guess'],
      title: 'Make a guess',
      body: guessBody,
    },
    {
      targets: ['#ask .card', '#ask'],
      title: 'Ask today, guess tomorrow',
      body: askBody,
    },
  ]
}

function findTarget(step: Step): HTMLElement | null {
  for (const sel of step.targets) {
    const el = document.querySelector<HTMLElement>(sel)
    if (el && el.getClientRects().length > 0) return el
  }
  return null
}

let active: {close: (how: 'done' | 'skipped') => void} | null = null

export function tourActive(): boolean {
  return active !== null
}

/** Starts the walkthrough. Resolves when it is finished or skipped. */
export function startTour(state: StateRsp | null): Promise<void> {
  active?.close('skipped')
  const steps = stepsFor(state)
  const previous = document.activeElement as HTMLElement | null
  const reduce = reduceMotion()
  let index = 0
  let target: HTMLElement | null = null
  let raf = 0

  const spot = h('div', {
    class: 'f-help-spot',
    attrs: {'aria-hidden': 'true'},
  })
  const titleId = `f-help-tour-title-${Math.random().toString(36).slice(2, 8)}`
  const bodyId = `${titleId}-body`
  const counter = h('p', {class: 'f-help-step-count'})
  const title = h('h2', {class: 'f-help-pop-title', attrs: {id: titleId}})
  const body = h('p', {class: 'f-help-pop-body', attrs: {id: bodyId}})
  const dots = h('div', {class: 'f-help-dots', attrs: {'aria-hidden': 'true'}})
  const skipBtn = h('button', {
    class: 'btn btn-ghost f-help-skip',
    text: 'Skip',
    attrs: {type: 'button'},
  })
  const backBtn = h('button', {
    class: 'btn',
    text: 'Back',
    attrs: {type: 'button'},
  })
  const nextBtn = h('button', {
    class: 'btn btn-primary',
    text: 'Next',
    attrs: {type: 'button'},
  })
  const live = h('div', {
    class: 'visually-hidden',
    attrs: {'aria-live': 'polite', 'aria-atomic': 'true'},
  })
  const pop = h(
    'div',
    {
      class: 'f-help-pop',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        'aria-describedby': bodyId,
        tabindex: '-1',
      },
    },
    counter,
    title,
    body,
    dots,
    h(
      'div',
      {class: 'f-help-pop-actions'},
      skipBtn,
      h('span', {class: 'f-help-grow'}),
      backBtn,
      nextBtn,
    ),
    live,
  )
  const overlay = h(
    'div',
    {class: `f-help-coach${reduce ? ' f-help-still' : ''}`},
    spot,
    pop,
  )

  function place(): void {
    raf = 0
    const vw = window.innerWidth
    const vh = window.innerHeight
    const margin = 12
    const popRect = pop.getBoundingClientRect()
    const popW = popRect.width
    const popH = popRect.height
    if (!target?.isConnected) {
      spot.classList.add('f-help-hidden')
      overlay.classList.add('f-help-dim')
      pop.style.left = `${Math.max(margin, (vw - popW) / 2)}px`
      pop.style.top = `${Math.max(margin, (vh - popH) / 2)}px`
      return
    }
    overlay.classList.remove('f-help-dim')
    spot.classList.remove('f-help-hidden')
    const r = target.getBoundingClientRect()
    const pad = 6
    const top = Math.max(4, r.top - pad)
    const left = Math.max(4, r.left - pad)
    const bottom = Math.min(vh - 4, r.bottom + pad)
    const right = Math.min(vw - 4, r.right + pad)
    spot.style.top = `${top}px`
    spot.style.left = `${left}px`
    spot.style.width = `${Math.max(0, right - left)}px`
    spot.style.height = `${Math.max(0, bottom - top)}px`
    // Below the target if it fits, else above, else pinned to the bottom edge.
    let y: number
    if (bottom + margin + popH <= vh - margin) y = bottom + margin
    else if (top - margin - popH >= margin) y = top - margin - popH
    else y = vh - popH - margin
    const x = Math.min(
      Math.max(margin, r.left + r.width / 2 - popW / 2),
      Math.max(margin, vw - popW - margin),
    )
    pop.style.left = `${x}px`
    pop.style.top = `${Math.max(margin, y)}px`
  }

  function schedule(): void {
    if (!raf) raf = requestAnimationFrame(place)
  }

  function render(): void {
    const step = steps[index]
    if (!step) return
    target = findTarget(step)
    counter.textContent = `Step ${index + 1} of ${steps.length}`
    title.textContent = step.title
    body.textContent = step.body
    dots.replaceChildren(
      ...steps.map((_, i) =>
        h('span', {class: i === index ? 'f-help-dot is-on' : 'f-help-dot'}),
      ),
    )
    backBtn.disabled = index === 0
    const last = index === steps.length - 1
    nextBtn.textContent = last ? 'Got it' : 'Next'
    live.textContent = `Step ${index + 1} of ${steps.length}: ${step.title}. ${step.body}`
    if (target) {
      const r = target.getBoundingClientRect()
      const fits = r.top >= 0 && r.bottom <= window.innerHeight
      if (!fits) {
        target.scrollIntoView({
          behavior: reduce ? 'auto' : 'smooth',
          block: r.height > window.innerHeight * 0.6 ? 'start' : 'center',
        })
      }
    }
    place()
    // Smooth scrolling moves the target after this frame; scroll events re-place it.
    nextBtn.focus()
  }

  function go(delta: number): void {
    const next = index + delta
    if (next < 0) return
    if (next >= steps.length) {
      close('done')
      return
    }
    index = next
    render()
  }

  let resolveDone: () => void = () => {}
  const done = new Promise<void>(resolve => {
    resolveDone = resolve
  })

  function onKey(ev: KeyboardEvent): void {
    if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      close('skipped')
      return
    }
    if (ev.key === 'ArrowRight') {
      ev.preventDefault()
      go(1)
      return
    }
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault()
      go(-1)
      return
    }
    if (ev.key !== 'Tab') return
    const items = [skipBtn, backBtn, nextBtn].filter(b => !b.disabled)
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return
    const inside = pop.contains(document.activeElement)
    if (ev.shiftKey && (document.activeElement === first || !inside)) {
      ev.preventDefault()
      last.focus()
    } else if (!ev.shiftKey && (document.activeElement === last || !inside)) {
      ev.preventDefault()
      first.focus()
    }
  }

  function close(how: 'done' | 'skipped'): void {
    if (!overlay.isConnected) return
    overlay.remove()
    document.removeEventListener('keydown', onKey, true)
    window.removeEventListener('resize', schedule)
    window.removeEventListener('scroll', schedule, true)
    if (raf) cancelAnimationFrame(raf)
    active = null
    markTourSeen(how)
    if (previous?.isConnected) previous.focus?.()
    resolveDone()
  }

  skipBtn.addEventListener('click', () => close('skipped'))
  backBtn.addEventListener('click', () => go(-1))
  nextBtn.addEventListener('click', () => go(1))
  document.addEventListener('keydown', onKey, true)
  window.addEventListener('resize', schedule)
  window.addEventListener('scroll', schedule, true)

  const root = document.getElementById('modal-root') ?? document.body
  root.append(overlay)
  active = {close}
  render()
  return done
}

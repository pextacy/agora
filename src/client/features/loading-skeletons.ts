// Feature "loading-skeletons": while the first api/state request is in flight, the board, ask
// card and leaderboard show placeholder shapes instead of an empty page under a spinner. If the
// load fails, the placeholders go and the core error box (which owns the retry button) gets a
// headline and a hint fitted to the cause. While the leaderboard reloads on its own, its loading
// row gets placeholder rows too. Shimmer stops under reduced motion (see the CSS).
// Runs at import time like instant-load: features only mount after the first successful load.
import {
  failureText,
  LOADING_SKELETONS_ID,
  SKELETON_ROWS,
  SKELETON_TILES,
} from '../../shared/features/loading-skeletons.ts'
import {h} from '../dom.ts'
import {registerFeature} from './registry.ts'

const ID = LOADING_SKELETONS_ID
const MARK = 'data-f-loading-skeletons'
const P = 'f-loading-skeletons'

let observers: MutationObserver[] = []
let mounted = false

const bar = (extra = '') => h('span', {class: `${P}-bar${extra}`})

function boardSkeleton(): HTMLElement {
  return h(
    'div',
    {
      class: `card stack ${P}-card`,
      attrs: {[MARK]: 'guess', 'aria-hidden': 'true'},
    },
    bar(` ${P}-title`),
    bar(` ${P}-short`),
    h(
      'ul',
      {class: `board ${P}-board`},
      ...Array.from({length: SKELETON_TILES}, () =>
        h('li', {class: `${P}-tile`}),
      ),
    ),
    h('div', {class: `${P}-input`}),
  )
}

function askSkeleton(): HTMLElement {
  return h(
    'div',
    {
      class: `card stack ${P}-card`,
      attrs: {[MARK]: 'ask', 'aria-hidden': 'true'},
    },
    bar(` ${P}-short`),
    bar(` ${P}-title`),
    h('div', {class: `${P}-input`}),
  )
}

function rowsSkeleton(): HTMLElement {
  return h(
    'div',
    {class: `${P}-rows`, attrs: {[MARK]: 'rows', 'aria-hidden': 'true'}},
    ...Array.from({length: SKELETON_ROWS}, () =>
      h('div', {class: `${P}-row`}, bar(` ${P}-name`), bar(` ${P}-score`)),
    ),
  )
}

function leaderboardSkeleton(): HTMLElement {
  return h(
    'div',
    {
      class: `card stack ${P}-card`,
      attrs: {[MARK]: 'leaderboard', 'aria-hidden': 'true'},
    },
    bar(` ${P}-short`),
    rowsSkeleton(),
  )
}

/** Fills each core section that is still empty. */
function showSkeletons(): void {
  const fill: [string, () => HTMLElement][] = [
    ['guess', boardSkeleton],
    ['ask', askSkeleton],
    ['leaderboard', leaderboardSkeleton],
  ]
  for (const [id, make] of fill) {
    const el = document.getElementById(id)
    if (el && el.childElementCount === 0) el.append(make())
  }
  // The skeletons carry the visual cue; keep the status text for screen readers only.
  setQuiet(true)
}

function removeSkeletons(): void {
  for (const el of document.querySelectorAll(
    `[${MARK}]:not([${MARK}="rows"])`,
  )) {
    el.remove()
  }
  setQuiet(false)
}

/**
 * Toggles only on a real change: classList.add/remove rewrite the attribute even when nothing
 * changes, which would re-trigger the #loading observer forever.
 */
function setQuiet(on: boolean): void {
  const el = document.getElementById('loading')
  if (el && el.classList.contains(`${P}-quiet`) !== on) {
    el.classList.toggle(`${P}-quiet`, on)
  }
}

/** The core error box: give it a headline and a hint (its message and retry button stay). */
function explainFailure(box: HTMLElement): void {
  if (box.querySelector(`.${P}-fail-head`)) return
  const btn = box.querySelector('button')
  const code =
    btn === null
      ? 'not_found'
      : /log in/i.test(btn.textContent ?? '')
        ? 'login_required'
        : undefined
  const online = typeof navigator === 'undefined' || navigator.onLine !== false
  const t = failureText(code, online)
  if (!box.classList.contains(`${P}-fail`)) box.classList.add(`${P}-fail`)
  box.prepend(h('div', {class: `${P}-fail-head`}, h('strong', {text: t.title})))
  const hint = h('p', {class: `${P}-fail-hint muted`, text: t.hint})
  if (btn) btn.before(hint)
  else box.append(hint)
}

function watchBoot(): void {
  const loading = document.getElementById('loading')
  const error = document.getElementById('error')
  if (!loading || !error || typeof MutationObserver === 'undefined') return
  const check = () => {
    if (mounted) return
    if (!error.classList.contains('hidden')) {
      removeSkeletons()
      explainFailure(error)
    } else if (!loading.classList.contains('hidden')) {
      showSkeletons()
    }
  }
  const attrs = {attributes: true, attributeFilter: ['class']}
  const o1 = new MutationObserver(check)
  o1.observe(loading, attrs)
  // childList too: the core rebuilds the box contents on every failure.
  const o2 = new MutationObserver(check)
  o2.observe(error, {...attrs, childList: true})
  observers.push(o1, o2)
  check()
}

/** Leaderboard reloads show a one-line spinner row: add placeholder rows under it. */
function watchLeaderboard(): void {
  const lb = document.getElementById('leaderboard')
  if (!lb || typeof MutationObserver === 'undefined') return
  const check = () => {
    const spin = lb.querySelector('[role="status"] > .spinner')
    const rows = lb.querySelector(`[${MARK}="rows"]`)
    if (spin && !rows) spin.parentElement?.after(rowsSkeleton())
    else if (!spin && rows) rows.remove()
  }
  const o = new MutationObserver(check)
  o.observe(lb, {childList: true, subtree: true})
  observers.push(o)
  check()
}

registerFeature({
  id: ID,
  mount() {
    mounted = true
    for (const o of observers) o.disconnect()
    observers = []
    removeSkeletons()
    watchLeaderboard()
  },
})

try {
  if (typeof document !== 'undefined') {
    const loading = document.getElementById('loading')
    if (loading && !loading.classList.contains('hidden')) showSkeletons()
    watchBoot()
  }
} catch (err) {
  console.error('loading-skeletons init failed', err)
}

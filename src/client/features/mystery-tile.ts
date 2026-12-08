// Feature "mystery-tile": a small teaser card under the guess board ("One tile hides a ✨ bonus"),
// a toast + live announcement when the player uncovers it, a results card with the bonus earned,
// and a ✨ mark on the mystery tile on the revealed board and in the results chart. A hub item
// explains the rule and shows today's status. Server: src/server/features/mystery-tile.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, GuessView, StateRsp} from '../../shared/api.ts'
import {
  isMysteryTileExtras,
  MYSTERY_BONUS_RATE,
  MysteryTileEndpoint,
  type MysteryTileExtras,
  type MysteryTileStatusRsp,
} from '../../shared/features/mystery-tile.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'mystery-tile'
const PCT = `${Math.round(MYSTERY_BONUS_RATE * 100)}%`

let teaser: HTMLElement | null = null
let results: HTMLElement | null = null
let extras: MysteryTileExtras | null = null
/** Post day the cached extras belong to. */
let extrasDay: number | null = null
let view: GuessView | null = null
/** Set for one render after the player uncovers the tile (highlight once). */
let fresh = false
let observer: MutationObserver | null = null
let markQueued = false

function pts(n: number): string {
  return plural(n, 'pt', 'pts')
}

/** "#3 Phone charger" or a fallback when the label is unknown. */
function tileName(x: MysteryTileExtras): string {
  const label = x.label ? `“${x.label}”` : 'a removed answer'
  return x.rank === null ? label : `#${x.rank} ${label}`
}

function findersLine(x: MysteryTileExtras): string | null {
  if (x.finders === null) return null
  if (x.finders === 0) return 'Nobody has found it yet today.'
  return `${plural(x.finders, 'player has', 'players have')} found it today.`
}

// ------------------------------------------------------------------ teaser (guessExtra)

function renderTeaser(): void {
  if (!teaser) return
  clear(teaser)
  const x = extras
  const v = view
  if (!x || !v || v.tiles.length === 0 || v.status !== 'playing') {
    teaser.hidden = true
    return
  }
  teaser.hidden = false
  teaser.classList.toggle('is-found', x.found)
  teaser.classList.toggle(
    'f-mystery-tile-fresh',
    fresh && x.found && !reduceMotion(),
  )
  if (x.found) {
    teaser.append(
      h('span', {
        class: 'f-mystery-tile-icon',
        text: '✨',
        attrs: {'aria-hidden': 'true'},
      }),
      h(
        'span',
        {class: 'f-mystery-tile-text'},
        h('strong', {text: 'Mystery tile found: '}),
        `${tileName(x)} · +${pts(x.earned)} bonus at the end of the game.`,
      ),
    )
    return
  }
  if (x.removed) {
    teaser.append(
      h('span', {
        class: 'f-mystery-tile-icon',
        text: '✨',
        attrs: {'aria-hidden': 'true'},
      }),
      h('span', {
        class: 'f-mystery-tile-text muted',
        text: 'Today’s mystery tile was removed by the moderators.',
      }),
    )
    return
  }
  teaser.append(
    h('span', {
      class: 'f-mystery-tile-icon',
      text: '✨',
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'span',
      {class: 'f-mystery-tile-text'},
      h('strong', {text: x.hint}),
      h('span', {
        class: 'muted',
        text: `. Find it for +${PCT} of its share.`,
      }),
    ),
  )
}

// ------------------------------------------------------------------ results card

function renderResults(): void {
  if (!results) return
  clear(results)
  const x = extras
  const v = view
  if (!x || !v || v.status === 'playing' || v.tiles.length === 0) {
    results.hidden = true
    return
  }
  if (x.removed && !x.found) {
    results.hidden = true
    return
  }
  results.hidden = false
  results.classList.toggle('is-found', x.found)
  const headline = x.found
    ? `You found the mystery tile: +${pts(x.earned)}`
    : 'You missed the mystery tile'
  const detail = x.found
    ? `${tileName(x)} was worth +${PCT} of its share${x.final ? ', added to your final score' : ''}.`
    : `It was ${tileName(x)}${x.bonus !== null ? `, worth +${pts(x.bonus)}` : ''}.`
  const finders = findersLine(x)
  results.append(
    h(
      'div',
      {class: 'f-mystery-tile-head'},
      h('span', {
        class: 'f-mystery-tile-icon',
        text: x.found ? '✨' : '🔍',
        attrs: {'aria-hidden': 'true'},
      }),
      h('h2', {class: 'card-title', text: headline}),
    ),
    h('p', {class: 'f-mystery-tile-detail', text: detail}),
    finders
      ? h('p', {class: 'muted f-mystery-tile-finders', text: finders})
      : '',
  )
}

// ------------------------------------------------------------------ tile marks

/** Index (into view.tiles) of the mystery tile, when this player may know it. */
function markIndex(): number | null {
  const x = extras
  if (!x?.revealed || x.rank === null) return null
  return x.rank - 1
}

function markEl(el: Element | null | undefined, speech: string): void {
  if (!(el instanceof HTMLElement)) return
  if (el.classList.contains('f-mystery-tile-mark')) return
  el.classList.add('f-mystery-tile-mark')
  const label = el.getAttribute('aria-label')
  if (label && !label.includes(speech)) {
    el.setAttribute('aria-label', `${label}, ${speech}`)
  }
  const host = el.querySelector('.tile-back') ?? el
  host.append(
    h('span', {
      class: 'f-mystery-tile-spark',
      text: '✨',
      attrs: {'aria-hidden': 'true', title: 'Mystery bonus tile'},
    }),
  )
}

function unmarkAll(): void {
  for (const el of document.querySelectorAll('.f-mystery-tile-mark')) {
    el.classList.remove('f-mystery-tile-mark')
    for (const s of el.querySelectorAll('.f-mystery-tile-spark')) s.remove()
  }
}

/** Marks the mystery tile on the board and in the results chart (idempotent). */
function applyMarks(): void {
  const i = markIndex()
  if (i === null) {
    if (document.querySelector('.f-mystery-tile-mark')) unmarkAll()
    return
  }
  const speech = 'mystery bonus tile'
  markEl(
    document.querySelector(`#guess .board li.tile[data-index="${i}"]`),
    speech,
  )
  const bars = document.querySelectorAll('#results .f-results-polish-bar')
  markEl(bars[i], speech)
}

/** Core re-renders the board after features see a guess: re-apply marks on DOM changes. */
function scheduleMarks(): void {
  if (markQueued) return
  markQueued = true
  const run = () => {
    markQueued = false
    try {
      applyMarks()
    } catch (err) {
      console.error('mystery-tile: marking failed', err)
    }
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  else setTimeout(run, 0)
}

function observe(): void {
  if (observer || typeof MutationObserver !== 'function') return
  observer = new MutationObserver(() => scheduleMarks())
  for (const id of ['guess', 'results']) {
    const el = document.getElementById(id)
    if (el) observer.observe(el, {childList: true, subtree: true})
  }
}

function renderAll(): void {
  renderTeaser()
  renderResults()
  scheduleMarks()
  fresh = false
}

// ------------------------------------------------------------------ hub panel

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to hunt for the mystery tile.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('mystery-tile: showLoginPrompt failed', err)
  }
}

function statusBody(rsp: MysteryTileStatusRsp): HTMLElement {
  const x = rsp.mystery
  if (rsp.status === 'none' || !x) {
    return h('p', {
      class: 'muted',
      text: 'Today’s board has no mystery tile.',
    })
  }
  if (x.found) {
    return h('p', {
      text: `✨ You found it: ${tileName(x)} · +${pts(x.earned)}${rsp.status === 'playing' ? ' at the end of the game' : ''}.`,
    })
  }
  if (x.removed) {
    return h('p', {
      class: 'muted',
      text: 'Today’s mystery tile was removed by the moderators.',
    })
  }
  if (!x.revealed) {
    return h('p', {text: `${x.hint}. Keep guessing.`})
  }
  return h('p', {
    text: `It was ${tileName(x)}${x.bonus !== null ? ` (+${pts(x.bonus)})` : ''}. Better luck tomorrow.`,
  })
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const status = h(
    'div',
    {
      class: 'f-mystery-tile-status',
      attrs: {role: 'status', 'aria-live': 'polite', 'aria-busy': 'true'},
    },
    h('p', {class: 'muted', text: 'Loading…'}),
  )
  const body = h(
    'div',
    {class: 'stack f-mystery-tile-panel'},
    h('p', {
      text: `Every board hides one mystery answer (never the #1 answer). Find it and you earn +${PCT} of its share as a bonus on your final score.`,
    }),
    h('p', {
      class: 'muted',
      text: 'It stays secret until you find it or your game ends. Then it’s marked with ✨.',
    }),
    status,
  )
  ctx.openModal('✨ Mystery tile', body)
  const rsp = await ctx.get<MysteryTileStatusRsp>(MysteryTileEndpoint.Status)
  clear(status)
  status.setAttribute('aria-busy', 'false')
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    status.append(h('p', {class: 'muted', text: rsp.error.error}))
    return
  }
  status.append(statusBody(rsp.data))
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '✨',
  label: 'Mystery tile',
  description: `One answer hides a +${PCT} bonus`,
  visible: ctx => (ctx.state()?.guess?.tiles.length ?? 0) > 0,
  badge: () => (extras?.found ? '✓' : null),
  open: ctx => void openPanel(ctx),
})

// ------------------------------------------------------------------ lifecycle

function take(v: unknown, day: number | null): boolean {
  if (!isMysteryTileExtras(v)) return false
  extras = v
  extrasDay = day
  return true
}

function celebrate(ctx: FeatureCtx, x: MysteryTileExtras): void {
  fresh = true
  const text = `Mystery tile found. ${tileName(x)} adds +${pts(x.earned)} to your final score.`
  ctx.toast(`✨ Mystery tile. +${pts(x.earned)} bonus.`)
  announce(text)
}

registerFeature({
  id: ID,
  mount(ctx) {
    teaser = h('div', {
      class: 'f-mystery-tile-teaser',
      attrs: {role: 'note', 'aria-label': 'Mystery tile'},
    })
    teaser.hidden = true
    ctx.slots.guessExtra.append(teaser)
    results = h('section', {
      class: 'card stack f-mystery-tile-results',
      attrs: {'aria-label': 'Mystery tile bonus'},
    })
    results.hidden = true
    ctx.slots.resultsExtra.append(results)
    observe()
  },
  onState(state: StateRsp, ctx) {
    view = state.guess
    if (!take(ctx.extras<unknown>(ID), state.day)) {
      extras = null
      extrasDay = null
    }
    renderAll()
  },
  onGuess(rsp: GuessRsp, ctx) {
    view = rsp.state
    const day = ctx.state()?.day ?? null
    if (take(rsp.extras?.[ID], day) && extras?.justFound) {
      celebrate(ctx, extras)
    }
    renderAll()
  },
  transformShare(text, args) {
    const x = extras
    if (!x || extrasDay !== args.postDay || !x.found) return text
    return `${text}\n✨ Found the mystery tile (+${pts(x.earned)})`
  },
})

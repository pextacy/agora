// Feature "golden-guess": a card under the guess board with a toggle that arms the once-per-game
// golden charge. While armed the guess box glows; the next counted guess spends the charge (a hit
// earns half that answer's share as bonus points, a miss earns nothing). A hub tile explains the
// rules. Server: src/server/features/golden-guess.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  GOLDEN_BONUS_PERCENT,
  type GoldenArmReq,
  type GoldenArmRsp,
  GoldenGuessEndpoint,
  type GoldenGuessExtras,
} from '../../shared/features/golden-guess.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'golden-guess'
/** Class on <html> while the charge is armed (styles the guess box). */
const ARMED_CLASS = 'f-golden-guess-armed'

let root: HTMLElement | null = null
let extras: GoldenGuessExtras | null = null
let extrasDay: number | null = null
let busy = false
/** Status just resolved on this view (pulse + announce once). */
let fresh: 'hit' | 'miss' | null = null

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to use your golden guess.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('golden-guess: showLoginPrompt failed', err)
  }
}

export function isExtras(v: unknown): v is GoldenGuessExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as GoldenGuessExtras
  return (
    typeof x.status === 'string' &&
    ['ready', 'armed', 'hit', 'miss'].includes(x.status) &&
    typeof x.bonus === 'number' &&
    typeof x.canToggle === 'boolean'
  )
}

const RULES = `Arm it, then guess. A hit earns ${GOLDEN_BONUS_PERCENT}% of that answer’s share as a bonus; a miss spends the charge. One per game. Repeats don’t use it.`

function resultLine(x: GoldenGuessExtras): string {
  if (x.status === 'hit') {
    const what = x.label
      ? `“${x.label}”${x.rank ? ` (#${x.rank})` : ''}`
      : 'an answer'
    return `Golden hit on ${what}: +${x.bonus} bonus points on your final score.`
  }
  if (x.status === 'miss')
    return 'Your golden guess missed. No bonus this time.'
  if (x.status === 'armed') {
    return x.playing
      ? 'Armed. Your next guess is golden.'
      : 'Not used this game.'
  }
  return x.playing
    ? 'Ready. One golden charge this game.'
    : 'Not used this game.'
}

function syncArmedClass(): void {
  const s = extras
  const on = !!s && s.status === 'armed' && s.playing
  document.documentElement.classList.toggle(ARMED_CLASS, on)
  const input = document.getElementById('guess-input')
  if (!input) return
  if (on) {
    input.setAttribute('aria-describedby', 'f-golden-guess-armed-note')
  } else if (
    input.getAttribute('aria-describedby') === 'f-golden-guess-armed-note'
  ) {
    input.removeAttribute('aria-describedby')
  }
}

async function toggle(ctx: FeatureCtx): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const x = extras
  if (!x?.canToggle) return
  const want = x.status !== 'armed'
  busy = true
  render(ctx)
  const body: GoldenArmReq = {armed: want}
  const rsp = await ctx.post<GoldenArmRsp>(GoldenGuessEndpoint.Arm, body)
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    if (rsp.error.code === 'game_over' || rsp.error.code === 'no_board') {
      await ctx.refresh()
      return
    }
    render(ctx)
    return
  }
  extras = rsp.data.extras
  extrasDay = ctx.state()?.day ?? null
  render(ctx)
  if (extras.status === 'armed') {
    announce('Golden guess armed. Your next guess is golden.')
    ctx.toast('✨ Golden guess armed. Make it count.')
    // Straight back to typing: arming is done "before typing".
    document.getElementById('guess-input')?.focus()
  } else {
    announce('Golden guess disarmed. The charge is saved for later.')
  }
}

function toggleButton(ctx: FeatureCtx, x: GoldenGuessExtras): HTMLElement {
  const armed = x.status === 'armed'
  const spent = x.status === 'hit' || x.status === 'miss'
  const label = busy
    ? 'Saving…'
    : spent
      ? 'Golden guess used'
      : armed
        ? '✨ Armed: tap to disarm'
        : '✨ Arm golden guess'
  const b = h('button', {
    class: `btn f-golden-guess-toggle${armed ? ' is-armed' : ''}`,
    text: label,
    attrs: {
      type: 'button',
      'aria-pressed': armed ? 'true' : 'false',
      'aria-describedby': 'f-golden-guess-rules',
      'data-focus': 'toggle',
    },
    on: {click: () => void toggle(ctx)},
  })
  if (busy) b.setAttribute('aria-disabled', 'true')
  // Logged-out players can click (to get the login prompt); otherwise follow the server.
  b.disabled = !busy && !loggedOut(ctx) && !x.canToggle
  return b
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s: StateRsp | null = ctx.state()
  const view = s?.guess ?? null
  const x = extras
  if (!s || !view || !x || view.tiles.length === 0) {
    root.hidden = true
    return
  }
  // After the game the card only stays to report a spent charge.
  if (!x.playing && x.status !== 'hit' && x.status !== 'miss') {
    root.hidden = true
    return
  }
  const pulse = fresh && !reduceMotion() ? ' f-golden-guess-fresh' : ''
  root.className = `card stack f-golden-guess f-golden-guess-${x.status}${pulse}`
  const badge =
    x.status === 'hit'
      ? h('span', {
          class: 'badge f-golden-guess-bonus',
          text: `+${x.bonus} pts`,
          attrs: {title: 'Added to your final score'},
        })
      : x.status === 'armed' && x.playing
        ? h('span', {class: 'badge f-golden-guess-state', text: 'Armed'})
        : null
  root.append(
    h(
      'div',
      {class: 'f-golden-guess-head'},
      h('h2', {class: 'card-title', text: '✨ Golden guess'}),
      badge,
    ),
  )
  if (x.playing) {
    root.append(
      h('p', {
        class: 'muted f-golden-guess-rules',
        text: RULES,
        attrs: {id: 'f-golden-guess-rules'},
      }),
    )
  }
  root.append(
    h('p', {
      class: 'f-golden-guess-status',
      text: resultLine(x),
      attrs: {id: 'f-golden-guess-armed-note'},
    }),
  )
  if (x.playing) {
    root.append(
      h('div', {class: 'row f-golden-guess-actions'}, toggleButton(ctx, x)),
    )
  }
  root.hidden = false
}

/** Re-renders and keeps keyboard focus on the toggle when it had it. */
function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const hadFocus = active instanceof HTMLElement && root.contains(active)
  renderCard(ctx)
  syncArmedClass()
  if (!hadFocus || root.hidden) return
  const b = root.querySelector<HTMLButtonElement>('[data-focus="toggle"]')
  if (b && !b.disabled) b.focus()
}

function take(v: unknown, ctx: FeatureCtx): void {
  if (!isExtras(v)) return
  const prev = extras?.status ?? null
  extras = v
  extrasDay = ctx.state()?.day ?? null
  fresh =
    prev === 'armed' && (v.status === 'hit' || v.status === 'miss')
      ? v.status
      : null
}

function rulesPanel(ctx: FeatureCtx): HTMLElement {
  const x = extras
  const items = [
    'Once per game, tap “Arm golden guess” before you type.',
    `If the next guess is on the board, you get a bonus of ${GOLDEN_BONUS_PERCENT}% of that answer’s share. A 20% answer earns +10.`,
    'If it misses, you get nothing extra (it still costs a strike, like any miss) and the charge is gone.',
    'Repeats and invalid guesses do not use the charge. You can disarm it any time before your next guess.',
  ]
  return h(
    'div',
    {class: 'stack f-golden-guess-panel'},
    h(
      'ul',
      {class: 'f-golden-guess-list'},
      ...items.map(t => h('li', {text: t})),
    ),
    x && extrasDay === ctx.state()?.day
      ? h('p', {class: 'f-golden-guess-status', text: resultLine(x)})
      : null,
  )
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '✨',
  label: 'Golden guess',
  description: `One guess per game worth +${GOLDEN_BONUS_PERCENT}%`,
  badge() {
    const x = extras
    if (!x?.playing) return null
    return x.status === 'ready' ? '1' : x.status === 'armed' ? 'on' : null
  },
  open(ctx) {
    ctx.openModal('✨ Golden guess', rulesPanel(ctx))
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-golden-guess',
      attrs: {'aria-label': 'Golden guess'},
    })
    root.hidden = true
    ctx.slots.guessExtra.append(root)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isExtras(v)) {
      take(v, ctx)
      extrasDay = state.day
    } else {
      extras = null
      extrasDay = null
    }
    fresh = null
    render(ctx)
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) take(v, ctx)
    else if (extras && rsp.state.status !== 'playing') {
      extras = {...extras, playing: false, canToggle: false}
    }
    render(ctx)
    if (fresh === 'hit' && extras) {
      announce(resultLine(extras))
      ctx.toast(`✨ Golden hit. +${extras.bonus} bonus points.`)
    } else if (fresh === 'miss') {
      announce('Golden guess missed. The charge is spent.')
      ctx.toast('Golden guess missed: charge spent.')
    }
    fresh = null
  },
  transformShare(text, args) {
    const x = extras
    if (!x || extrasDay !== args.postDay) return text
    if (x.status === 'hit') return `${text}\n✨ Golden hit (+${x.bonus} pts)`
    if (x.status === 'miss') return `${text}\n✨ Golden guess missed`
    return text
  },
})

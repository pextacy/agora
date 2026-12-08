// Feature "combo": a display-only combo meter. While playing, a live badge under the guess
// board counts consecutive hits (x2, x3...) and pulses when it grows; after the game a small
// card shows the game's best combo against the personal best, and a "Combos" hub panel shows
// the player's record. Combos never change the score. Server: src/server/features/combo.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  COMBO_MIN,
  ComboEndpoint,
  type ComboExtras,
  type ComboFinal,
  type ComboMeRsp,
  type ComboProfile,
  comboLabel,
} from '../../shared/features/combo.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'combo'

let badge: HTMLElement | null = null
let results: HTMLElement | null = null
let extras: ComboExtras | null = null
/** Post day the cached extras belong to. */
let extrasDay: number | null = null
/** Final record received on this view (new personal best...). */
let final: ComboFinal | null = null
let finalDay: number | null = null
/** Combo shown last render, to pulse only when it grows. */
let shownRun = 0
let loadingProfile = false

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to keep a combo record.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('combo: showLoginPrompt failed', err)
  }
}

export function isComboExtras(v: unknown): v is ComboExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as ComboExtras
  return (
    typeof x.current === 'number' &&
    typeof x.gameBest === 'number' &&
    typeof x.personalBest === 'number' &&
    typeof x.playing === 'boolean'
  )
}

// ------------------------------------------------------------------ live badge

function renderBadge(state: StateRsp | null): void {
  if (!badge) return
  const x = extras
  const playing =
    !!x && !!state?.guess && state.guess.status === 'playing' && x.playing
  const run = playing && x ? x.current : 0
  if (!playing || !x || run < COMBO_MIN) {
    badge.hidden = true
    clear(badge)
    shownRun = run
    return
  }
  const grew = run > shownRun
  shownRun = run
  const beatsBest = x.personalBest >= COMBO_MIN && run > x.personalBest
  clear(badge)
  badge.append(
    h('span', {
      class: 'f-combo-flame',
      text: '🔥',
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {class: 'f-combo-word', text: 'Combo'}),
    h('span', {class: 'f-combo-mult', text: comboLabel(run)}),
    h('span', {
      class: 'f-combo-sr',
      text: `, ${plural(run, 'hit', 'hits')} in a row`,
    }),
    beatsBest
      ? h('span', {class: 'f-combo-pb', text: 'New best'})
      : x.personalBest >= COMBO_MIN
        ? h('span', {
            class: 'f-combo-best muted',
            text: `Best ${comboLabel(x.personalBest)}`,
          })
        : '',
  )
  badge.title = `${plural(run, 'hit', 'hits')} in a row. Combos do not change your score.`
  badge.hidden = false
  if (grew && !reduceMotion()) {
    badge.classList.remove('f-combo-pulse')
    // Force a reflow so the animation restarts on every new hit.
    void badge.offsetWidth
    badge.classList.add('f-combo-pulse')
  }
}

// ------------------------------------------------------------------ results card

function renderResults(state: StateRsp | null): void {
  if (!results) return
  clear(results)
  const x = extras
  const view = state?.guess ?? null
  if (!x || !view || view.status === 'playing' || view.tiles.length === 0) {
    results.hidden = true
    return
  }
  const f = final && finalDay === state?.day ? final : null
  const gameBest = f?.gameBest ?? x.gameBest
  const personalBest = f?.personalBest ?? x.personalBest
  const newBest = f?.newBest === true
  if (gameBest < COMBO_MIN && personalBest < COMBO_MIN) {
    results.hidden = true
    return
  }
  const line =
    gameBest >= COMBO_MIN
      ? `Best combo this game: ${comboLabel(gameBest)} (${gameBest} hits in a row).`
      : 'No combo this game. Two hits in a row start one.'
  results.append(
    h(
      'div',
      {class: 'f-combo-head'},
      h('h2', {class: 'card-title', text: 'Combo'}),
      newBest
        ? h('span', {
            class: 'badge f-combo-newbest',
            text: '★ New personal best',
          })
        : null,
    ),
    h(
      'div',
      {class: 'f-combo-stats', attrs: {role: 'list'}},
      stat('This game', gameBest >= COMBO_MIN ? comboLabel(gameBest) : '—'),
      stat(
        'Personal best',
        personalBest >= COMBO_MIN ? comboLabel(personalBest) : '—',
      ),
    ),
    h('p', {
      class: 'muted f-combo-note',
      text: `${line} Combos are for bragging rights and don’t change your score.`,
    }),
  )
  results.hidden = false
}

function stat(label: string, value: string): HTMLElement {
  return h(
    'div',
    {class: 'f-combo-stat', attrs: {role: 'listitem'}},
    h('span', {class: 'f-combo-stat-value', text: value}),
    h('span', {class: 'f-combo-stat-label muted', text: label}),
  )
}

// ------------------------------------------------------------------ hub panel

export function profileSummary(p: ComboProfile): string {
  if (p.games === 0) return 'Finish a game to start your combo record.'
  if (p.best < COMBO_MIN) {
    return `${plural(p.games, 'game', 'games')} played, no combo yet. Two hits in a row start one.`
  }
  return `Best ${comboLabel(p.best)}${p.bestDay !== null ? ` on day ${p.bestDay}` : ''} · ${p.comboGames} of ${plural(p.games, 'game', 'games')} with a combo · average best ${p.average}`
}

function profilePanel(p: ComboProfile): HTMLElement {
  const max = Math.max(COMBO_MIN, ...p.recent.map(r => r.best))
  const recent =
    p.recent.length > 0
      ? h(
          'ol',
          {class: 'f-combo-recent', attrs: {'aria-label': 'Recent games'}},
          ...p.recent.map(r =>
            h(
              'li',
              {
                class: 'f-combo-row',
                attrs: {
                  'aria-label': `Day ${r.day}: ${r.best >= COMBO_MIN ? `combo ${comboLabel(r.best)}` : 'no combo'}`,
                },
              },
              h('span', {
                class: 'f-combo-row-day muted',
                text: `Day ${r.day}`,
                attrs: {'aria-hidden': 'true'},
              }),
              h(
                'span',
                {class: 'f-combo-bar', attrs: {'aria-hidden': 'true'}},
                h('span', {
                  class: `f-combo-bar-fill${r.best === p.best && p.best >= COMBO_MIN ? ' is-best' : ''}`,
                  attrs: {
                    style: `width:${Math.round((Math.max(0, r.best) / max) * 100)}%`,
                  },
                }),
              ),
              h('span', {
                class: 'f-combo-row-value',
                text: r.best >= COMBO_MIN ? comboLabel(r.best) : '—',
                attrs: {'aria-hidden': 'true'},
              }),
            ),
          ),
        )
      : null
  return h(
    'div',
    {class: 'stack f-combo-panel'},
    h(
      'div',
      {class: 'f-combo-stats', attrs: {role: 'list'}},
      stat('Personal best', p.best >= COMBO_MIN ? comboLabel(p.best) : '—'),
      stat('Games', String(p.games)),
      stat('Average best', p.games > 0 ? String(p.average) : '—'),
    ),
    h('p', {class: 'muted f-combo-note', text: profileSummary(p)}),
    recent,
    h('p', {
      class: 'muted f-combo-note',
      text: 'Consecutive hits build a combo (x2, x3…). A miss resets it. Combos are for fun and never change your score.',
    }),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  if (loadingProfile) return
  loadingProfile = true
  const body = h(
    'div',
    {
      class: 'f-combo-modal',
      attrs: {'aria-live': 'polite', 'aria-busy': 'true'},
    },
    h('p', {class: 'muted', text: 'Loading your combos…'}),
  )
  ctx.openModal('Combos', body)
  const rsp = await ctx.get<ComboMeRsp>(ComboEndpoint.Me)
  loadingProfile = false
  clear(body)
  body.setAttribute('aria-busy', 'false')
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    body.append(h('p', {class: 'muted', text: rsp.error.error}))
    return
  }
  body.append(profilePanel(rsp.data.profile))
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '🔥',
  label: 'Combos',
  description: 'Your longest hit streaks',
  badge(ctx) {
    if (loggedOut(ctx)) return null
    const best = extras?.personalBest ?? 0
    return best >= COMBO_MIN ? comboLabel(best) : null
  },
  open(ctx) {
    void openPanel(ctx)
  },
})

// ------------------------------------------------------------------ lifecycle

function renderAll(ctx: FeatureCtx): void {
  const s = ctx.state()
  renderBadge(s)
  renderResults(s)
}

registerFeature({
  id: ID,
  mount(ctx) {
    badge = h('div', {
      class: 'f-combo-badge',
      attrs: {'data-feature': ID},
    })
    badge.hidden = true
    badge.addEventListener('animationend', () =>
      badge?.classList.remove('f-combo-pulse'),
    )
    results = h('section', {
      class: 'card stack f-combo-results',
      attrs: {'aria-label': 'Combo record'},
    })
    results.hidden = true
    ctx.slots.guessExtra.append(badge)
    ctx.slots.resultsExtra.append(results)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (extrasDay !== state.day) {
      final = null
      finalDay = null
      shownRun = 0
    }
    extras = isComboExtras(v) ? v : null
    extrasDay = extras ? state.day : null
    // A state reload should not pulse an unchanged combo.
    shownRun = Math.max(shownRun, extras?.current ?? 0)
    renderAll(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (!isComboExtras(v)) return
    const before = extras?.current ?? 0
    extras = v
    extrasDay = ctx.state()?.day ?? null
    if (v.final) {
      final = v.final
      finalDay = extrasDay
    }
    if (rsp.result === 'hit' && v.current >= COMBO_MIN && v.current > before) {
      announce(`Combo ${comboLabel(v.current)}.`)
    } else if (rsp.result === 'miss' && before >= COMBO_MIN) {
      announce(`Combo ${comboLabel(before)} ended.`)
    }
    renderBadge(ctx.state())
    if (v.final?.newBest) {
      ctx.toast(`🔥 New personal best combo: ${comboLabel(v.final.gameBest)}.`)
    }
  },
  onFinish(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isComboExtras(v) && v.final) {
      extras = v
      final = v.final
      finalDay = ctx.state()?.day ?? null
    }
    renderAll(ctx)
  },
})

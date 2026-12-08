// Feature "tile-find-rates": a results card (shown once the game is over) listing every tile of the
// board with a "found by X% of players" bar, your own finds marked, and "rare find" badges on
// tiles you found that fewer than 25% of finishers did. Server: src/server/features/tile-find-rates.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  findRateText,
  summaryText,
  type TileFindRate,
  TileFindRatesEndpoint,
  type TileFindRatesRsp,
  type TileFindRatesView,
} from '../../shared/features/tile-find-rates.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'tile-find-rates'

let root: HTMLElement | null = null
let view: TileFindRatesView | null = null
let busy = false
/** Animate bars only when fresh data arrives, not on every re-render. */
let animateNext = false

export function isView(v: unknown): v is TileFindRatesView {
  if (!v || typeof v !== 'object') return false
  const x = v as TileFindRatesView
  return (
    typeof x.postDay === 'number' &&
    typeof x.finishers === 'number' &&
    typeof x.rareCount === 'number' &&
    Array.isArray(x.tiles) &&
    x.tiles.every(
      t =>
        !!t &&
        typeof t.rank === 'number' &&
        typeof t.label === 'string' &&
        typeof t.percent === 'number' &&
        typeof t.finds === 'number' &&
        typeof t.mine === 'boolean' &&
        typeof t.rare === 'boolean',
    )
  )
}

function missesText(t: TileFindRate): string | null {
  if (t.avgMissesBefore === null) return null
  if (t.avgMissesBefore === 0) return 'usually found first try'
  return `~${t.avgMissesBefore} ${t.avgMissesBefore === 1 ? 'miss' : 'misses'} before finding it`
}

function rowSpeech(t: TileFindRate, finishers: number): string {
  const parts = [`#${t.rank} ${t.label}`, findRateText(t, finishers)]
  if (t.rare) parts.push('rare find, you found it')
  else if (t.mine) parts.push('you found it')
  const m = missesText(t)
  if (m) parts.push(m)
  return `${parts.join(', ')}.`
}

function row(t: TileFindRate, v: TileFindRatesView, i: number): HTMLElement {
  const pct = Math.max(0, Math.min(100, t.percent))
  const misses = missesText(t)
  return h(
    'li',
    {
      class: `f-tile-find-rates-row${t.mine ? ' is-mine' : ''}${t.rare ? ' is-rare' : ''}`,
      attrs: {'aria-label': rowSpeech(t, v.finishers)},
    },
    h(
      'div',
      {class: 'f-tile-find-rates-line', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-tile-find-rates-rank', text: `#${t.rank}`}),
      h('span', {class: 'f-tile-find-rates-label', text: t.label}),
      t.rare
        ? h('span', {class: 'f-tile-find-rates-badge', text: 'Rare find'})
        : t.mine
          ? h('span', {class: 'f-tile-find-rates-mine', text: 'You found it'})
          : null,
      h('span', {
        class: 'f-tile-find-rates-pct',
        text: v.finishers <= 1 ? (t.mine ? 'Found' : 'Not found') : `${pct}%`,
      }),
    ),
    h(
      'div',
      {class: 'f-tile-find-rates-track', attrs: {'aria-hidden': 'true'}},
      h('span', {
        class: 'f-tile-find-rates-bar',
        attrs: {
          style: `--f-tile-find-rates-w:${pct}%;--f-tile-find-rates-i:${i}`,
        },
      }),
    ),
    h(
      'p',
      {class: 'f-tile-find-rates-meta muted', attrs: {'aria-hidden': 'true'}},
      findRateText(t, v.finishers),
      misses ? ` · ${misses}` : '',
    ),
  )
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see which answers people found.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('tile-find-rates: showLoginPrompt failed', err)
  }
}

async function refresh(ctx: FeatureCtx): Promise<void> {
  if (busy) return
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  busy = true
  render(ctx)
  const rsp = await ctx.get<TileFindRatesRsp>(TileFindRatesEndpoint.Today)
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    render(ctx)
    return
  }
  const before = view?.finishers ?? 0
  if (isView(rsp.data.rates)) {
    view = rsp.data.rates
    animateNext = true
  }
  render(ctx)
  const added = (view?.finishers ?? 0) - before
  ctx.toast(
    added > 0
      ? `${plural(added, 'more player', 'more players')} finished since.`
      : 'Up to date.',
  )
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  const hadFocus = root.contains(document.activeElement)
  clear(root)
  const s = ctx.state()
  const v = view
  const over = !!s?.guess && s.guess.status !== 'playing'
  if (!s || !v || !over || v.postDay !== s.day || v.tiles.length === 0) {
    root.hidden = true
    animateNext = false
    return
  }
  const animate = animateNext && !reduceMotion()
  root.append(
    h(
      'div',
      {class: 'f-tile-find-rates-head'},
      h('h2', {
        class: 'card-title',
        text: 'Who found what',
        attrs: {id: 'f-tile-find-rates-title'},
      }),
      h('button', {
        class: 'btn btn-ghost f-tile-find-rates-refresh',
        text: busy ? 'Updating…' : 'Update',
        attrs: {
          type: 'button',
          'aria-label': 'Update the find rates',
          ...(busy ? {'aria-disabled': 'true'} : {}),
        },
        on: {click: () => void refresh(ctx)},
      }),
    ),
    h('p', {
      class: `f-tile-find-rates-summary${v.rareCount > 0 ? ' has-rare' : ''}`,
      text: summaryText(v),
      attrs: {'aria-live': 'polite'},
    }),
    h('p', {
      class: 'muted f-tile-find-rates-sub',
      text: `Among ${plural(v.finishers, 'player', 'players')} who finished this board.`,
    }),
    h(
      'ol',
      {
        class: `f-tile-find-rates-list${animate ? ' f-tile-find-rates-animate' : ''}`,
        attrs: {'aria-labelledby': 'f-tile-find-rates-title'},
      },
      ...v.tiles.map((t, i) => row(t, v, i)),
    ),
  )
  root.hidden = false
  animateNext = false
  if (hadFocus) root.querySelector<HTMLButtonElement>('button')?.focus()
}

function take(v: unknown, ctx: FeatureCtx): boolean {
  if (!isView(v)) return false
  const day = ctx.state()?.day
  if (day !== undefined && v.postDay !== day) return false
  animateNext =
    !view || view.finishers !== v.finishers || view.rareCount !== v.rareCount
  view = v
  return true
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-tile-find-rates',
      attrs: {'aria-label': 'Answer find rates'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (!take(v, ctx) && view && view.postDay !== state.day) view = null
    render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    if (take(rsp.extras?.[ID], ctx)) render(ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    if (take(rsp.extras?.[ID], ctx)) render(ctx)
  },
})

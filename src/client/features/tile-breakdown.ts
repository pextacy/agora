// Feature "tile-breakdown": once the game is over, tapping a board tile (or its button in the
// "How people spelled it" card) opens the spellings merged into that answer, with counts.
// Server: src/server/features/tile-breakdown.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  spellingsLabel,
  TileBreakdownEndpoint,
  type TileBreakdownRsp,
  type TileBreakdownTile,
  type TileBreakdownView,
} from '../../shared/features/tile-breakdown.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'tile-breakdown'
const TILE_SELECTOR = '#guess .board li.tile[data-index]'

let root: HTMLElement | null = null
let cache: TileBreakdownView | null = null
/** Post day the cache belongs to. */
let cacheDay: number | null = null
let loading = false

/** True when tiles may be opened: finished, non-seeded board. */
function canOpen(s: StateRsp | null): boolean {
  return !!s?.guess && s.guess.status !== 'playing' && !s.guess.seeded
}

async function load(ctx: FeatureCtx): Promise<TileBreakdownView | null> {
  const day = ctx.state()?.day ?? null
  if (cache && cacheDay === day) return cache
  if (loading) return null
  loading = true
  const rsp = await ctx.get<TileBreakdownRsp>(TileBreakdownEndpoint.Board)
  loading = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') {
      ctx.toast('Log in to see how people spelled each answer.')
      try {
        showLoginPrompt()
      } catch (err) {
        console.error('tile-breakdown: showLoginPrompt failed', err)
      }
    } else {
      ctx.toast(rsp.error.error)
    }
    return null
  }
  cache = rsp.data.breakdown
  cacheDay = day
  return cache
}

function body(t: TileBreakdownTile | null, v: TileBreakdownView): HTMLElement {
  if (!v.available || !t || t.total === 0) {
    return h('p', {
      class: 'muted',
      text: 'Spellings were not recorded for this board.',
    })
  }
  const answers = `${t.total} answer${t.total === 1 ? '' : 's'}`
  const max = Math.max(1, ...t.spellings.map(s => s.count))
  const rows = t.spellings.map(s =>
    h(
      'li',
      {
        class: 'f-tile-breakdown-row',
        attrs: {'aria-label': `${s.text}: ${s.count} players`},
      },
      h('span', {
        class: 'f-tile-breakdown-text',
        text: s.text,
        attrs: {'aria-hidden': 'true'},
      }),
      h(
        'span',
        {class: 'f-tile-breakdown-bar', attrs: {'aria-hidden': 'true'}},
        h('span', {
          class: 'f-tile-breakdown-fill',
          attrs: {style: `width:${Math.round((s.count / max) * 100)}%`},
        }),
      ),
      h('span', {
        class: 'f-tile-breakdown-count',
        text: String(s.count),
        attrs: {'aria-hidden': 'true'},
      }),
    ),
  )
  return h(
    'div',
    {class: 'stack f-tile-breakdown-modal'},
    h('p', {
      class: 'muted f-tile-breakdown-sum',
      text: `${answers} in ${spellingsLabel(t.distinct)}.`,
    }),
    rows.length > 0
      ? h(
          'ol',
          {class: 'f-tile-breakdown-list', attrs: {'aria-label': 'Spellings'}},
          ...rows,
        )
      : h('p', {
          class: 'muted',
          text: 'No spelling was shared by two or more players.',
        }),
    t.others > 0 && rows.length > 0
      ? h('p', {
          class: 'muted f-tile-breakdown-others',
          text: `${t.others} more in rarer spellings.`,
        })
      : null,
  )
}

async function openTile(ctx: FeatureCtx, index: number): Promise<void> {
  if (!canOpen(ctx.state())) return
  const v = await load(ctx)
  if (!v) return
  const t = v.tiles[index] ?? null
  const view = ctx.state()?.guess?.tiles[index]
  const title = t
    ? `#${t.rank} ${t.label}`
    : view?.label
      ? `#${view.rank} ${view.label}`
      : 'Spellings'
  ctx.openModal(title, body(t, v))
}

/** Makes the core board tiles focusable and labelled as openable. */
function decorateTiles(s: StateRsp | null): void {
  const on = canOpen(s)
  for (const el of document.querySelectorAll<HTMLElement>(TILE_SELECTOR)) {
    if (on) {
      el.classList.add('f-tile-breakdown-tap')
      el.tabIndex = 0
      el.title = 'Show spellings'
      el.setAttribute('role', 'button')
      el.setAttribute('aria-haspopup', 'dialog')
    } else if (el.classList.contains('f-tile-breakdown-tap')) {
      el.classList.remove('f-tile-breakdown-tap')
      el.removeAttribute('tabindex')
      el.removeAttribute('title')
      el.removeAttribute('role')
      el.removeAttribute('aria-haspopup')
    }
  }
}

function tileIndexOf(target: EventTarget | null): number | null {
  if (!(target instanceof Element)) return null
  const el = target.closest<HTMLElement>(TILE_SELECTOR)
  if (!el?.classList.contains('f-tile-breakdown-tap')) return null
  const i = Number(el.dataset.index)
  return Number.isInteger(i) && i >= 0 ? i : null
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  if (!canOpen(s) || !s?.guess) {
    root.hidden = true
    return
  }
  const buttons = s.guess.tiles
    .map((t, i) =>
      t.label === null
        ? null
        : h('button', {
            class: 'btn btn-ghost f-tile-breakdown-btn',
            text: `#${t.rank} ${t.label}`,
            attrs: {
              type: 'button',
              'aria-label': `Spellings for #${t.rank} ${t.label}`,
            },
            on: {click: () => void openTile(ctx, i)},
          }),
    )
    .filter((b): b is HTMLButtonElement => b !== null)
  if (buttons.length === 0) {
    root.hidden = true
    return
  }
  root.append(
    h('h2', {class: 'card-title', text: 'How people spelled it'}),
    h('p', {
      class: 'muted f-tile-breakdown-help',
      text: 'Tap a tile to see the spellings merged into it.',
    }),
    h('div', {class: 'f-tile-breakdown-btns'}, ...buttons),
  )
  root.hidden = false
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-tile-breakdown',
      attrs: {'aria-label': 'How people spelled each answer'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
    document.addEventListener('click', ev => {
      const i = tileIndexOf(ev.target)
      if (i !== null) void openTile(ctx, i)
    })
    document.addEventListener('keydown', ev => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return
      const i = tileIndexOf(ev.target)
      if (i === null) return
      ev.preventDefault()
      void openTile(ctx, i)
    })
  },
  onState(state, ctx) {
    if (cacheDay !== state.day) {
      cache = null
      cacheDay = null
    }
    decorateTiles(state)
    render(ctx)
  },
  onGuess(_rsp, ctx) {
    decorateTiles(ctx.state())
    render(ctx)
  },
})

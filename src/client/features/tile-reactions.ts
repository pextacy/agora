// Feature "tile-reactions": once the game is over, a card under the results lists every revealed
// tile with a stacked reaction bar and five emoji chips (😂 🤯 👏 🤔 💀). Tapping a chip sets the
// player's one reaction for that tile; tapping it again removes it. A hub panel ranks the
// most-reacted answers. Server: src/server/features/tile-reactions.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  TILE_REACTIONS,
  type TileReactionId,
  TileReactionsEndpoint,
  type TileReactionsExtras,
  type TileReactionsSummaryRsp,
  type TileReactionTile,
  type TileReactReq,
  type TileReactRsp,
  tileReactionDef,
} from '../../shared/features/tile-reactions.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'tile-reactions'

let root: HTMLElement | null = null
let extras: TileReactionsExtras | null = null
/** Tile ranks with a request in flight (their chips ignore taps meanwhile). */
const pending = new Set<number>()
/** "<rank>:<reaction>" of a chip just chosen; it pops once on the next render. */
let fresh: string | null = null

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to react.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('tile-reactions: showLoginPrompt failed', err)
  }
}

export function isTileReactionsExtras(v: unknown): v is TileReactionsExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as TileReactionsExtras).canReact === 'boolean' &&
    Array.isArray((v as TileReactionsExtras).tiles)
  )
}

/** Pure: the tile after this player switches to `next` (optimistic update). */
export function withReaction(
  t: TileReactionTile,
  next: TileReactionId | null,
): TileReactionTile {
  if (t.mine === next) return t
  const counts = {...t.counts}
  let total = t.total
  if (t.mine) {
    counts[t.mine] = Math.max(0, counts[t.mine] - 1)
    total = Math.max(0, total - 1)
  }
  if (next) {
    counts[next] += 1
    total += 1
  }
  return {...t, counts, total, mine: next}
}

function replaceTile(
  x: TileReactionsExtras,
  t: TileReactionTile,
): TileReactionsExtras {
  const tiles = x.tiles.map(o => (o.rank === t.rank ? t : o))
  return {...x, tiles, totalReactions: tiles.reduce((a, o) => a + o.total, 0)}
}

// ------------------------------------------------------------------ rendering

function bar(t: TileReactionTile): HTMLElement {
  const el = h('div', {
    class: 'f-tile-reactions-bar',
    attrs: {'aria-hidden': 'true'},
  })
  if (t.total === 0) {
    el.classList.add('is-empty')
    return el
  }
  for (const r of TILE_REACTIONS) {
    const n = t.counts[r.id]
    if (n <= 0) continue
    const seg = h('span', {
      class: `f-tile-reactions-seg f-tile-reactions-seg-${r.id}`,
    })
    seg.style.width = `${(n / t.total) * 100}%`
    el.append(seg)
  }
  return el
}

function chip(
  ctx: FeatureCtx,
  t: TileReactionTile,
  id: TileReactionId,
): HTMLElement {
  const def = tileReactionDef(id)
  const n = t.counts[id]
  const mine = t.mine === id
  const busy = pending.has(t.rank)
  const b = h(
    'button',
    {
      class: `f-tile-reactions-chip${mine ? ' is-mine' : ''}${mine && fresh === `${t.rank}:${id}` ? ' is-fresh' : ''}`,
      attrs: {
        type: 'button',
        'aria-pressed': mine ? 'true' : 'false',
        'aria-label': `${def.label} ${def.emoji}, ${plural(n, 'reaction', 'reactions')}${mine ? ', your reaction' : ''}`,
        title: mine ? `${def.label} (tap again to remove)` : def.label,
        'data-focus': `${t.rank}:${id}`,
        ...(busy ? {'aria-disabled': 'true'} : {}),
      },
      on: {click: () => void react(ctx, t.rank, mine ? null : id)},
    },
    h('span', {class: 'f-tile-reactions-emoji', text: def.emoji}),
    h('span', {class: 'f-tile-reactions-n', text: String(n)}),
  )
  if (!extras?.canReact) b.disabled = true
  return b
}

function tileRow(ctx: FeatureCtx, t: TileReactionTile): HTMLElement {
  const labelId = `f-tile-reactions-l${t.rank}`
  return h(
    'li',
    {class: `f-tile-reactions-item${t.found ? ' is-found' : ''}`},
    h(
      'div',
      {class: 'f-tile-reactions-head'},
      h('span', {class: 'f-tile-reactions-rank', text: `#${t.rank}`}),
      h('span', {
        class: 'f-tile-reactions-label',
        text: t.label,
        attrs: {id: labelId},
      }),
      h('span', {class: 'f-tile-reactions-share muted', text: `${t.share}%`}),
    ),
    bar(t),
    h(
      'div',
      {
        class: 'f-tile-reactions-chips',
        attrs: {role: 'group', 'aria-labelledby': labelId},
      },
      ...TILE_REACTIONS.map(r => chip(ctx, t, r.id)),
    ),
  )
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  // The server only sends extras once this player's game is over (nothing is spoiled).
  const x = extras
  if (!x || x.tiles.length === 0) {
    root.hidden = true
    return
  }
  root.append(
    h(
      'div',
      {class: 'f-tile-reactions-top'},
      h('h2', {class: 'card-title', text: 'React to the answers'}),
      h('span', {
        class: 'badge f-tile-reactions-total',
        text: plural(x.totalReactions, 'reaction', 'reactions'),
      }),
    ),
    h('p', {
      class: 'muted f-tile-reactions-help',
      text: 'One reaction per answer. Tap it again to take it back.',
    }),
    h(
      'ol',
      {
        class: 'f-tile-reactions-list',
        attrs: {'aria-label': 'Answers and reactions'},
      },
      ...x.tiles.map(t => tileRow(ctx, t)),
    ),
  )
  if (!reduceMotion()) root.classList.add('f-tile-reactions-anim')
  else root.classList.remove('f-tile-reactions-anim')
  root.hidden = false
}

/** Re-renders and puts keyboard focus back on the chip that had it. */
function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const key =
    active instanceof HTMLElement && root.contains(active)
      ? (active.dataset.focus ?? null)
      : null
  renderCard(ctx)
  if (!key || root.hidden) return
  root.querySelector<HTMLElement>(`[data-focus="${key}"]`)?.focus()
}

// ------------------------------------------------------------------ actions

async function react(
  ctx: FeatureCtx,
  rank: number,
  reaction: TileReactionId | null,
): Promise<void> {
  if (pending.has(rank)) return
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  const x = extras
  const tile = x?.tiles.find(t => t.rank === rank)
  if (!x || !tile || !x.canReact) return
  const before = x
  // Optimistic: show the change at once, roll back if the server says no.
  extras = replaceTile(x, withReaction(tile, reaction))
  pending.add(rank)
  fresh = reaction ? `${rank}:${reaction}` : null
  render(ctx)
  fresh = null
  const body: TileReactReq = {rank, label: tile.label, reaction}
  const rsp = await ctx.post<TileReactRsp>(TileReactionsEndpoint.React, body)
  pending.delete(rank)
  if (!rsp.ok) {
    extras = before
    render(ctx)
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    if (rsp.error.code === 'not_found' || rsp.error.code === 'no_board') {
      await ctx.refresh()
    }
    return
  }
  extras = rsp.data.extras
  render(ctx)
  const now = extras.tiles.find(t => t.rank === rank)
  if (reaction) {
    const def = tileReactionDef(reaction)
    announce(
      `You reacted ${def.label} to ${tile.label}. ${plural(now?.counts[reaction] ?? 0, 'reaction', 'reactions')} of that kind.`,
    )
  } else {
    announce(`Reaction removed from ${tile.label}.`)
  }
}

// ------------------------------------------------------------------ hub panel

function topReaction(t: TileReactionTile): TileReactionId | null {
  let best: TileReactionId | null = null
  for (const r of TILE_REACTIONS) {
    if (
      t.counts[r.id] > 0 &&
      (best === null || t.counts[r.id] > t.counts[best])
    ) {
      best = r.id
    }
  }
  return best
}

function panelBody(x: TileReactionsExtras): HTMLElement {
  const ranked = [...x.tiles]
    .filter(t => t.total > 0)
    .sort((a, b) => b.total - a.total || a.rank - b.rank)
  if (ranked.length === 0) {
    return h('p', {
      class: 'muted',
      text: 'No reactions yet. Be the first: react under your results.',
    })
  }
  return h(
    'ol',
    {
      class: 'f-tile-reactions-board',
      attrs: {'aria-label': 'Most reacted answers'},
    },
    ...ranked.map(t => {
      const top = topReaction(t)
      const def = top ? tileReactionDef(top) : null
      return h(
        'li',
        {class: 'f-tile-reactions-board-item'},
        h('span', {class: 'f-tile-reactions-rank', text: `#${t.rank}`}),
        h('span', {class: 'f-tile-reactions-label', text: t.label}),
        def
          ? h('span', {
              class: 'f-tile-reactions-top-emoji',
              text: def.emoji,
              attrs: {'aria-label': `mostly ${def.label}`, role: 'img'},
            })
          : null,
        h('span', {
          class: 'badge f-tile-reactions-total',
          text: plural(t.total, 'reaction', 'reactions'),
        }),
        bar(t),
      )
    }),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  const body = h(
    'div',
    {class: 'stack f-tile-reactions-panel', attrs: {'aria-live': 'polite'}},
    h('p', {class: 'muted', text: 'Loading reactions…'}),
  )
  ctx.openModal('Reactions', body)
  const rsp = await ctx.get<TileReactionsSummaryRsp>(
    TileReactionsEndpoint.Summary,
  )
  clear(body)
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    body.append(h('p', {class: 'muted', text: rsp.error.error}))
    return
  }
  extras = rsp.data.extras
  render(ctx)
  body.append(
    h('p', {
      class: 'muted',
      text: `${plural(rsp.data.extras.totalReactions, 'reaction', 'reactions')} on today’s answers.`,
    }),
    panelBody(rsp.data.extras),
  )
}

registerHubItem({
  id: ID,
  category: 'community',
  icon: '😂',
  label: 'Reactions',
  description: 'How the crowd felt about each answer',
  visible: ctx => {
    const s = ctx.state()
    return !!s?.guess && s.guess.status !== 'playing' && s.username !== null
  },
  open: ctx => void openPanel(ctx),
})

// ------------------------------------------------------------------ lifecycle

function take(v: unknown, ctx: FeatureCtx): void {
  if (isTileReactionsExtras(v)) {
    extras = v
    render(ctx)
  }
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-tile-reactions',
      attrs: {'aria-label': 'Reactions to the answers'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isTileReactionsExtras(v) ? v : null
    pending.clear()
    render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    take(rsp.extras?.[ID], ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    take(rsp.extras?.[ID], ctx)
  },
})

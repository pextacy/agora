// Feature "first-guess": under the results, where your first guess landed ("Your first guess hit
// tile #1, like 41% of players") and the most common first guesses on this board. Only shown once
// your own game is over. Server: src/server/features/first-guess.ts.
import type {GuessRsp} from '../../shared/api.ts'
import {
  type FirstGuessCard,
  type FirstGuessExtras,
  type FirstGuessRow,
  yoursLine,
} from '../../shared/features/first-guess.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'first-guess'

let root: HTMLElement | null = null
let card: FirstGuessCard | null = null
let cardDay: number | null = null

function isExtras(v: unknown): v is FirstGuessExtras {
  if (!v || typeof v !== 'object' || !('card' in v)) return false
  const c = (v as FirstGuessExtras).card
  return (
    c === null ||
    (typeof c === 'object' &&
      Array.isArray(c.top) &&
      typeof c.total === 'number' &&
      !!c.miss)
  )
}

function rowName(r: FirstGuessRow): string {
  return r.rank === null ? 'Missed' : `#${r.rank} ${r.label ?? ''}`
}

function row(r: FirstGuessRow, mine: boolean): HTMLElement {
  const name = rowName(r)
  return h(
    'li',
    {
      class: `f-first-guess-row${mine ? ' is-you' : ''}${r.rank === null ? ' is-miss' : ''}`,
      attrs: {
        'aria-label': `${name}: ${r.pct}% of first guesses${mine ? ', yours' : ''}`,
      },
    },
    h('span', {
      class: 'f-first-guess-name',
      text: name,
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'span',
      {class: 'f-first-guess-bar', attrs: {'aria-hidden': 'true'}},
      h('span', {
        class: 'f-first-guess-fill',
        attrs: {style: `width:${Math.max(0, Math.min(100, r.pct))}%`},
      }),
    ),
    h('span', {
      class: 'f-first-guess-pct',
      text: `${r.pct}%`,
      attrs: {'aria-hidden': 'true'},
    }),
  )
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  const c = card
  if (!s || !c || cardDay !== s.day || c.total === 0) {
    root.hidden = true
    return
  }
  if (s.guess?.status === 'playing') {
    root.hidden = true
    return
  }
  const y = c.yours
  const same = (r: FirstGuessRow) =>
    !!y && (y.rank === null ? r.rank === null : y.rank === r.rank)
  const rows = [...c.top.map(r => row(r, same(r)))]
  if (c.miss.count > 0) rows.push(row(c.miss, same(c.miss)))
  const line = yoursLine(c)
  const players = c.total === 1 ? 'player' : 'players'
  root.append(
    h('h2', {class: 'card-title', text: 'First guesses'}),
    ...(line ? [h('p', {class: 'f-first-guess-you', text: line})] : []),
    h('p', {
      class: 'muted f-first-guess-help',
      text: `What ${c.total} ${players} opened with.`,
    }),
    h(
      'ol',
      {
        class: 'f-first-guess-list',
        attrs: {'aria-label': 'Most common first guesses'},
      },
      ...rows,
    ),
  )
  root.hidden = false
}

function take(v: unknown, day: number | null): boolean {
  if (!isExtras(v)) return false
  card = v.card
  cardDay = day
  return true
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-first-guess',
      attrs: {'aria-label': 'First guesses on this board'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    if (!take(ctx.extras<unknown>(ID), state.day) && cardDay !== state.day) {
      card = null
      cardDay = null
    }
    render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    if (take(rsp.extras?.[ID], ctx.state()?.day ?? null)) render(ctx)
  },
})

// Feature "tile-bingo": a "✦ More" hub panel with this week's 4x4 bingo card of small feats.
// Squares are marked by the server after a finished game or an answer; complete lines are
// highlighted, and a finish that marks squares or completes a line toasts it.
// Server: src/server/features/tile-bingo.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  BINGO_LINES,
  BINGO_SIZE,
  type BingoCard,
  isTileBingoExtras,
  lineName,
  TileBingoEndpoint,
  type TileBingoRsp,
} from '../../shared/features/tile-bingo.ts'
import {weekLeftText} from '../../shared/features/weekly-challenge.ts'
import {announce, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'tile-bingo'

let card: BingoCard | null = null
/** Square ids marked by the last finish, highlighted once when the panel opens. */
let fresh = new Set<string>()

function grid(c: BingoCard): HTMLElement {
  const inLine = new Set<number>()
  for (const l of c.lines) for (const i of BINGO_LINES[l] ?? []) inLine.add(i)
  const cells = c.squares.map((s, i) => {
    const marked = s.markedAt !== null
    const cls = [
      'f-tile-bingo-cell',
      marked ? 'is-marked' : '',
      inLine.has(i) ? 'is-line' : '',
      fresh.has(s.id) ? 'is-fresh' : '',
    ]
      .filter(Boolean)
      .join(' ')
    return h(
      'li',
      {
        class: cls,
        attrs: {
          'aria-label': `${s.label}. ${marked ? 'Marked' : 'Open'}${inLine.has(i) ? ', part of a line' : ''}.`,
        },
      },
      h('span', {
        class: 'f-tile-bingo-icon',
        text: marked ? '✓' : s.icon,
        attrs: {'aria-hidden': 'true'},
      }),
      h('span', {
        class: 'f-tile-bingo-text',
        text: s.label,
        attrs: {'aria-hidden': 'true'},
      }),
    )
  })
  const list = h(
    'ol',
    {
      class: 'f-tile-bingo-grid',
      attrs: {
        'aria-label': `Bingo card, ${c.marked} of ${c.squares.length} marked`,
      },
    },
    ...cells,
  )
  list.style.setProperty('--f-tile-bingo-cols', String(BINGO_SIZE))
  return list
}

function summary(c: BingoCard): string {
  const lines =
    c.lines.length === 0
      ? 'No lines yet.'
      : `${c.lines.length} ${c.lines.length === 1 ? 'line' : 'lines'}: ${c.lines.map(lineName).join(', ')}.`
  const full = c.marked === c.squares.length ? ' Full card.' : ''
  return `${c.marked} of ${c.squares.length} marked. ${lines}${full}`
}

function panel(c: BingoCard): HTMLElement {
  return h(
    'div',
    {class: 'stack f-tile-bingo'},
    h('p', {class: 'f-tile-bingo-summary', text: summary(c)}),
    grid(c),
    h('p', {
      class: 'muted f-tile-bingo-help',
      text: `Squares mark themselves when you finish a game or answer a prompt. New card every Monday at 00:00 UTC. ${weekLeftText(Date.now())}.`,
    }),
  )
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (ctx.state()?.username === null) {
    ctx.toast('Log in to play tile bingo.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('tile-bingo: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<TileBingoRsp>(TileBingoEndpoint.Card)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  card = rsp.data.card
  ctx.openModal(`🎱 Tile bingo · ${card.week}`, panel(card), {wide: true})
  fresh = new Set()
}

registerHubItem({
  id: ID,
  icon: '🎱',
  label: 'Tile bingo',
  category: 'progress',
  description: 'A weekly card of small feats',
  badge: () =>
    card && card.marked > 0 ? `${card.marked}/${card.squares.length}` : null,
  open: ctx => void open(ctx),
})

/** Responses already handled (a finishing guess reaches both onGuess and onFinish). */
const handled = new WeakSet<GuessRsp>()

function take(rsp: GuessRsp, ctx: FeatureCtx): void {
  if (handled.has(rsp)) return
  handled.add(rsp)
  const v = rsp.extras?.[ID]
  if (!isTileBingoExtras(v)) return
  card = v.card
  if (v.newSquares.length === 0) return
  fresh = new Set(v.newSquares)
  if (v.newLines.length > 0) {
    const names = v.newLines.map(lineName).join(', ')
    ctx.toast(`🎱 Bingo. ${names} complete.`)
    announce(`Bingo. ${names} complete on your tile bingo card.`)
  } else {
    const n = v.newSquares.length
    ctx.toast(`🎱 ${n} bingo ${n === 1 ? 'square' : 'squares'} marked.`)
    announce(`${n} tile bingo ${n === 1 ? 'square' : 'squares'} marked.`)
  }
}

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isTileBingoExtras(v)) card = v.card
  },
  onGuess(rsp, ctx) {
    take(rsp, ctx)
  },
  onFinish(rsp, ctx) {
    // Give-up finishes only fire onFinish; a finishing guess fires both (handled once).
    take(rsp, ctx)
  },
  onAnswer(_rsp, ctx) {
    const sq = card?.squares.find(s => s.id === 'answer')
    if (!sq || sq.markedAt !== null) return
    void ctx.get<TileBingoRsp>(TileBingoEndpoint.Card).then(r => {
      if (!r.ok) return
      card = r.data.card
      if (card.squares.some(s => s.id === 'answer' && s.markedAt !== null)) {
        fresh = new Set(['answer'])
        ctx.toast('🎱 Bingo square marked.')
      }
    })
  },
})

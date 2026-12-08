// Feature "insights": two cards in the results-extra slot once the game is over —
// "How you compare" (beat %, rank, average, median among everyone who finished this
// board) and "Board insights" (consensus meter, total answers, hardest / easiest tile).
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  INSIGHTS_CONSENSUS_TEXT,
  INSIGHTS_MIN_FINISHERS,
  type InsightsBoard,
  type InsightsComparison,
  InsightsEndpoint,
  type InsightsPayload,
  type InsightsTileRate,
} from '../../shared/features/insights.ts'
import {pluralLocale} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'insights'

let root: HTMLElement | null = null
let current: InsightsPayload | null = null
let loading = false

function isPayload(v: unknown): v is InsightsPayload {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as InsightsPayload).postDay === 'number' &&
    typeof (v as InsightsPayload).at === 'number'
  )
}

const num = (n: number): string => n.toLocaleString('en-US')
const pts = (n: number): string => `${num(n)} pt${n === 1 ? '' : 's'}`
function dayPhrase(state: StateRsp | null, postDay: number): string {
  return state?.isCurrentDay && state.day === postDay
    ? 'today’s players'
    : `Day ${postDay}’s players`
}

function headline(c: InsightsComparison, who: string): string {
  if (c.players <= 1) return 'You were the first to finish this board.'
  if (c.beatPct === null) return `You finished with ${pts(c.score)}.`
  if (c.above === 0 && c.tied === 0)
    return 'Top score so far: you beat everyone.'
  if (c.above === 0)
    return `You share the top score with ${pluralLocale(c.tied, 'other player')}.`
  if (c.below === 0 && c.tied === 0)
    return `Everyone else scored higher this time.`
  return `You beat ${c.beatPct}% of ${who}.`
}

function stat(label: string, value: string, sub?: string): HTMLElement {
  return h(
    'div',
    {class: 'f-insights-stat', attrs: {role: 'listitem'}},
    h('span', {class: 'f-insights-stat-value', text: value}),
    h('span', {class: 'f-insights-stat-label', text: label}),
    sub ? h('span', {class: 'f-insights-stat-sub', text: sub}) : null,
  )
}

/** 0–100 strip: where the player's score sits among finishers, with avg/median ticks. */
function scoreStrip(c: InsightsComparison): HTMLElement | null {
  if (c.players <= 1) return null
  const pos = (v: number): string => `${Math.max(0, Math.min(100, v))}%`
  const track = h('div', {
    class: 'f-insights-strip',
    attrs: {'aria-hidden': 'true'},
  })
  const fill = h('span', {class: 'f-insights-strip-fill'})
  fill.style.width = pos(c.score)
  track.append(fill)
  const tick = (v: number, cls: string, title: string): void => {
    const t = h('span', {class: `f-insights-tick ${cls}`, attrs: {title}})
    t.style.left = pos(v)
    track.append(t)
  }
  if (c.average !== null) tick(c.average, 'is-avg', `Average ${c.average}`)
  if (c.median !== null) tick(c.median, 'is-median', `Median ${c.median}`)
  const me = h('span', {
    class: 'f-insights-me',
    attrs: {title: `You: ${c.score}`},
  })
  me.style.left = pos(c.score)
  track.append(me)
  return h(
    'div',
    {class: 'f-insights-strip-wrap'},
    track,
    h(
      'div',
      {class: 'f-insights-legend muted', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-insights-key is-me', text: 'You'}),
      c.average !== null
        ? h('span', {class: 'f-insights-key is-avg', text: 'Average'})
        : null,
      c.median !== null
        ? h('span', {class: 'f-insights-key is-median', text: 'Median'})
        : null,
      h('span', {class: 'f-insights-legend-scale', text: '0 to 100 pts'}),
    ),
  )
}

function comparisonCard(
  c: InsightsComparison,
  postDay: number,
  ctx: FeatureCtx,
): HTMLElement {
  const who = dayPhrase(ctx.state(), postDay)
  const parts = [
    c.average !== null ? `Average ${c.average}` : null,
    c.median !== null ? `median ${c.median}` : null,
  ].filter((x): x is string => x !== null)
  const rankSub =
    c.tied > 0
      ? `tied with ${pluralLocale(c.tied, 'other')}`
      : `of ${num(c.players)}`
  return h(
    'section',
    {
      class: 'card f-insights-card',
      attrs: {'aria-labelledby': 'f-insights-cmp-title'},
    },
    h('h2', {
      class: 'card-sub',
      text: 'How you compare',
      attrs: {id: 'f-insights-cmp-title'},
    }),
    h('p', {class: 'f-insights-headline', text: headline(c, who)}),
    parts.length > 0
      ? h('p', {class: 'f-insights-subline', text: parts.join(' · ')})
      : null,
    c.players > 1 && c.beatPct !== null
      ? h(
          'div',
          {
            class: 'f-insights-pct',
            attrs: {
              role: 'meter',
              'aria-valuemin': '0',
              'aria-valuemax': '100',
              'aria-valuenow': String(c.beatPct),
              'aria-label': `You beat ${c.beatPct}% of other players`,
            },
          },
          (() => {
            const f = h('span', {class: 'f-insights-pct-fill'})
            f.style.width = `${c.beatPct}%`
            return f
          })(),
        )
      : null,
    h(
      'div',
      {class: 'f-insights-stats', attrs: {role: 'list'}},
      stat('Your score', num(c.score), 'pts'),
      stat('Rank', `#${num(c.rank)}`, rankSub),
      stat(
        'Average',
        c.average !== null ? String(c.average) : 'No data',
        c.average !== null ? 'pts' : undefined,
      ),
      stat(
        'Median',
        c.median !== null ? String(c.median) : 'No data',
        c.median !== null ? 'pts' : undefined,
      ),
    ),
    scoreStrip(c),
    h('p', {
      class: 'f-insights-note muted',
      text: `Based on ${pluralLocale(c.players, 'player')} who finished this board so far. Scores include hint and hard-mode adjustments.`,
    }),
  )
}

/** Stacked bar: #1 share, #2–3 shares, everything else. */
function consensusMeter(b: InsightsBoard): HTMLElement {
  const rest23 = Math.max(0, b.top3Share - b.topShare)
  const other = Math.max(0, 100 - b.top3Share)
  const seg = (cls: string, w: number): HTMLElement => {
    const s = h('span', {class: `f-insights-seg ${cls}`})
    s.style.width = `${w}%`
    return s
  }
  const label = `#1 took ${b.topShare}%, #2 and #3 took ${rest23}%, all other answers ${other}%`
  return h(
    'div',
    {class: 'f-insights-meter-wrap'},
    h(
      'div',
      {class: 'f-insights-meter', attrs: {role: 'img', 'aria-label': label}},
      seg('is-top', b.topShare),
      seg('is-next', rest23),
      seg('is-rest', other),
    ),
    h(
      'div',
      {class: 'f-insights-legend muted', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-insights-key is-top', text: `#1 ${b.topShare}%`}),
      h('span', {
        class: 'f-insights-key is-next',
        text: `#2 and #3 ${rest23}%`,
      }),
      h('span', {class: 'f-insights-key is-rest', text: `Others ${other}%`}),
    ),
  )
}

function tileLine(
  kind: 'Hardest' | 'Easiest',
  r: InsightsTileRate,
  finishers: number,
): HTMLElement {
  return h(
    'li',
    {class: `f-insights-tile is-${kind.toLowerCase()}`},
    h('span', {class: 'f-insights-tile-kind', text: kind}),
    h(
      'span',
      {class: 'f-insights-tile-main'},
      h('span', {class: 'f-insights-tile-rank', text: `#${r.rank}`}),
      h('span', {class: 'f-insights-tile-label', text: `“${r.label}”`}),
    ),
    h('span', {
      class: 'f-insights-tile-rate',
      text: `found by ${r.foundPct}% (${num(r.found)} of ${num(finishers)})`,
    }),
  )
}

function boardCard(b: InsightsBoard): HTMLElement {
  const text = INSIGHTS_CONSENSUS_TEXT[b.consensus]
  const top = b.topLabel
    ? `“${b.topLabel}” took ${b.topShare}% · top 3 together ${b.top3Share}%.`
    : null
  let tilesBlock: HTMLElement
  if (b.hardest && b.easiest) {
    tilesBlock = h(
      'ul',
      {class: 'f-insights-tiles'},
      tileLine('Hardest', b.hardest, b.finishers),
      tileLine('Easiest', b.easiest, b.finishers),
    )
  } else if (b.finishers < INSIGHTS_MIN_FINISHERS) {
    tilesBlock = h('p', {
      class: 'f-insights-note muted',
      text: `The hardest tile appears once ${INSIGHTS_MIN_FINISHERS} players have finished (${num(b.finishers)} so far).`,
    })
  } else {
    tilesBlock = h('p', {
      class: 'f-insights-note muted',
      text: `Every tile was found equally often by the ${num(b.finishers)} finishers.`,
    })
  }
  return h(
    'section',
    {
      class: 'card f-insights-card',
      attrs: {'aria-labelledby': 'f-insights-board-title'},
    },
    h(
      'div',
      {class: 'f-insights-head'},
      h('h2', {
        class: 'card-sub',
        text: 'Board insights',
        attrs: {id: 'f-insights-board-title'},
      }),
      b.seeded ? h('span', {class: 'badge', text: 'Seeded board'}) : null,
    ),
    h(
      'div',
      {class: 'f-insights-consensus'},
      h('span', {
        class: `f-insights-verdict is-${b.consensus}`,
        text: text.label,
      }),
      h('span', {class: 'f-insights-blurb', text: text.blurb}),
    ),
    consensusMeter(b),
    top ? h('p', {class: 'f-insights-top', text: top}) : null,
    h('p', {
      class: 'f-insights-total',
      text: b.seeded
        ? `Seeded board: shares come from ${pluralLocale(b.totalAnswers, 'example answer')}, not real players.`
        : `Built from ${pluralLocale(b.totalAnswers, 'answer')} across ${pluralLocale(b.tiles, 'tile')}.`,
    }),
    tilesBlock,
  )
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const p = current
  if (!p || (!p.comparison && !p.board)) {
    root.hidden = true
    return
  }
  root.hidden = false
  if (p.comparison) root.append(comparisonCard(p.comparison, p.postDay, ctx))
  if (p.board) root.append(boardCard(p.board))
  const btn = h('button', {
    class: 'btn btn-ghost f-insights-refresh',
    text: loading ? 'Updating…' : 'Update numbers',
    attrs: {type: 'button', 'aria-label': 'Update comparison numbers'},
    on: {click: () => void refresh(ctx)},
  })
  btn.disabled = loading
  root.append(
    h(
      'div',
      {class: 'f-insights-foot'},
      h('span', {
        class: 'muted f-insights-asof',
        text: `As of ${new Date(p.at).toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'})}`,
      }),
      btn,
    ),
  )
}

async function refresh(ctx: FeatureCtx): Promise<void> {
  if (loading) return
  loading = true
  render(ctx)
  const rsp = await ctx.get<InsightsPayload>(InsightsEndpoint.Summary)
  loading = false
  if (rsp.ok && isPayload(rsp.data)) {
    if (rsp.data.comparison || rsp.data.board) current = rsp.data
    render(ctx)
    ctx.toast('Numbers updated.')
  } else {
    render(ctx)
    ctx.toast(rsp.ok ? 'Couldn’t update the numbers.' : rsp.error.error)
  }
}

function accept(v: unknown, day: number, ctx: FeatureCtx): void {
  if (isPayload(v) && v.postDay === day) {
    current = v
  } else if (current && current.postDay !== day) {
    current = null
  }
  render(ctx)
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('div', {class: 'f-insights stack'})
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    if (!state.guess || state.guess.status === 'playing') {
      current = null
      render(ctx)
      return
    }
    accept(state.extras?.[ID], state.day, ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    if (rsp.state.status === 'playing') return
    const day = ctx.state()?.day
    if (day === undefined) return
    accept(rsp.extras?.[ID], day, ctx)
  },
})

// Feature "score-distribution": a results card (shown once the game is over) with an inline SVG
// histogram of every final score on this board in buckets of 10, your bucket highlighted, and a
// percentile line. The chart is decorative for assistive tech: a visually hidden table carries
// the same numbers. Server: src/server/features/score-distribution.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  bucketLabel,
  percentileText,
  type ScoreBucket,
  ScoreDistributionEndpoint,
  type ScoreDistributionRsp,
  type ScoreDistributionView,
} from '../../shared/features/score-distribution.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'score-distribution'
const SVG_NS = 'http://www.w3.org/2000/svg'

/** Chart geometry in viewBox units; the SVG scales to the card width. */
const W = 320
const H = 150
const PAD_TOP = 18
const PAD_BOTTOM = 22
const PAD_X = 4

let root: HTMLElement | null = null
let view: ScoreDistributionView | null = null
let busy = false
/** Animate bars only when fresh data arrives, not on every re-render. */
let animateNext = false

export function isView(v: unknown): v is ScoreDistributionView {
  if (!v || typeof v !== 'object') return false
  const x = v as ScoreDistributionView
  return (
    typeof x.total === 'number' &&
    typeof x.score === 'number' &&
    typeof x.bucket === 'number' &&
    Array.isArray(x.buckets) &&
    x.buckets.every(
      b =>
        !!b &&
        typeof b.min === 'number' &&
        typeof b.count === 'number' &&
        (b.max === null || typeof b.max === 'number'),
    )
  )
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
  text?: string,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  if (text !== undefined) el.textContent = text
  return el
}

/** Inline SVG bar chart (hidden from assistive tech; the table below carries the data). */
function chart(v: ScoreDistributionView): SVGSVGElement {
  const n = v.buckets.length
  const peak = Math.max(1, ...v.buckets.map(b => b.count))
  const slot = (W - PAD_X * 2) / n
  const barW = Math.max(2, slot * 0.78)
  const plotH = H - PAD_TOP - PAD_BOTTOM
  const root = svg('svg', {
    class: `f-score-distribution-chart${animateNext && !reduceMotion() ? ' f-score-distribution-animate' : ''}`,
    viewBox: `0 0 ${W} ${H}`,
    'aria-hidden': 'true',
    focusable: 'false',
  })
  root.append(
    svg('line', {
      class: 'f-score-distribution-axis',
      x1: PAD_X,
      x2: W - PAD_X,
      y1: H - PAD_BOTTOM + 0.5,
      y2: H - PAD_BOTTOM + 0.5,
    }),
  )
  // Label every other bucket on narrow axes so labels never collide at 360px.
  const labelEvery = n > 12 ? 4 : 2
  v.buckets.forEach((b, i) => {
    const mine = i === v.bucket
    const hBar = b.count > 0 ? Math.max(3, (b.count / peak) * plotH) : 0
    const x = PAD_X + i * slot + (slot - barW) / 2
    const y = H - PAD_BOTTOM - hBar
    const g = svg('g', {
      class: `f-score-distribution-col${mine ? ' is-mine' : ''}`,
    })
    g.append(
      svg('rect', {
        class: 'f-score-distribution-bar',
        x: x.toFixed(2),
        y: y.toFixed(2),
        width: barW.toFixed(2),
        height: hBar.toFixed(2),
        rx: 2,
        style: `--f-score-distribution-i:${i}`,
      }),
    )
    if (mine) {
      g.append(
        svg(
          'text',
          {
            class: 'f-score-distribution-you',
            x: (x + barW / 2).toFixed(2),
            y: Math.max(11, y - 5).toFixed(2),
            'text-anchor': 'middle',
          },
          'You',
        ),
      )
    }
    if (i % labelEvery === 0 || mine) {
      g.append(
        svg(
          'text',
          {
            class: 'f-score-distribution-tick',
            x: (x + barW / 2).toFixed(2),
            y: H - 6,
            'text-anchor': 'middle',
          },
          b.max === null ? `${b.min}+` : String(b.min),
        ),
      )
    }
    root.append(g)
  })
  return root
}

/** Screen-reader table with the same numbers as the chart. */
function table(v: ScoreDistributionView): HTMLTableElement {
  const row = (b: ScoreBucket, i: number) => {
    const mine = i === v.bucket
    return h(
      'tr',
      mine ? {attrs: {'aria-current': 'true'}} : undefined,
      h('th', {
        text: `${bucketLabel(b)} points${mine ? ' (your score)' : ''}`,
        attrs: {scope: 'row'},
      }),
      h('td', {text: String(b.count)}),
    )
  }
  return h(
    'table',
    {class: 'visually-hidden f-score-distribution-table'},
    h('caption', {
      text: `Final scores of ${plural(v.total, 'player', 'players')} on this board, in buckets of 10 points.`,
    }),
    h(
      'thead',
      undefined,
      h(
        'tr',
        undefined,
        h('th', {text: 'Score range', attrs: {scope: 'col'}}),
        h('th', {text: 'Players', attrs: {scope: 'col'}}),
      ),
    ),
    h('tbody', undefined, ...v.buckets.map(row)),
  )
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see how everyone scored.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('score-distribution: showLoginPrompt failed', err)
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
  const rsp = await ctx.get<ScoreDistributionRsp>(
    ScoreDistributionEndpoint.Today,
  )
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    render(ctx)
    return
  }
  const before = view?.total ?? 0
  if (isView(rsp.data.distribution)) {
    view = rsp.data.distribution
    animateNext = true
  }
  render(ctx)
  const added = (view?.total ?? 0) - before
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
  if (!s || !v || !over || v.postDay !== s.day || v.buckets.length === 0) {
    root.hidden = true
    animateNext = false
    return
  }
  const summary = h('p', {
    class: 'f-score-distribution-pct',
    text: percentileText(v),
    attrs: {id: 'f-score-distribution-pct', 'aria-live': 'polite'},
  })
  const refreshBtn = h('button', {
    class: 'btn btn-ghost f-score-distribution-refresh',
    text: busy ? 'Updating…' : 'Update',
    attrs: {
      type: 'button',
      'aria-label': 'Update the score distribution',
      ...(busy ? {'aria-disabled': 'true'} : {}),
    },
    on: {click: () => void refresh(ctx)},
  })
  root.append(
    h(
      'div',
      {class: 'f-score-distribution-head'},
      h('h2', {class: 'card-title', text: 'How everyone scored'}),
      refreshBtn,
    ),
    h('p', {
      class: 'muted f-score-distribution-sub',
      text: `${plural(v.total, 'player', 'players')} finished · average ${v.average} · median ${v.median} · you ${v.score}`,
    }),
    h(
      'figure',
      {
        class: 'f-score-distribution-figure',
        attrs: {'aria-describedby': 'f-score-distribution-pct'},
      },
      chart(v),
      table(v),
    ),
    summary,
  )
  root.hidden = false
  animateNext = false
  if (hadFocus) root.querySelector<HTMLButtonElement>('button')?.focus()
}

function take(v: unknown, ctx: FeatureCtx): boolean {
  if (!isView(v)) return false
  const day = ctx.state()?.day
  if (day !== undefined && v.postDay !== day) return false
  animateNext = !view || view.total !== v.total || view.score !== v.score
  view = v
  return true
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-score-distribution',
      attrs: {'aria-label': 'Score distribution'},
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

// Feature "guess-efficiency": a "✦ More" hub panel with three 30-day trend lines (hit rate,
// guesses per answer found, strikes used), each with its window average and direction, plus a
// table of the same numbers. Lifetime totals stay in the stats panel.
// Server: src/server/features/guess-efficiency.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  type EfficiencyMetric,
  type EfficiencyPoint,
  GUESS_EFFICIENCY_ID,
  GuessEfficiencyEndpoint,
  type GuessEfficiencyRsp,
  TREND_DAYS,
  TREND_MIN_GAMES,
} from '../../shared/features/guess-efficiency.ts'
import {h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import type {FeatureCtx} from './registry.ts'

const ID = GUESS_EFFICIENCY_ID
const SVG = 'http://www.w3.org/2000/svg'
const W = 300
const H = 64
const PAD = 6

type Series = {
  key: 'hitRate' | 'guessesPerFind' | 'strikes'
  label: string
  unit: (v: number) => string
  /** Fixed y range so the line reads the same from week to week. */
  range: (pts: readonly number[]) => [number, number]
}

const SERIES: Series[] = [
  {
    key: 'hitRate',
    label: 'Hit rate',
    unit: v => `${Math.round(v)}%`,
    range: () => [0, 100],
  },
  {
    key: 'guessesPerFind',
    label: 'Guesses per answer found',
    unit: v => v.toFixed(1),
    range: pts => [1, Math.max(2, ...pts)],
  },
  {
    key: 'strikes',
    label: 'Strikes used',
    unit: v => (Number.isInteger(v) ? String(v) : v.toFixed(1)),
    range: pts => [0, Math.max(3, ...pts)],
  },
]

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

/** Words for a direction, with "better" meaning the metric improved. */
export function directionText(m: EfficiencyMetric): string {
  if (m.direction === null) {
    return `Play ${TREND_MIN_GAMES} games for a trend`
  }
  return m.direction === 'better'
    ? 'Improving'
    : m.direction === 'worse'
      ? 'Slipping'
      : 'Steady'
}

function sparkline(
  s: Series,
  points: readonly EfficiencyPoint[],
  firstDay: number,
  lastDay: number,
): SVGSVGElement {
  const vals = points
    .map(p => ({day: p.day, v: p[s.key]}))
    .filter((p): p is {day: number; v: number} => p.v !== null)
  const [lo, hi] = s.range(vals.map(p => p.v))
  const span = Math.max(1, lastDay - firstDay)
  const x = (day: number) => PAD + ((day - firstDay) / span) * (W - 2 * PAD)
  const y = (v: number) =>
    H -
    PAD -
    ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo || 1)) * (H - 2 * PAD)
  const root = svg('svg', {
    viewBox: `0 0 ${W} ${H}`,
    class: 'f-guess-efficiency-svg',
    role: 'img',
  })
  root.append(
    svg('line', {
      x1: PAD,
      x2: W - PAD,
      y1: H - PAD,
      y2: H - PAD,
      class: 'f-guess-efficiency-base',
    }),
  )
  if (vals.length > 1) {
    root.append(
      svg('polyline', {
        points: vals.map(p => `${x(p.day)},${y(p.v)}`).join(' '),
        class: 'f-guess-efficiency-line',
        fill: 'none',
      }),
    )
  }
  for (const p of vals) {
    const dot = svg('circle', {
      cx: x(p.day),
      cy: y(p.v),
      r: 4,
      class: 'f-guess-efficiency-dot',
    })
    const tip = svg('title', {})
    tip.textContent = `Day ${p.day}: ${s.unit(p.v)}`
    dot.append(tip)
    root.append(dot)
  }
  return root
}

function metricBlock(
  s: Series,
  m: EfficiencyMetric,
  rsp: Extract<GuessEfficiencyRsp, {signedIn: true}>,
): HTMLElement {
  const avg = m.avg === null ? 'no data' : s.unit(m.avg)
  const dir = directionText(m)
  const chart = sparkline(s, rsp.points, rsp.firstDay, rsp.currentDay)
  chart.setAttribute(
    'aria-label',
    `${s.label} over the last ${TREND_DAYS} game days. Average ${avg}. ${dir}.`,
  )
  return h(
    'section',
    {class: 'f-guess-efficiency-metric'},
    h(
      'div',
      {class: 'f-guess-efficiency-head'},
      h('h3', {class: 'f-guess-efficiency-h', text: s.label}),
      h('span', {
        class: `f-guess-efficiency-dir is-${m.direction ?? 'none'}`,
        text: dir,
      }),
    ),
    chart as unknown as HTMLElement,
    h('p', {
      class: 'muted f-guess-efficiency-avg',
      text: `${TREND_DAYS}-day average: ${avg}`,
    }),
  )
}

function table(
  rsp: Extract<GuessEfficiencyRsp, {signedIn: true}>,
): HTMLElement {
  const head = h(
    'tr',
    {},
    h('th', {text: 'Day', attrs: {scope: 'col'}}),
    ...SERIES.map(s => h('th', {text: s.label, attrs: {scope: 'col'}})),
  )
  const rows = rsp.points.map(p =>
    h(
      'tr',
      {},
      h('th', {text: String(p.day), attrs: {scope: 'row'}}),
      ...SERIES.map(s => {
        const v = p[s.key]
        return h('td', {text: v === null ? '-' : s.unit(v)})
      }),
    ),
  )
  return h(
    'details',
    {class: 'f-guess-efficiency-details'},
    h('summary', {text: 'Show the numbers'}),
    h(
      'table',
      {class: 'f-guess-efficiency-table'},
      h('thead', {}, head),
      h('tbody', {}, ...rows),
    ),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<GuessEfficiencyRsp>(GuessEfficiencyEndpoint.Trend)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  const d = rsp.data
  if (!d.signedIn) {
    ctx.toast('Log in to track your guessing.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('guess-efficiency: showLoginPrompt failed', err)
    }
    return
  }
  const body = h(
    'div',
    {class: 'stack f-guess-efficiency-panel'},
    h('p', {
      class: 'muted',
      text:
        d.points.length === 0
          ? `No finished games in the last ${TREND_DAYS} game days yet.`
          : `${d.points.length} game${d.points.length === 1 ? '' : 's'} from day ${d.firstDay} to day ${d.currentDay}. Lifetime totals are in Stats.`,
    }),
    ...(d.points.length === 0
      ? []
      : [
          metricBlock(SERIES[0] as Series, d.hitRate, d),
          metricBlock(SERIES[1] as Series, d.guessesPerFind, d),
          metricBlock(SERIES[2] as Series, d.strikes, d),
          table(d),
        ]),
  )
  ctx.openModal('📈 Guess efficiency', body)
}

registerHubItem({
  id: ID,
  icon: '📈',
  label: 'Guess efficiency',
  category: 'stats',
  description: `Your ${TREND_DAYS}-day guessing trend`,
  open: ctx => void openPanel(ctx),
})

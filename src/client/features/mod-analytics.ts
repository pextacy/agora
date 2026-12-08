// Feature "mod-analytics": a moderators-only hub tile opening an analytics panel for the last
// 7/14/30 game days: daily players (finishers), answers submitted, average score, win rate and
// day-over-day retention, each as an inline SVG line chart, plus a data table and a "Copy CSV"
// button. Server: src/server/features/mod-analytics.ts (re-checks moderator rights on every call).
import {showLoginPrompt} from '@devvit/web/client'
import {
  ANALYTICS_WINDOWS,
  analyticsCsv,
  chartGeometry,
  type DayStat,
  isModAnalyticsExtras,
  MOD_ANALYTICS_ID,
  ModAnalyticsEndpoint,
  type ModAnalyticsRsp,
} from '../../shared/features/mod-analytics.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = MOD_ANALYTICS_ID
const C = 'f-mod-analytics'
const SVG = 'http://www.w3.org/2000/svg'
const CHART_W = 320
const CHART_H = 96

let isMod = false
let windowDays = 30 as number
let last: ModAnalyticsRsp | null = null

function fmt(v: number | null, suffix = ''): string {
  return v === null ? 'No data' : `${v.toLocaleString('en-US')}${suffix}`
}

function dayLabel(d: DayStat): string {
  return d.date ? `${d.date.slice(5)} (day ${d.day})` : `Day ${d.day}`
}

type Metric = {
  key: string
  label: string
  suffix: string
  value: (d: DayStat) => number | null
  total: (r: ModAnalyticsRsp) => number | null
  minMax: number
}

const METRICS: Metric[] = [
  {
    key: 'players',
    label: 'Daily players',
    suffix: '',
    value: d => d.finishers,
    total: r => r.totals.finishers,
    minMax: 1,
  },
  {
    key: 'answers',
    label: 'Answers submitted',
    suffix: '',
    value: d => d.answers,
    total: r => r.totals.answers,
    minMax: 1,
  },
  {
    key: 'score',
    label: 'Average score',
    suffix: '',
    value: d => d.avgScore,
    total: r => r.totals.avgScore,
    minMax: 1,
  },
  {
    key: 'win',
    label: 'Win rate',
    suffix: '%',
    value: d => d.winRate,
    total: r => r.totals.winRate,
    minMax: 100,
  },
  {
    key: 'retention',
    label: 'Retention (played yesterday and today)',
    suffix: '%',
    value: d => d.retentionRate,
    total: r => r.totals.retentionRate,
    minMax: 100,
  },
]

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  return el
}

function chart(metric: Metric, rsp: ModAnalyticsRsp): HTMLElement {
  const values = rsp.days.map(metric.value)
  const geo = chartGeometry(values, CHART_W, CHART_H, 6, metric.minMax)
  const defined = values.filter((v): v is number => v !== null)
  const latest = defined.length > 0 ? defined[defined.length - 1] : null
  const first = rsp.days[0]
  const end = rsp.days[rsp.days.length - 1]
  const summary = `${metric.label}: ${
    defined.length === 0
      ? 'no data yet'
      : `latest ${fmt(latest ?? null, metric.suffix)}, peak ${fmt(Math.max(...defined), metric.suffix)}, window ${fmt(metric.total(rsp), metric.suffix)}`
  }.`
  const svg = svgEl('svg', {
    viewBox: `0 0 ${CHART_W} ${CHART_H}`,
    preserveAspectRatio: 'none',
    class: `${C}-svg`,
    role: 'img',
    'aria-label': summary,
  })
  svg.append(
    svgEl('line', {
      x1: '6',
      x2: String(CHART_W - 6),
      y1: String(CHART_H - 6),
      y2: String(CHART_H - 6),
      class: `${C}-axis`,
    }),
  )
  if (geo.path) {
    const path = svgEl('path', {d: geo.path, class: `${C}-line`})
    if (!reduceMotion()) path.classList.add(`${C}-draw`)
    svg.append(path)
  }
  geo.points.forEach((p, i) => {
    if (!p) return
    const dot = svgEl('circle', {
      cx: String(p.x),
      cy: String(p.y),
      r: '2.5',
      class: `${C}-dot`,
    })
    const d = rsp.days[i]
    if (d) {
      const t = svgEl('title', {})
      t.textContent = `${dayLabel(d)}: ${fmt(p.value, metric.suffix)}`
      dot.append(t)
    }
    svg.append(dot)
  })
  return h(
    'figure',
    {class: `${C}-chart`},
    h(
      'figcaption',
      {class: `${C}-caption`},
      h('span', {class: `${C}-label`, text: metric.label}),
      h('span', {
        class: `${C}-value`,
        text: fmt(latest ?? null, metric.suffix),
        attrs: {title: 'Latest day'},
      }),
    ),
    svg,
    h(
      'div',
      {class: `${C}-range muted`, attrs: {'aria-hidden': 'true'}},
      h('span', {text: first ? dayLabel(first) : ''}),
      h('span', {text: `max ${fmt(geo.max, metric.suffix)}`}),
      h('span', {text: end ? dayLabel(end) : ''}),
    ),
  )
}

function table(rsp: ModAnalyticsRsp): HTMLElement {
  const head = h(
    'tr',
    {},
    ...['Day', 'Players', 'Answers', 'Avg', 'Win %', 'Ret. %'].map(t =>
      h('th', {text: t, attrs: {scope: 'col'}}),
    ),
  )
  const rows = [...rsp.days]
    .reverse()
    .map(d =>
      h(
        'tr',
        {},
        h('th', {text: dayLabel(d), attrs: {scope: 'row'}}),
        h('td', {text: fmt(d.finishers)}),
        h('td', {text: fmt(d.answers)}),
        h('td', {text: fmt(d.avgScore)}),
        h('td', {text: fmt(d.winRate)}),
        h('td', {text: fmt(d.retentionRate)}),
      ),
    )
  return h(
    'details',
    {class: `${C}-details`},
    h('summary', {text: 'Daily table'}),
    h(
      'div',
      {
        class: `${C}-table-wrap`,
        attrs: {
          tabindex: '0',
          role: 'region',
          'aria-label': 'Daily analytics table',
        },
      },
      h(
        'table',
        {class: `${C}-table`},
        h('thead', {}, head),
        h('tbody', {}, ...rows),
      ),
    ),
  )
}

async function copyCsv(ctx: FeatureCtx, body: HTMLElement): Promise<void> {
  if (!last) return
  const csv = analyticsCsv(last.days)
  try {
    await navigator.clipboard.writeText(csv)
    ctx.toast('CSV copied.')
    return
  } catch {
    // Clipboard blocked in this web view: show the CSV selected so it can be copied by hand.
  }
  body.querySelector(`.${C}-csv`)?.remove()
  const area = h('textarea', {
    class: `${C}-csv`,
    attrs: {readonly: '', rows: '6', 'aria-label': 'Analytics CSV'},
  })
  area.value = csv
  body.append(area)
  area.focus()
  area.select()
  ctx.toast('Copy the selected CSV.')
}

function render(ctx: FeatureCtx, body: HTMLElement, rsp: ModAnalyticsRsp) {
  clear(body)
  const t = rsp.totals
  const picker = h(
    'div',
    {class: `${C}-windows`, attrs: {role: 'group', 'aria-label': 'Window'}},
    ...ANALYTICS_WINDOWS.map(n =>
      h('button', {
        class: `btn btn-ghost ${C}-window`,
        text: `${n} days`,
        attrs: {type: 'button', 'aria-pressed': String(n === rsp.window)},
        on: {
          click: () => {
            if (n === rsp.window) return
            windowDays = n
            void load(ctx, body)
          },
        },
      }),
    ),
  )
  const kpis = h(
    'dl',
    {class: `${C}-kpis`},
    ...[
      ['Players', fmt(t.finishers)],
      ['Answers', fmt(t.answers)],
      ['Avg score', fmt(t.avgScore)],
      ['Win rate', fmt(t.winRate, '%')],
      ['Retention', fmt(t.retentionRate, '%')],
      ['Active days', `${t.activeDays}/${rsp.days.length}`],
    ].map(([k, v]) =>
      h(
        'div',
        {class: `${C}-kpi`},
        h('dt', {class: 'muted', text: k}),
        h('dd', {text: v}),
      ),
    ),
  )
  const actions = h(
    'div',
    {class: `${C}-actions`},
    h('button', {
      class: 'btn btn-primary',
      text: 'Copy CSV',
      attrs: {type: 'button'},
      on: {click: () => void copyCsv(ctx, body)},
    }),
    h('button', {
      class: 'btn btn-ghost',
      text: 'Refresh',
      attrs: {type: 'button'},
      on: {click: () => void load(ctx, body)},
    }),
  )
  const note = h('p', {
    class: `${C}-note muted`,
    text: `Game days ${rsp.days[0]?.day ?? rsp.currentDay} to ${rsp.currentDay}. Players are people who finished that day’s board. Data is collected from when this panel was installed.`,
  })
  body.append(
    picker,
    kpis,
    h('div', {class: `${C}-charts`}, ...METRICS.map(m => chart(m, rsp))),
    table(rsp),
    actions,
    note,
  )
}

async function load(ctx: FeatureCtx, body: HTMLElement): Promise<void> {
  body.setAttribute('aria-busy', 'true')
  const status = body.querySelector(`.${C}-status`)
  if (status) status.textContent = 'Loading…'
  const res = await ctx.get<ModAnalyticsRsp>(
    `${ModAnalyticsEndpoint.Summary}?days=${windowDays}`,
  )
  body.removeAttribute('aria-busy')
  if (!res.ok) {
    if (res.error.code === 'login_required') showLoginPrompt()
    ctx.toast(res.error.error)
    clear(body)
    body.append(
      h('p', {
        class: `${C}-status muted`,
        text: res.error.error,
        attrs: {role: 'status'},
      }),
    )
    return
  }
  last = res.data
  render(ctx, body, res.data)
  const live = h('p', {
    class: 'visually-hidden',
    text: `Analytics for ${res.data.window} days loaded.`,
    attrs: {role: 'status'},
  })
  body.append(live)
}

function open(ctx: FeatureCtx): void {
  const s = ctx.state()
  if (!s) return
  if (!s.username) {
    ctx.toast('Log in as a moderator to see analytics.')
    showLoginPrompt()
    return
  }
  const body = h(
    'div',
    {class: C, attrs: {'aria-live': 'polite'}},
    h('p', {
      class: `${C}-status muted`,
      text: 'Loading…',
      attrs: {role: 'status'},
    }),
  )
  ctx.openModal('Analytics', body, {wide: true})
  void load(ctx, body)
}

registerHubItem({
  id: ID,
  category: 'mod',
  icon: '📈',
  label: 'Analytics',
  description: 'Mods: players, scores and retention',
  visible: () => isMod,
  open,
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const x = ctx.extras<unknown>(ID)
    isMod = isModAnalyticsExtras(x) && x.isMod
  },
})

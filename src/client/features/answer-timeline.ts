// Feature "answer-timeline": after the player answered, a card under the ask card with a small
// inline SVG bar chart "Answers over the day" (submissions per hour, busiest hour highlighted),
// and a hub panel with the timelines of earlier days. Server: src/server/features/answer-timeline.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  AnswerTimelineEndpoint,
  type AnswerTimelineExtras,
  type AnswerTimelineHistoryRsp,
  answersText,
  HOUR_MS,
  type TimelineHistoryItem,
  type TimelineView,
} from '../../shared/features/answer-timeline.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'answer-timeline'
const SVG_NS = 'http://www.w3.org/2000/svg'
/** Chart geometry in SVG user units (scaled to the card width). */
const BAR_W = 10
const BAR_GAP = 2
const CHART_H = 60

let card: HTMLElement | null = null
let data: TimelineView | null = null
/** Day whose data was last animated (bars grow once per fresh timeline). */
let animatedFor: string | null = null
let loadingToday = false
let chartSeq = 0

function isView(v: unknown): v is TimelineView {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<TimelineView>
  return (
    typeof x.day === 'number' &&
    typeof x.start === 'number' &&
    typeof x.total === 'number' &&
    typeof x.open === 'boolean' &&
    (x.peak === null || typeof x.peak === 'number') &&
    Array.isArray(x.hours) &&
    x.hours.length > 0 &&
    x.hours.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)
  )
}

function isHistory(v: unknown): v is AnswerTimelineHistoryRsp {
  return (
    !!v &&
    typeof v === 'object' &&
    Array.isArray((v as AnswerTimelineHistoryRsp).days) &&
    (v as AnswerTimelineHistoryRsp).days.every(
      d => isView(d) && typeof (d as TimelineHistoryItem).prompt === 'string',
    )
  )
}

/** Local clock hour, e.g. "9 PM" or "21:00" depending on the locale. */
function clock(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString('en-US', {hour: 'numeric'})
  } catch {
    return `${new Date(ms).getHours()}:00`
  }
}

function hourRange(v: TimelineView, i: number): string {
  const from = v.start + i * HOUR_MS
  return `${clock(from)}–${clock(from + HOUR_MS)}`
}

function peakText(v: TimelineView): string {
  if (v.peak === null) return 'No answers yet.'
  const n = v.hours[v.peak] ?? 0
  return `Peak hour: ${hourRange(v, v.peak)} (${answersText(n)})`
}

function summary(v: TimelineView): string {
  const base = `${answersText(v.total)} over ${v.hours.length} hours.`
  return `${base} ${peakText(v)}${v.open ? ' Still collecting answers.' : ''}`
}

function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v))
  return el
}

/** Bar chart of hourly submissions with the peak hour highlighted and hour ticks below. */
function chart(
  v: TimelineView,
  opts: {animate: boolean; compact?: boolean},
): HTMLElement {
  const n = v.hours.length
  const max = Math.max(1, ...v.hours)
  const width = n * (BAR_W + BAR_GAP) - BAR_GAP
  const now = Date.now()
  const id = `f-answer-timeline-sum-${++chartSeq}`
  const root = svg('svg', {
    class: `f-answer-timeline-svg${opts.animate ? ' is-animated' : ''}`,
    viewBox: `0 0 ${width} ${CHART_H}`,
    preserveAspectRatio: 'none',
    role: 'img',
    'aria-labelledby': id,
    focusable: 'false',
  })
  const title = svg('title', {id})
  title.textContent = `Answers over the day. ${summary(v)}`
  root.append(title)
  root.append(
    svg('line', {
      class: 'f-answer-timeline-base',
      x1: 0,
      x2: width,
      y1: CHART_H - 0.5,
      y2: CHART_H - 0.5,
    }),
  )
  v.hours.forEach((count, i) => {
    const future = v.open && v.start + i * HOUR_MS > now
    const hgt = count > 0 ? Math.max(2, (count / max) * (CHART_H - 2)) : 0
    const x = i * (BAR_W + BAR_GAP)
    if (hgt === 0) {
      root.append(
        svg('rect', {
          class: `f-answer-timeline-empty${future ? ' is-future' : ''}`,
          x,
          y: CHART_H - 2,
          width: BAR_W,
          height: 2,
        }),
      )
      return
    }
    const bar = svg('rect', {
      class: `f-answer-timeline-bar${i === v.peak ? ' is-peak' : ''}`,
      x,
      y: CHART_H - hgt,
      width: BAR_W,
      height: hgt,
      rx: 1.5,
    })
    if (opts.animate) bar.style.animationDelay = `${Math.min(i * 18, 500)}ms`
    const tip = svg('title', {})
    tip.textContent = `${hourRange(v, i)}: ${answersText(count)}`
    bar.append(tip)
    root.append(bar)
  })
  const ticks = h('div', {
    class: 'f-answer-timeline-ticks',
    attrs: {'aria-hidden': 'true'},
  })
  const step = n <= 12 ? 3 : 6
  for (let i = 0; i < n; i += step) {
    const t = h('span', {
      class: 'f-answer-timeline-tick',
      text: clock(v.start + i * HOUR_MS),
    })
    t.style.left = `${(i / n) * 100}%`
    ticks.append(t)
  }
  // Screen readers get the numbers as a list (only non-empty hours, to keep it short).
  const list = h(
    'ul',
    {class: 'visually-hidden'},
    ...v.hours.flatMap((c, i) =>
      c > 0
        ? [
            h('li', {
              text: `${hourRange(v, i)}: ${answersText(c)}${i === v.peak ? ' (peak)' : ''}`,
            }),
          ]
        : [],
    ),
  )
  return h(
    'figure',
    {class: `f-answer-timeline-figure${opts.compact ? ' is-compact' : ''}`},
    h('div', {class: 'f-answer-timeline-plot'}, root as unknown as Node),
    ticks,
    list,
  )
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  clear(card)
  const s = ctx.state()
  const v = data
  if (!s || !v || !s.ask.myAnswer || v.day !== s.ask.day || v.total === 0) {
    card.hidden = true
    return
  }
  const key = `${v.day}:${v.total}`
  const animate = !reduceMotion() && animatedFor !== key
  animatedFor = key
  card.append(
    h(
      'div',
      {class: 'f-answer-timeline-head'},
      h('h2', {class: 'card-title', text: 'Answers over the day'}),
      h('span', {
        class: 'badge f-answer-timeline-total',
        text: answersText(v.total),
      }),
    ),
    chart(v, {animate}),
    h('p', {class: 'f-answer-timeline-peak', text: peakText(v)}),
    v.open
      ? h('p', {
          class: 'muted f-answer-timeline-note',
          text: 'Still collecting answers. Check back later.',
        })
      : '',
  )
  card.hidden = false
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see answer timelines.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('answer-timeline: showLoginPrompt failed', err)
  }
}

async function loadToday(ctx: FeatureCtx): Promise<void> {
  if (loadingToday) return
  loadingToday = true
  try {
    const rsp = await ctx.get<AnswerTimelineExtras>(
      AnswerTimelineEndpoint.Today,
    )
    if (rsp.ok && isView(rsp.data)) {
      data = rsp.data
      renderCard(ctx)
    }
  } finally {
    loadingToday = false
  }
}

function dayItem(d: TimelineHistoryItem): HTMLElement {
  const headId = `f-answer-timeline-day-${d.day}`
  return h(
    'li',
    {class: 'f-answer-timeline-day', attrs: {'aria-labelledby': headId}},
    h(
      'h3',
      {class: 'f-answer-timeline-day-head', attrs: {id: headId}},
      h('span', {class: 'f-answer-timeline-day-num', text: `Day ${d.day}`}),
      d.prompt
        ? h('span', {class: 'f-answer-timeline-prompt', text: d.prompt})
        : null,
    ),
    chart(d, {animate: false, compact: true}),
    h('p', {
      class: 'muted f-answer-timeline-peak',
      text: `${answersText(d.total)} · ${peakText(d)}`,
    }),
  )
}

function openPanel(ctx: FeatureCtx): void {
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  const status = h('p', {
    class: 'muted f-answer-timeline-status',
    text: 'Loading timelines…',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const body = h(
    'div',
    {class: 'stack f-answer-timeline-panel'},
    h('p', {
      class: 'muted',
      text: 'When people sent in their answers on earlier days, hour by hour (your local time).',
    }),
    status,
  )
  ctx.openModal('Answer timelines', body, {wide: true})
  void (async () => {
    const rsp = await ctx.get<AnswerTimelineHistoryRsp>(
      `${AnswerTimelineEndpoint.History}?limit=14`,
    )
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      status.textContent = rsp.error.error
      return
    }
    if (!isHistory(rsp.data)) {
      status.textContent = 'Couldn’t read the timelines.'
      return
    }
    const days = rsp.data.days
    if (days.length === 0) {
      status.textContent = 'No earlier days yet. Check back tomorrow.'
      return
    }
    status.textContent = `${days.length} earlier ${days.length === 1 ? 'day' : 'days'}.`
    status.classList.add('visually-hidden')
    body.append(
      h('ol', {class: 'f-answer-timeline-days'}, ...days.map(dayItem)),
    )
  })()
}

registerHubItem({
  id: ID,
  category: 'stats',
  icon: '📈',
  label: 'Answer timelines',
  description: 'When answers came in, hour by hour',
  open: openPanel,
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: 'card stack f-answer-timeline',
      attrs: {'aria-label': 'Answers over the day'},
    })
    card.hidden = true
    ctx.slots.askExtra.append(card)
  },
  onState(state: StateRsp, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isView(v)) data = v
    else if (!state.ask.myAnswer || data?.day !== state.ask.day) data = null
    renderCard(ctx)
  },
  onAnswer(_rsp, ctx) {
    void loadToday(ctx)
  },
})

// Feature "community-milestones": a dismissible celebration banner in the header slot for a
// milestone the subreddit reached in the last 24 hours, a toast when your own finished game
// crossed one, and a hub panel listing every milestone reached plus progress bars to the next
// targets. Server: src/server/features/community-milestones.ts.
import {
  type CommunityMilestonesDismissReq,
  type CommunityMilestonesDismissRsp,
  CommunityMilestonesEndpoint,
  type CommunityMilestonesExtras,
  type CommunityMilestonesFinishExtras,
  type CommunityMilestonesOverviewRsp,
  describeMilestone,
  formatCount,
  isMetric,
  METRIC_INFO,
  type MetricView,
  type MilestoneView,
} from '../../shared/features/community-milestones.ts'
import {announce, clear, h} from '../dom.ts'
import {getPrefs, reduceMotion, setPrefs} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'community-milestones'
/** Prefs key: milestone ids dismissed on this device (works logged out too). */
const PREF_KEY = 'communityMilestonesDismissed'
const PREF_MAX = 40

let banner: HTMLElement | null = null
let current: MilestoneView | null = null
let busy = false

function subName(ctx: FeatureCtx): string {
  const s = ctx.state()?.subreddit
  return s ? `r/${s}` : 'This community'
}

function localDismissed(): string[] {
  const v = getPrefs()[PREF_KEY]
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string')
    : []
}

function rememberDismissed(id: string): void {
  const list = localDismissed().filter(x => x !== id)
  list.push(id)
  setPrefs({[PREF_KEY]: list.slice(-PREF_MAX)})
}

function isMilestone(v: unknown): v is MilestoneView {
  if (!v || typeof v !== 'object') return false
  const m = v as MilestoneView
  return (
    typeof m.id === 'string' &&
    isMetric(m.metric) &&
    typeof m.threshold === 'number' &&
    typeof m.day === 'number' &&
    typeof m.at === 'number'
  )
}

function readBanner(v: unknown): MilestoneView | null {
  if (!v || typeof v !== 'object') return null
  const b = (v as CommunityMilestonesExtras).banner
  return isMilestone(b) ? b : null
}

function headline(ctx: FeatureCtx, m: MilestoneView): string {
  return `${subName(ctx)} reached ${describeMilestone(m.metric, m.threshold)}.`
}

// ------------------------------------------------------------------ banner

async function dismiss(ctx: FeatureCtx): Promise<void> {
  const m = current
  if (!m || busy) return
  rememberDismissed(m.id)
  current = null
  const hadFocus = !!banner?.contains(document.activeElement)
  renderBanner(ctx)
  if (hadFocus) announce('Milestone banner dismissed.')
  if (!ctx.state()?.username) return
  busy = true
  const body: CommunityMilestonesDismissReq = {id: m.id}
  const rsp = await ctx.post<CommunityMilestonesDismissRsp>(
    CommunityMilestonesEndpoint.Dismiss,
    body,
  )
  busy = false
  // Already hidden on this device; a failed sync only matters on other devices.
  if (!rsp.ok && rsp.error.code !== 'login_required') {
    console.warn('community-milestones: dismiss sync failed', rsp.error.error)
  }
}

function renderBanner(ctx: FeatureCtx): void {
  if (!banner) return
  clear(banner)
  const m = current
  if (!m || localDismissed().includes(m.id)) {
    banner.hidden = true
    return
  }
  banner.classList.toggle('f-community-milestones-animate', !reduceMotion())
  banner.append(
    h(
      'div',
      {class: 'f-community-milestones-banner-text'},
      h('strong', {text: headline(ctx, m)}),
      h('span', {
        class: 'muted',
        text: ` Reached on day ${m.day}. Thank you for playing.`,
      }),
    ),
    h(
      'div',
      {class: 'f-community-milestones-banner-actions'},
      h('button', {
        class: 'btn btn-ghost f-community-milestones-view',
        text: 'Milestones',
        attrs: {type: 'button'},
        on: {click: () => void openPanel(ctx)},
      }),
      h('button', {
        class: 'f-community-milestones-close',
        text: '✕',
        attrs: {
          type: 'button',
          'aria-label': 'Dismiss milestone banner',
          title: 'Dismiss',
        },
        on: {click: () => void dismiss(ctx)},
      }),
    ),
  )
  banner.hidden = false
}

// ------------------------------------------------------------------ hub panel

/** Bar fill; width set through CSSOM (inline style attributes may be blocked by CSP). */
function fill(pct: number): HTMLElement {
  const el = h('span', {class: 'f-community-milestones-fill'})
  el.style.width = `${Math.max(0, Math.min(100, pct))}%`
  return el
}

function metricRow(v: MetricView): HTMLElement {
  const info = METRIC_INFO[v.metric]
  const pct = Math.round(v.progress * 100)
  const goal =
    v.next === null
      ? 'Every milestone reached.'
      : `${formatCount(v.next - v.value)} to go to ${formatCount(v.next)}`
  const labelId = `f-community-milestones-m-${v.metric}`
  return h(
    'li',
    {class: 'f-community-milestones-metric'},
    h(
      'div',
      {class: 'f-community-milestones-metric-head'},
      h('span', {
        class: 'f-community-milestones-metric-label',
        text: info.label,
        attrs: {id: labelId},
      }),
      h('span', {
        class: 'f-community-milestones-metric-value',
        text: formatCount(v.value),
      }),
    ),
    h(
      'div',
      {
        class: 'f-community-milestones-bar',
        attrs: {
          role: 'progressbar',
          'aria-labelledby': labelId,
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(pct),
          'aria-valuetext': `${formatCount(v.value)} ${info.many}; ${goal}`,
        },
      },
      fill(pct),
    ),
    h('span', {class: 'f-community-milestones-goal muted', text: goal}),
  )
}

function reachedList(list: readonly MilestoneView[]): HTMLElement {
  if (list.length === 0) {
    return h('p', {
      class: 'muted',
      text: 'No milestones yet. The first one comes at 100, and every answer and game counts.',
    })
  }
  return h(
    'ol',
    {
      class: 'f-community-milestones-reached',
      attrs: {'aria-label': 'Milestones reached'},
    },
    ...list.map(m =>
      h(
        'li',
        {class: 'f-community-milestones-reached-item'},
        h('span', {
          class: 'f-community-milestones-reached-name',
          text: describeMilestone(m.metric, m.threshold),
        }),
        h('span', {
          class: 'f-community-milestones-day muted',
          text: `Day ${m.day}`,
        }),
      ),
    ),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const body = h(
    'div',
    {
      class: 'f-community-milestones-panel stack',
      attrs: {'aria-live': 'polite', 'aria-busy': 'true'},
    },
    h('p', {class: 'muted', text: 'Loading community milestones…'}),
  )
  ctx.openModal('Community milestones', body)
  const rsp = await ctx.get<CommunityMilestonesOverviewRsp>(
    CommunityMilestonesEndpoint.Overview,
  )
  clear(body)
  body.setAttribute('aria-busy', 'false')
  if (!rsp.ok) {
    body.append(
      h('p', {
        class: 'muted',
        text: rsp.error.error || 'Couldn’t load milestones.',
      }),
    )
    return
  }
  const data = rsp.data
  const sub = data.subreddit ? `r/${data.subreddit}` : 'this community'
  body.append(
    h('p', {
      class: 'muted f-community-milestones-intro',
      text: `Everything ${sub} has done together. Milestones at 100, 500, 1,000, 5,000, 10,000 and beyond.`,
    }),
    h('h3', {class: 'f-community-milestones-h', text: 'Next targets'}),
    h(
      'ul',
      {
        class: 'f-community-milestones-metrics',
        attrs: {'aria-label': 'Community counters'},
      },
      ...data.metrics.filter(v => isMetric(v.metric)).map(metricRow),
    ),
    h('h3', {
      class: 'f-community-milestones-h',
      text: `Reached (${data.reached.length})`,
    }),
    reachedList(data.reached.filter(isMilestone)),
  )
  if (data.banner && !localDismissed().includes(data.banner.id)) {
    current = data.banner
    renderBanner(ctx)
  }
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'community',
  icon: '🎉',
  label: 'Milestones',
  description: 'Community totals and goals',
  badge: () =>
    current && !localDismissed().includes(current.id) ? 'new' : null,
  open: ctx => void openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    banner = h('section', {
      class: 'f-community-milestones-banner',
      attrs: {role: 'status', 'aria-label': 'Community milestone'},
    })
    banner.hidden = true
    ctx.slots.header.append(banner)
  },
  onState(_state, ctx) {
    current = readBanner(ctx.extras<unknown>(ID))
    renderBanner(ctx)
  },
  onFinish(rsp, ctx) {
    const x = rsp.extras?.[ID] as CommunityMilestonesFinishExtras | undefined
    const crossed = Array.isArray(x?.crossed)
      ? x.crossed.filter(isMilestone)
      : []
    const top = crossed[crossed.length - 1]
    if (!top) return
    const msg = `Your game took ${subName(ctx)} to ${describeMilestone(top.metric, top.threshold)}.`
    ctx.toast(msg)
    announce(msg)
    current = top
    renderBanner(ctx)
  },
})

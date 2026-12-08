// Feature "weekly-goal": pick how many game days a week you want to play. A small card under the
// results shows this week's days (played, today, still open) against the goal; the "✦ More" hub
// opens a panel to set or clear the goal. Server: src/server/features/weekly-goal.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  GOAL_MAX,
  GOAL_MIN,
  progressText,
  WEEKLY_GOAL_ID,
  WeeklyGoalEndpoint,
  type WeeklyGoalFinish,
  type WeeklyGoalRsp,
  type WeeklyGoalView,
} from '../../shared/features/weekly-goal.ts'
import {announce, type Child, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = WEEKLY_GOAL_ID

let root: HTMLElement | null = null
let view: WeeklyGoalView | null = null
let saving = false

/** Appends the truthy children only. */
function appendAll(parent: HTMLElement, ...kids: Child[]): void {
  for (const k of kids) if (k) parent.append(k)
}

function isView(v: unknown): v is WeeklyGoalView {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as WeeklyGoalView).loggedIn === 'boolean' &&
    !!(v as WeeklyGoalView).week &&
    Array.isArray((v as WeeklyGoalView).week.played)
  )
}

function isFinish(v: unknown): v is WeeklyGoalFinish {
  return (
    !!v &&
    typeof v === 'object' &&
    isView((v as WeeklyGoalFinish).view) &&
    typeof (v as WeeklyGoalFinish).reachedNow === 'boolean'
  )
}

/** One-line summary used for the card, the hub badge's label and screen readers. */
export function summaryText(v: WeeklyGoalView): string {
  if (v.target === null) return 'No weekly goal set.'
  const base = `${progressText(v.week.played.length, v.target)}.`
  if (v.met) return `${base} Goal met.`
  if (v.outOfReach) return `${base} Out of reach this week.`
  const need = v.target - v.week.played.length
  return `${base} ${need} more to go, ${v.week.daysLeft} day${v.week.daysLeft === 1 ? '' : 's'} left.`
}

function dots(v: WeeklyGoalView): HTMLElement {
  const items: HTMLElement[] = []
  const played = new Set(v.week.played)
  for (let d = v.week.firstDay; d <= v.week.lastDay; d++) {
    const state = played.has(d)
      ? 'played'
      : d === v.currentDay
        ? 'today'
        : d < v.currentDay
          ? 'missed'
          : 'open'
    const said =
      state === 'played'
        ? 'played'
        : state === 'today'
          ? 'today, not played yet'
          : state === 'missed'
            ? 'not played'
            : 'still to come'
    items.push(
      h('li', {
        class: `f-weekly-goal-dot is-${state}`,
        attrs: {'aria-label': `Day ${d}: ${said}`, title: `Day ${d}`},
      }),
    )
  }
  return h(
    'ol',
    {
      class: 'f-weekly-goal-dots',
      attrs: {
        'aria-label': `This week, days ${v.week.firstDay} to ${v.week.lastDay}`,
      },
    },
    ...items,
  )
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  const v = view
  if (!s || !v?.loggedIn || !s.guess || s.guess.status === 'playing') {
    root.hidden = true
    return
  }
  root.append(
    h(
      'div',
      {class: 'f-weekly-goal-head'},
      h('h2', {class: 'card-title', text: 'Weekly goal'}),
      v.weekRun > 1
        ? h('span', {
            class: 'badge f-weekly-goal-run',
            text: `${v.weekRun} weeks in a row`,
          })
        : null,
    ),
  )
  if (v.target === null) {
    root.append(
      h('p', {
        class: 'muted f-weekly-goal-help',
        text: 'Choose how many days a week you want to play.',
      }),
      h(
        'div',
        {class: 'row'},
        h('button', {
          class: 'btn btn-ghost',
          text: 'Set a goal',
          attrs: {type: 'button'},
          on: {click: () => openPanel(ctx)},
        }),
      ),
    )
  } else {
    root.append(
      dots(v),
      h('p', {
        class: `f-weekly-goal-line${v.met ? ' is-met' : ''}`,
        text: summaryText(v),
      }),
    )
  }
  root.hidden = false
}

async function save(
  ctx: FeatureCtx,
  target: number | null,
  after: () => void,
): Promise<void> {
  if (saving) return
  saving = true
  const rsp = await ctx.post<WeeklyGoalRsp>(WeeklyGoalEndpoint.Set, {target})
  saving = false
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  view = rsp.data
  render(ctx)
  const msg =
    target === null
      ? 'Weekly goal cleared.'
      : `Goal set: ${target} day${target === 1 ? '' : 's'} a week.`
  ctx.toast(msg)
  announce(msg)
  after()
}

function panelBody(ctx: FeatureCtx, v: WeeklyGoalView): HTMLElement {
  const body = h('div', {class: 'stack f-weekly-goal-panel'})
  const draw = () => {
    const active = document.activeElement
    const focusKey =
      active instanceof HTMLElement && body.contains(active)
        ? (active.getAttribute('data-focus') ?? 'line')
        : null
    clear(body)
    const cur = view ?? v
    const choices = h('div', {
      class: 'f-weekly-goal-choices',
      attrs: {role: 'group', 'aria-label': 'Days a week'},
    })
    for (let n = GOAL_MIN; n <= GOAL_MAX; n++) {
      const on = cur.target === n
      choices.append(
        h('button', {
          class: `f-weekly-goal-choice${on ? ' is-on' : ''}`,
          text: String(n),
          attrs: {
            type: 'button',
            'aria-pressed': on ? 'true' : 'false',
            'aria-label': `${n} day${n === 1 ? '' : 's'} a week`,
            'data-focus': `choice-${n}`,
          },
          on: {click: () => void save(ctx, n, draw)},
        }),
      )
    }
    appendAll(
      body,
      h('p', {
        class: 'muted',
        text: `A week is seven game days. This one runs from day ${cur.week.firstDay} to day ${cur.week.lastDay}. Only today’s board counts toward it.`,
      }),
      dots(cur),
      h('p', {
        class: 'f-weekly-goal-line',
        text: summaryText(cur),
        attrs: {tabindex: '-1', 'data-focus': 'line'},
      }),
      h('h3', {class: 'f-weekly-goal-h', text: 'Days a week'}),
      choices,
      cur.target === null
        ? false
        : h(
            'div',
            {class: 'row'},
            h('button', {
              class: 'btn btn-ghost',
              text: 'Clear goal',
              attrs: {type: 'button', 'data-focus': 'clear'},
              on: {click: () => void save(ctx, null, draw)},
            }),
          ),
      h('p', {
        class: 'muted f-weekly-goal-help',
        text:
          cur.weeksMet > 0
            ? `Goal met in ${cur.weeksMet} week${cur.weeksMet === 1 ? '' : 's'}. Current run: ${cur.weekRun}.`
            : 'Weeks where you meet your goal are counted here.',
      }),
    )
    if (focusKey) {
      const el =
        body.querySelector<HTMLElement>(`[data-focus="${focusKey}"]`) ??
        body.querySelector<HTMLElement>('[data-focus="line"]')
      el?.focus()
    }
  }
  draw()
  return body
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s || s.username === null) {
    ctx.toast('Log in to set a weekly goal.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('weekly-goal: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<WeeklyGoalRsp>(WeeklyGoalEndpoint.Me)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  view = rsp.data
  ctx.openModal('🎯 Weekly goal', panelBody(ctx, rsp.data))
}

/** The state payload last adopted (identity), to tell a fresh load from a local re-emit. */
let lastRaw: unknown

registerHubItem({
  id: ID,
  icon: '🎯',
  label: 'Weekly goal',
  category: 'progress',
  description: 'Days you want to play each week',
  badge: () =>
    view?.target != null
      ? `${Math.min(view.week.played.length, view.target)}/${view.target}`
      : null,
  open: ctx => void openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-weekly-goal',
      attrs: {'aria-label': 'Weekly goal'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    // A local re-emit (e.g. after withdrawing an answer) carries the same, older payload:
    // keep the view a save or finish updated since.
    if (v !== lastRaw) {
      lastRaw = v
      view = isView(v) ? v : null
    }
    render(ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    const f = rsp.extras?.[ID]
    if (!isFinish(f)) return
    view = f.view
    render(ctx)
    if (f.reachedNow && f.view.target !== null) {
      const msg = `🎯 Weekly goal reached: ${f.view.target} of ${f.view.target} days.`
      ctx.toast(msg)
      announce(msg)
    }
  },
})

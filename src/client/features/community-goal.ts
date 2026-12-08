// Feature "community-goal": a slim progress bar in the header slot ("If N players finish
// today's board, everyone who played earns a 🌿 laurel"), a laurel counter, a toast when the
// player's laurel is earned, and a hub panel with the last 14 days of goals.
// Server: src/server/features/community-goal.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  type CommunityGoalDay,
  CommunityGoalEndpoint,
  type CommunityGoalExtras,
  type CommunityGoalHistoryRsp,
  GOAL_HISTORY_DAYS,
  GOAL_MIN,
  GOAL_SHARE,
  goalPercent,
  goalRemaining,
  isCommunityGoalExtras,
} from '../../shared/features/community-goal.ts'
import {pluralLocale} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'community-goal'
/** localStorage: last day whose laurel toast was shown on this device. */
const TOAST_KEY = 'agora:f:community-goal:toasted'

let root: HTMLElement | null = null
let extras: CommunityGoalExtras | null = null
let ctx0: FeatureCtx | null = null
let loadingHistory = false
/** Highlight the bar once after the goal was reached in this view. */
let celebrate = false

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to earn 🌿 laurels from community goals.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('community-goal: showLoginPrompt failed', err)
  }
}

function toastedDay(): number | null {
  try {
    const v = Number(localStorage.getItem(TOAST_KEY))
    return Number.isInteger(v) && v > 0 ? v : null
  } catch {
    return null
  }
}

function markToasted(day: number): void {
  try {
    localStorage.setItem(TOAST_KEY, String(day))
  } catch {
    // Storage unavailable: the toast may repeat on the next load, which is harmless.
  }
}

// ------------------------------------------------------------------ adopt + toast

/** Takes a new payload; toasts once per day per device when the player's laurel is earned. */
function adopt(x: CommunityGoalExtras): void {
  const before = extras
  extras = x
  if (!x.earned || toastedDay() === x.day) return
  markToasted(x.day)
  celebrate = true
  const total =
    x.laurels !== null
      ? ` You have ${pluralLocale(x.laurels, 'laurel', 'laurels', 'en-US')}.`
      : ''
  if (x.achievedNow) {
    ctx0?.toast('🌿 Your finish completed the community goal. Laurels for all.')
  } else if (before && before.day === x.day && !before.achieved) {
    ctx0?.toast('🌿 The community goal was just reached. You earned a laurel.')
  } else {
    ctx0?.toast('🌿 Community goal reached. You earned a laurel.')
  }
  announce(
    `Community goal reached: ${x.finishers} of ${x.target} finished.${total}`,
  )
}

// ------------------------------------------------------------------ header bar

function progressBar(x: CommunityGoalExtras, label: string): HTMLElement {
  const pct = goalPercent(x.finishers, x.target)
  const fill = h('span', {
    class: `f-community-goal-fill${x.achieved ? ' f-community-goal-fill-done' : ''}`,
  })
  // CSSOM (not a style attribute) so a strict CSP allows it.
  fill.style.width = `${pct}%`
  return h(
    'span',
    {
      class: `f-community-goal-bar${x.achieved ? ' is-done' : ''}`,
      attrs: {
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': String(x.target),
        'aria-valuenow': String(Math.min(x.finishers, x.target)),
        'aria-valuetext': `${x.finishers} of ${x.target} players finished`,
        'aria-label': label,
      },
    },
    fill,
  )
}

function statusLine(x: CommunityGoalExtras, ctx: FeatureCtx): string {
  if (x.achieved) {
    if (loggedOut(ctx)) return 'Goal reached. Log in and play to earn laurels.'
    if (x.earned) return 'Goal reached. You earned today’s laurel.'
    return 'Goal reached. Play today’s board to earn your laurel.'
  }
  const left = goalRemaining(x.finishers, x.target)
  return `If ${pluralLocale(x.target, 'player finishes', 'players finish', 'en-US')}, everyone who played earns a 🌿. ${left.toLocaleString('en-US')} to go.`
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const x = extras
  const s = ctx.state()
  if (!x || !s?.isCurrentDay) {
    root.hidden = true
    return
  }
  const pop = celebrate && x.achieved && !reduceMotion()
  celebrate = false
  root.className = `f-community-goal${x.achieved ? ' is-done' : ''}${pop ? ' f-community-goal-pop' : ''}`
  const laurelBtn =
    x.laurels !== null
      ? h(
          'button',
          {
            class: 'f-community-goal-laurels',
            attrs: {
              type: 'button',
              'aria-label': `${pluralLocale(x.laurels, 'laurel', 'laurels', 'en-US')}. Open community goal history`,
              title: 'Your laurels',
            },
            on: {click: () => void openHistory(ctx)},
          },
          h('span', {text: '🌿', attrs: {'aria-hidden': 'true'}}),
          h('span', {
            class: 'f-community-goal-laurels-n',
            text: x.laurels.toLocaleString('en-US'),
            attrs: {'aria-hidden': 'true'},
          }),
        )
      : h('button', {
          class: 'f-community-goal-login',
          text: 'Log in',
          attrs: {type: 'button', 'aria-label': 'Log in to earn laurels'},
          on: {click: () => promptLogin(ctx)},
        })
  root.append(
    h(
      'div',
      {class: 'f-community-goal-row'},
      h('span', {
        class: 'f-community-goal-icon',
        text: x.achieved ? '🏛️' : '🌿',
        attrs: {'aria-hidden': 'true'},
      }),
      h(
        'span',
        {class: 'f-community-goal-label'},
        h('span', {class: 'f-community-goal-title', text: 'Community goal'}),
        h('span', {
          class: 'f-community-goal-count',
          text: `${x.finishers.toLocaleString('en-US')} / ${x.target.toLocaleString('en-US')}`,
          attrs: {'aria-hidden': 'true'},
        }),
      ),
      laurelBtn,
    ),
    progressBar(x, 'Community goal progress'),
    h('p', {
      class: 'f-community-goal-note muted',
      text: statusLine(x, ctx),
    }),
  )
  root.hidden = false
}

// ------------------------------------------------------------------ hub panel

function stat(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'f-community-goal-stat'},
    h('span', {class: 'f-community-goal-stat-value', text: value}),
    h('span', {class: 'f-community-goal-stat-label muted', text: label}),
  )
}

function dayRow(d: CommunityGoalDay, today: number): HTMLElement {
  const name = d.day === today ? 'Today' : `Day ${d.day}`
  const outcome = d.achieved
    ? 'reached'
    : d.day === today
      ? 'in progress'
      : 'missed'
  const you = d.youEarned
    ? 'you earned a laurel'
    : d.youPlayed
      ? 'you played'
      : 'you did not play'
  const pct = goalPercent(d.finishers, d.target)
  const fill = h('span', {
    class: `f-community-goal-fill${d.achieved ? ' f-community-goal-fill-done' : ''}`,
  })
  fill.style.width = `${pct}%`
  return h(
    'li',
    {
      class: `f-community-goal-day${d.achieved ? ' is-done' : ''}`,
      attrs: {
        'aria-label': `${name}: ${d.finishers} of ${d.target} finished, goal ${outcome}, ${you}.`,
      },
    },
    h(
      'span',
      {class: 'f-community-goal-day-head', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-community-goal-day-name', text: name}),
      h('span', {
        class: 'f-community-goal-day-count',
        text: `${d.finishers.toLocaleString('en-US')}/${d.target.toLocaleString('en-US')}`,
      }),
      h('span', {
        class: 'f-community-goal-day-mark',
        text: d.youEarned
          ? '🌿'
          : d.achieved
            ? '✓'
            : d.day === today
              ? '…'
              : '—',
        attrs: {title: you},
      }),
    ),
    h(
      'span',
      {
        class: `f-community-goal-bar f-community-goal-bar-sm${d.achieved ? ' is-done' : ''}`,
        attrs: {'aria-hidden': 'true'},
      },
      fill,
    ),
  )
}

function historyBody(
  rsp: CommunityGoalHistoryRsp,
  ctx: FeatureCtx,
): HTMLElement {
  const today = ctx.state()?.currentDay ?? rsp.today?.day ?? 0
  const t = rsp.today
  return h(
    'div',
    {class: 'stack f-community-goal-panel'},
    h(
      'div',
      {class: 'f-community-goal-stats'},
      stat(
        rsp.laurels.toLocaleString('en-US'),
        rsp.laurels === 1 ? 'laurel' : 'laurels',
      ),
      stat(`${rsp.achievedCount}/${rsp.days.length}`, 'goals reached'),
    ),
    t
      ? h(
          'section',
          {
            class: 'stack',
            attrs: {'aria-labelledby': 'f-community-goal-today-h'},
          },
          h('h3', {
            class: 'f-community-goal-sub',
            text: t.achieved ? 'Today · reached 🌿' : 'Today',
            attrs: {id: 'f-community-goal-today-h'},
          }),
          progressBar(t, 'Today’s community goal progress'),
          h('p', {
            class: 'f-community-goal-note muted',
            text: `${pluralLocale(t.finishers, 'player', 'players', 'en-US')} of ${t.target.toLocaleString('en-US')} finished · ${pluralLocale(t.players, 'player', 'players', 'en-US')} played.`,
          }),
        )
      : null,
    rsp.days.length > 0
      ? h(
          'section',
          {
            class: 'stack',
            attrs: {'aria-labelledby': 'f-community-goal-recent-h'},
          },
          h('h3', {
            class: 'f-community-goal-sub',
            text: `Last ${pluralLocale(rsp.days.length, 'day', 'days', 'en-US')}`,
            attrs: {id: 'f-community-goal-recent-h'},
          }),
          h(
            'ol',
            {
              class: 'f-community-goal-days',
              attrs: {'aria-label': 'Community goals, newest first'},
            },
            ...rsp.days.map(d => dayRow(d, today)),
          ),
        )
      : h('p', {class: 'muted', text: 'No community goals yet.'}),
    h('p', {
      class: 'muted f-community-goal-note',
      text: `Each day’s goal is about ${Math.round(GOAL_SHARE * 100)}% of the recent average daily players (at least ${GOAL_MIN}). When it is reached, everyone who played that board earns a 🌿 laurel. History covers the last ${GOAL_HISTORY_DAYS} days.`,
    }),
  )
}

async function openHistory(ctx: FeatureCtx): Promise<void> {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  if (loadingHistory) return
  loadingHistory = true
  const body = h(
    'div',
    {
      class: 'f-community-goal-modal',
      attrs: {'aria-live': 'polite', 'aria-busy': 'true'},
    },
    h('p', {class: 'muted', text: 'Loading community goals…'}),
  )
  ctx.openModal('Community goal', body)
  try {
    const rsp = await ctx.get<CommunityGoalHistoryRsp>(
      CommunityGoalEndpoint.History,
    )
    clear(body)
    body.setAttribute('aria-busy', 'false')
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      body.append(h('p', {class: 'muted', text: rsp.error.error}))
      return
    }
    const t = isCommunityGoalExtras(rsp.data.today) ? rsp.data.today : null
    // Keep the header bar in sync with the fresher numbers.
    if (t && t.day === ctx.state()?.currentDay) {
      adopt(t)
      render(ctx)
    }
    body.append(historyBody({...rsp.data, today: t}, ctx))
  } catch (err) {
    console.error('community-goal: history failed', err)
    clear(body)
    body.setAttribute('aria-busy', 'false')
    body.append(
      h('p', {class: 'muted', text: 'Couldn’t load the goals. Try again.'}),
    )
  } finally {
    loadingHistory = false
  }
}

registerHubItem({
  id: ID,
  category: 'community',
  icon: '🌿',
  label: 'Community goal',
  description: 'Today’s goal & last 14 days',
  badge: () => {
    const x = extras
    if (!x) return null
    if (x.achieved) return '✓'
    return `${goalPercent(x.finishers, x.target)}%`
  },
  open: ctx => void openHistory(ctx),
})

// ------------------------------------------------------------------ registration

registerFeature({
  id: ID,
  mount(ctx) {
    ctx0 = ctx
    root = h('section', {
      class: 'f-community-goal',
      attrs: {'aria-label': 'Community goal'},
    })
    root.hidden = true
    ctx.slots.header.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isCommunityGoalExtras(v)) adopt(v)
    else extras = null
    render(ctx)
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isCommunityGoalExtras(v)) {
      adopt(v)
      render(ctx)
    }
  },
})

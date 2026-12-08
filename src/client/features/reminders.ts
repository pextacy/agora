// Feature "reminders": an opt-in switch "Remind me when a new question drops" on a small card
// under the results (after the game ends) and in a ✦ More hub panel. Opted-in players get a
// Reddit private message linking the new post at rollover. Server: src/server/features/reminders.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  isRemindersView,
  REMINDERS_LAPSE_DAYS,
  RemindersEndpoint,
  type RemindersSetReq,
  type RemindersSetRsp,
  type RemindersView,
} from '../../shared/features/reminders.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'reminders'

let ctxRef: FeatureCtx | null = null
let view: RemindersView | null = null
let busy = false
/** Results card (resultsExtra slot). */
let card: HTMLElement | null = null
/** Body of the open hub panel, if any. */
let panel: HTMLElement | null = null
/** Game finished in this view (a guess response can arrive before the state reload). */
let finishedHere = false

/** "7:00 PM"-style local time of the daily drop (rollover hour, UTC). */
export function dropTime(hourUtc: number): string {
  const d = new Date()
  d.setUTCHours(Math.max(0, Math.min(23, Math.round(hourUtc))), 0, 0, 0)
  try {
    return d.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'})
  } catch {
    return `${String(hourUtc).padStart(2, '0')}:00 UTC`
  }
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to get daily reminders.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('reminders: showLoginPrompt failed', err)
  }
}

function statusText(v: RemindersView): string {
  if (!v.loggedIn)
    return 'Log in to get a Reddit message when each new question goes up.'
  if (v.enabled && !v.available)
    return 'Reminders are paused by the moderators. You can still switch them off.'
  if (!v.available) return 'The moderators turned reminder messages off here.'
  return v.enabled
    ? `On. We’ll message your Reddit inbox around ${dropTime(v.hourUtc)} each day.`
    : 'Off. No messages.'
}

async function toggle(ctx: FeatureCtx): Promise<void> {
  if (busy || !view) return
  if (!view.loggedIn || ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  const enabled = !view.enabled
  if (enabled && !view.available) {
    ctx.toast('The moderators turned reminder messages off here.')
    return
  }
  busy = true
  renderAll()
  const body: RemindersSetReq = {enabled}
  const rsp = await ctx.post<RemindersSetRsp>(RemindersEndpoint.Set, body)
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    renderAll()
    return
  }
  view = rsp.data.view
  renderAll()
  const msg = view.enabled
    ? 'Reminder on. Watch your Reddit inbox for the next question.'
    : 'Reminders off.'
  ctx.toast(msg)
  announce(msg)
}

/** The switch plus its live status line; `place` keeps ids unique per container. */
function control(
  ctx: FeatureCtx,
  v: RemindersView,
  place: string,
): HTMLElement {
  const statusId = `f-reminders-status-${place}`
  const on = v.enabled
  const sw = h(
    'button',
    {
      class: `btn f-reminders-switch${on ? ' is-on' : ''}`,
      attrs: {
        type: 'button',
        role: 'switch',
        'aria-checked': String(on),
        'aria-describedby': statusId,
        'data-focus': 'switch',
        ...(busy ? {'aria-disabled': 'true', 'aria-busy': 'true'} : {}),
      },
      on: {click: () => void toggle(ctx)},
    },
    h('span', {
      class: 'f-reminders-knob',
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {
      class: 'f-reminders-switch-label',
      text: 'Remind me when a new question drops',
    }),
  )
  // Switching on is impossible while paused; switching off always works.
  if (!on && v.loggedIn && !v.available) sw.disabled = true
  return h(
    'div',
    {class: 'f-reminders-control stack'},
    sw,
    h('p', {
      class: 'f-reminders-status muted',
      text: busy ? 'Saving…' : statusText(v),
      attrs: {id: statusId, 'aria-live': 'polite'},
    }),
  )
}

function renderCard(): void {
  const ctx = ctxRef
  if (!card || !ctx) return
  const s = ctx.state()
  const over = finishedHere || (!!s?.guess && s.guess.status !== 'playing')
  const v = view
  // Shown after the game ends; hidden when unavailable unless the player must still opt out.
  if (!v || !over || (!v.available && !v.enabled)) {
    clear(card)
    card.hidden = true
    return
  }
  const hadFocus = card.contains(document.activeElement)
  clear(card)
  card.append(
    h(
      'div',
      {class: 'f-reminders-head'},
      h('h2', {class: 'card-title', text: 'Daily reminder'}),
    ),
    control(ctx, v, 'card'),
  )
  card.hidden = false
  if (hadFocus)
    card.querySelector<HTMLElement>('[data-focus="switch"]')?.focus()
}

function renderPanel(): void {
  const ctx = ctxRef
  if (!panel || !ctx) return
  const hadFocus = panel.contains(document.activeElement)
  clear(panel)
  const v = view
  if (!v) {
    panel.append(h('p', {class: 'muted', text: 'Loading…'}))
    return
  }
  panel.append(
    h('p', {
      class: 'f-reminders-intro',
      text: 'Get a private message on Reddit when the next Agora question goes up, with a link straight to it.',
    }),
    control(ctx, v, 'panel'),
    h(
      'ul',
      {class: 'f-reminders-notes muted'},
      h('li', {
        text: 'One message a day at most. Switch off any time; it applies at once.',
      }),
      h('li', {
        text: `Reminders stop by themselves after ${REMINDERS_LAPSE_DAYS} days without opening Agora.`,
      }),
      h('li', {
        text: 'Messages come from the Agora app account to your Reddit inbox.',
      }),
    ),
  )
  if (hadFocus)
    panel.querySelector<HTMLElement>('[data-focus="switch"]')?.focus()
}

function renderAll(): void {
  renderCard()
  renderPanel()
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  panel = h('div', {class: 'f-reminders-panel stack'})
  const body = panel
  renderPanel()
  ctx.openModal('Reminders', body, {
    onClose: () => {
      if (panel === body) panel = null
    },
  })
  body.querySelector<HTMLElement>('[data-focus="switch"]')?.focus()
  // Refresh from the server (state may be from another tab or a stale load).
  const rsp = await ctx.get<RemindersView>(RemindersEndpoint.Status)
  if (rsp.ok && isRemindersView(rsp.data)) {
    view = rsp.data
    renderAll()
  } else if (!rsp.ok && !view) {
    ctx.toast(rsp.error.error)
  }
}

registerHubItem({
  id: ID,
  category: 'settings',
  icon: '🔔',
  label: 'Reminders',
  description: 'Get a message when a new question drops',
  badge: () => (view?.enabled ? 'On' : null),
  open: ctx => void openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    card = h('section', {
      class: 'card stack f-reminders-card',
      attrs: {'aria-label': 'Daily reminder'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(state, ctx) {
    ctxRef = ctx
    finishedHere = !!state.guess && state.guess.status !== 'playing'
    const v = ctx.extras<unknown>(ID)
    if (isRemindersView(v) && !busy) view = v
    renderAll()
  },
  onGuess(rsp, ctx) {
    ctxRef = ctx
    finishedHere = rsp.state.status !== 'playing'
    renderCard()
  },
  onFinish(_rsp, ctx) {
    ctxRef = ctx
    finishedHere = true
    renderCard()
  },
})

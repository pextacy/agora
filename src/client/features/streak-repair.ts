// Feature "streak-repair": when a streak broke in the last 48 hours, a header banner offers to
// mend it for drachmas (with a confirm step); the "✦ More" hub panel explains the current status
// (cooldown, freeze, nothing to repair). Server: src/server/features/streak-repair.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  REPAIR_COOLDOWN_DAYS,
  STREAK_REPAIR_ID,
  StreakRepairEndpoint,
  type StreakRepairRsp,
  type StreakRepairStatus,
} from '../../shared/features/streak-repair.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = STREAK_REPAIR_ID

let banner: HTMLElement | null = null
let status: StreakRepairStatus | null = null
/** Day the player hid the banner on (this session only; the hub still offers the repair). */
let hiddenDay: number | null = null
let busy = false

function isStatus(v: unknown): v is StreakRepairStatus {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as StreakRepairStatus).reason === 'string' &&
    typeof (v as StreakRepairStatus).price === 'number' &&
    Array.isArray((v as StreakRepairStatus).missedDays)
  )
}

function missedText(days: readonly number[]): string {
  if (days.length === 0) return ''
  return days.length === 1
    ? `day ${days[0]}`
    : `days ${days.slice(0, -1).join(', ')} and ${days[days.length - 1]}`
}

/** Status explained in one or two sentences. */
export function statusText(s: StreakRepairStatus): string {
  switch (s.reason) {
    case 'logged-out':
      return 'Log in to keep a streak.'
    case 'ok':
      return `Your ${plural(s.lostStreak, 'day')} streak broke when you missed ${missedText(s.missedDays)}. Repair it for ${plural(s.price, 'drachma')}.`
    case 'freeze':
      return `You missed ${missedText(s.missedDays)}, but a streak freeze will cover it when you finish today’s board.`
    case 'cooldown':
      return `You repaired a streak on day ${s.lastRepairDay}. The next repair opens on day ${s.nextRepairDay}.`
    case 'done':
      return 'Streak repaired today.'
    default:
      return `Nothing to repair. Miss a day or two and you can mend your streak here within 48 hours, once every ${REPAIR_COOLDOWN_DAYS} game days.`
  }
}

async function repair(ctx: FeatureCtx, close: () => void): Promise<void> {
  const s = status
  if (busy || !s) return
  busy = true
  const rsp = await ctx.post<StreakRepairRsp>(StreakRepairEndpoint.Repair, {
    day: s.currentDay,
  })
  busy = false
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  close()
  const msg = `Streak repaired: ${plural(rsp.data.current, 'day')}. ${plural(rsp.data.balance, 'drachma')} left.`
  ctx.toast(msg)
  announce(msg)
  await ctx.refresh()
}

function confirmRepair(ctx: FeatureCtx): void {
  const s = status
  if (s?.reason !== 'ok') return
  const short = s.price - s.balance
  let close: () => void = () => {}
  const body = h(
    'div',
    {class: 'stack f-streak-repair-confirm'},
    h('p', {text: statusText(s)}),
    h('p', {
      class: 'muted',
      text: `You have ${plural(s.balance, 'drachma')}. One repair every ${REPAIR_COOLDOWN_DAYS} game days.`,
    }),
    short > 0
      ? h('p', {
          class: 'f-streak-repair-short',
          text: `You need ${plural(short, 'more drachma')}. Finishing boards earns them.`,
        })
      : null,
    h(
      'div',
      {class: 'row'},
      h('button', {
        class: 'btn btn-primary',
        text: `Repair for ${plural(s.price, 'drachma')}`,
        attrs: {
          type: 'button',
          ...(short > 0 ? {disabled: 'true'} : {}),
        },
        on: {click: () => void repair(ctx, () => close())},
      }),
      h('button', {
        class: 'btn btn-ghost',
        text: 'Not now',
        attrs: {type: 'button'},
        on: {click: () => close()},
      }),
    ),
  )
  close = ctx.openModal('Repair your streak', body)
}

function render(ctx: FeatureCtx): void {
  if (!banner) return
  clear(banner)
  const s = status
  if (s?.reason !== 'ok' || hiddenDay === s.currentDay) {
    banner.hidden = true
    return
  }
  banner.append(
    h('p', {
      class: 'f-streak-repair-text',
      text: `Your ${plural(s.lostStreak, 'day')} streak broke. You can still repair it.`,
    }),
    h(
      'div',
      {class: 'row f-streak-repair-actions'},
      h('button', {
        class: 'btn btn-primary',
        text: 'Repair',
        attrs: {type: 'button'},
        on: {click: () => confirmRepair(ctx)},
      }),
      h('button', {
        class: 'btn btn-ghost',
        text: 'Hide',
        attrs: {type: 'button', 'aria-label': 'Hide the streak repair offer'},
        on: {
          click: () => {
            hiddenDay = s.currentDay
            render(ctx)
          },
        },
      }),
    ),
  )
  banner.hidden = false
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<StreakRepairStatus>(StreakRepairEndpoint.Status)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  status = rsp.data
  render(ctx)
  if (rsp.data.reason === 'logged-out') {
    ctx.toast('Log in to keep a streak.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('streak-repair: showLoginPrompt failed', err)
    }
    return
  }
  if (rsp.data.reason === 'ok') {
    confirmRepair(ctx)
    return
  }
  ctx.openModal(
    'Streak repair',
    h('div', {class: 'stack'}, h('p', {text: statusText(rsp.data)})),
  )
}

registerHubItem({
  id: ID,
  icon: '🩹',
  label: 'Streak repair',
  category: 'progress',
  description: 'Mend a streak you broke in the last 48 hours',
  badge: () => (status?.reason === 'ok' ? '1' : null),
  open: ctx => void openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    banner = h('section', {
      class: 'card f-streak-repair',
      attrs: {'aria-label': 'Streak repair'},
    })
    banner.hidden = true
    ctx.slots.header.append(banner)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    status = isStatus(v) ? v : null
    render(ctx)
  },
})

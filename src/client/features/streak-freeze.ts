// Streak freezes (#11): "N freezes" chip next to the header streak + toasts when one is earned/used.
// Streak calendar (#12): clicking the streak (or the chip) opens a 5-week heat-map modal.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  STREAK_FREEZE_ID,
  type StreakCalendarDay,
  type StreakCalendarRsp,
  type StreakFreezeFinish,
  type StreakFreezeState,
} from '../../shared/features/streak-freeze.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = STREAK_FREEZE_ID
const SEEN_KEY = `${ID}:seen`

type Seen = {bridged: number; earned: number}

let chip: HTMLButtonElement | null = null
let streakEl: HTMLElement | null = null
let ctxRef: FeatureCtx | null = null
/** Last state payload. GuessRsp extras (finish payload) are merged into state.extras under the same id, so keep our own copy. */
let current: StreakFreezeState | null = null

function asState(v: unknown): StreakFreezeState | null {
  return v && typeof v === 'object' && 'loggedIn' in v
    ? (v as StreakFreezeState)
    : null
}

function seen(): Seen {
  const s = loadLocal<Partial<Seen>>(SEEN_KEY, {})
  return {
    bridged: typeof s.bridged === 'number' ? s.bridged : 0,
    earned: typeof s.earned === 'number' ? s.earned : 0,
  }
}

function markSeen(patch: Partial<Seen>): void {
  saveLocal(SEEN_KEY, {...seen(), ...patch})
}

// ------------------------------------------------------------------ header chip

function chipLabel(x: StreakFreezeState): string {
  let s = `${plural(x.freezes, 'streak freeze', 'streak freezes')} banked (max ${x.max})`
  if (x.pendingBridge) {
    s +=
      '. You missed yesterday: finish today’s game and a freeze will keep your streak alive'
  }
  return `${s}. Open streak calendar`
}

function renderChip(): void {
  if (!chip) return
  const x = current
  if (!x?.loggedIn) {
    chip.hidden = true
    return
  }
  chip.hidden = false
  chip.textContent = plural(x.freezes, 'freeze', 'freezes')
  chip.classList.toggle('f-streak-freeze-chip-empty', x.freezes === 0)
  chip.classList.toggle('f-streak-freeze-chip-pending', x.pendingBridge)
  const label = chipLabel(x)
  chip.setAttribute('aria-label', label)
  chip.title = x.pendingBridge
    ? 'Missed yesterday. Finish today’s game to use a freeze'
    : `${plural(x.freezes, 'freeze', 'freezes')} banked`
}

function onStreakKey(ev: KeyboardEvent): void {
  if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault()
    openCalendar()
  }
}

/** Makes the core #streak badge open the calendar (no change to core files). */
function wireStreakBadge(): void {
  const el = document.getElementById('streak')
  if (!el || el === streakEl) return
  streakEl = el
  el.classList.add('f-streak-freeze-streak-link')
  el.setAttribute('role', 'button')
  el.setAttribute('tabindex', '0')
  el.title = 'Open streak calendar'
  el.addEventListener('click', () => openCalendar())
  el.addEventListener('keydown', onStreakKey)
}

// ------------------------------------------------------------------ notices

function noticeFromState(state: StateRsp, ctx: FeatureCtx): void {
  const x = current
  if (!x?.loggedIn) return
  const s = seen()
  // Only recent events (finished elsewhere / settled by the server) and only once per device.
  const recent = (d: number | null): d is number =>
    d !== null && d >= state.currentDay - 2
  if (recent(x.lastBridgedDay) && x.lastBridgedDay > s.bridged) {
    markSeen({bridged: x.lastBridgedDay})
    ctx.toast(
      `A streak freeze covered Day ${x.lastBridgedDay}. Your ${state.streak.current}-day streak survived`,
    )
    return
  }
  if (recent(x.lastEarnedDay) && x.lastEarnedDay > s.earned) {
    markSeen({earned: x.lastEarnedDay})
    ctx.toast(
      `Streak freeze earned. ${plural(x.freezes, 'freeze', 'freezes')} banked.`,
    )
  }
}

function noticeFromFinish(
  f: StreakFreezeFinish,
  postDay: number,
  ctx: FeatureCtx,
): void {
  const msgs: string[] = []
  if (f.bridgedDay !== null) {
    markSeen({bridged: f.bridgedDay})
    msgs.push(
      `Streak freeze used for Day ${f.bridgedDay}: ${f.streak}-day streak saved`,
    )
  }
  if (f.earned) {
    markSeen({earned: postDay})
    msgs.push(
      `${f.streak}-day streak: you earned a streak freeze (${f.freezes}/${f.max})`,
    )
  } else if (f.capped) {
    msgs.push(`${f.streak} days. Freeze bank full (${f.max}/${f.max}).`)
  }
  if (msgs.length === 0) return
  // Let the core finish announcement show first, then ours.
  setTimeout(() => ctx.toast(msgs.join(' · ')), 1400)
  if (f.earned) pulseChip()
}

function pulseChip(): void {
  if (!chip || reduceMotion()) return
  chip.classList.remove('f-streak-freeze-pulse')
  void chip.offsetWidth
  chip.classList.add('f-streak-freeze-pulse')
}

// ------------------------------------------------------------------ calendar modal

function cellText(
  d: StreakCalendarDay,
  currentDay: number,
  playedToday: boolean,
): string {
  const parts = [`Day ${d.day}`]
  if (d.score !== null) {
    parts.push(`${d.score} pts`)
    if (d.late) parts.push('played late, not counted for the streak')
  } else if (d.frozen) parts.push('missed, covered by a streak freeze')
  else if (d.day === currentDay)
    parts.push(playedToday ? 'played' : 'not played yet')
  else parts.push('not played')
  if (d.day === currentDay) parts.push('today')
  return parts.join(', ')
}

function heatLevel(score: number): number {
  if (score >= 75) return 4
  if (score >= 50) return 3
  if (score >= 25) return 2
  return 1
}

function renderGrid(data: StreakCalendarRsp): HTMLElement {
  const grid = h('div', {
    class: 'f-streak-freeze-grid',
    attrs: {role: 'list', 'aria-label': 'Last 5 weeks of game days'},
  })
  // Pad the front so the last row of 7 ends with today; no empty rows above the first day.
  const pad = (7 - (data.days.length % 7)) % 7
  for (let i = 0; i < pad; i++) {
    grid.append(
      h('div', {
        class: 'f-streak-freeze-cell f-streak-freeze-cell-pad',
        attrs: {'aria-hidden': 'true'},
      }),
    )
  }
  for (const d of data.days) {
    const cls = ['f-streak-freeze-cell']
    let mark = ''
    if (d.score !== null) {
      cls.push(
        d.late
          ? 'f-streak-freeze-cell-late'
          : `f-streak-freeze-lv${heatLevel(d.score)}`,
      )
      mark = d.late ? '·' : ''
    } else if (d.frozen) {
      cls.push('f-streak-freeze-cell-frozen')
      mark = ''
    } else cls.push('f-streak-freeze-cell-miss')
    if (d.day === data.currentDay) cls.push('f-streak-freeze-cell-today')
    const label = cellText(d, data.currentDay, data.playedToday)
    grid.append(
      h(
        'div',
        {
          class: cls.join(' '),
          attrs: {role: 'listitem', 'aria-label': label, title: label},
        },
        h('span', {
          class: 'f-streak-freeze-cell-day',
          text: String(d.day),
          attrs: {'aria-hidden': 'true'},
        }),
        mark
          ? h('span', {
              class: 'f-streak-freeze-cell-mark',
              text: mark,
              attrs: {'aria-hidden': 'true'},
            })
          : null,
      ),
    )
  }
  return grid
}

function legend(): HTMLElement {
  const item = (cls: string, text: string, mark = '') =>
    h(
      'span',
      {class: 'f-streak-freeze-legend-item'},
      h('span', {
        class: `f-streak-freeze-swatch ${cls}`,
        text: mark,
        attrs: {'aria-hidden': 'true'},
      }),
      text,
    )
  return h(
    'div',
    {class: 'f-streak-freeze-legend muted'},
    item('f-streak-freeze-cell-miss', 'Missed'),
    item('f-streak-freeze-lv1', '0 to 24'),
    item('f-streak-freeze-lv2', '25 to 49'),
    item('f-streak-freeze-lv3', '50 to 74'),
    item('f-streak-freeze-lv4', '75+ pts'),
    item('f-streak-freeze-cell-frozen', 'Frozen'),
    item('f-streak-freeze-cell-late', 'Played late', '·'),
  )
}

function stat(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'f-streak-freeze-stat'},
    h('span', {class: 'f-streak-freeze-stat-value', text: value}),
    h('span', {class: 'f-streak-freeze-stat-label', text: label}),
  )
}

function freezeBank(data: StreakCalendarRsp): HTMLElement {
  const slots = h('span', {
    class: 'f-streak-freeze-bank',
    attrs: {'aria-hidden': 'true'},
  })
  for (let i = 0; i < data.max; i++) {
    slots.append(
      h('span', {
        class: `f-streak-freeze-slot${i < data.freezes ? ' is-full' : ''}`,
      }),
    )
  }
  const played = data.days.filter(d => d.score !== null && !d.late).length
  let status: string
  if (data.pendingBridge) {
    status =
      'You missed yesterday. Finish today’s game and a freeze will be used to keep your streak.'
  } else if (data.freezes >= data.max) {
    status = 'Your freeze bank is full.'
  } else if (data.current > 0) {
    status = `Next freeze in ${plural(data.nextEarnIn, 'day', 'days')} of play.`
  } else {
    status = `Play ${plural(data.every, 'day', 'days')} in a row to earn your first freeze.`
  }
  return h(
    'div',
    {class: 'f-streak-freeze-bankrow'},
    slots,
    h(
      'div',
      {class: 'stack f-streak-freeze-banktext'},
      h('strong', {
        text: `${data.freezes} of ${data.max} freezes banked`,
      }),
      h('span', {class: 'muted', text: status}),
      h('span', {
        class: 'muted',
        text: `Earned ${data.totalEarned} · used ${data.totalUsed} · ${plural(played, 'day', 'days')} played in the last 5 weeks`,
      }),
    ),
  )
}

function howItWorks(data: StreakCalendarRsp): HTMLElement {
  return h(
    'details',
    {class: 'f-streak-freeze-how'},
    h('summary', {text: 'How streak freezes work'}),
    h(
      'ul',
      {class: 'stack'},
      h('li', {
        text: 'Your streak grows by one each day you finish that day’s board.',
      }),
      h('li', {
        text: `Every time your streak reaches a multiple of ${data.every} (${data.every}, ${data.every * 2}, ${data.every * 3}…) you earn a freeze. You can bank up to ${data.max}.`,
      }),
      h('li', {
        text: 'Miss exactly one day and a freeze is used automatically when you finish the next day’s board, so your streak continues.',
      }),
      h('li', {
        text: 'Miss two days in a row and the streak resets, freezes or not.',
      }),
      h('li', {
        text: 'Boards finished after their day is over show here as “played late” and don’t count toward the streak.',
      }),
    ),
  )
}

function renderCalendar(body: HTMLElement, data: StreakCalendarRsp): void {
  clear(body)
  body.append(
    h(
      'div',
      {class: 'f-streak-freeze-stats'},
      stat(String(data.current), 'Current streak'),
      stat(String(data.best), 'Best streak'),
      stat(String(data.freezes), 'Freezes'),
    ),
  )
  if (data.days.length === 0) {
    body.append(
      h('p', {
        class: 'muted',
        text: 'No game days yet. Come back once the first board is live.',
      }),
    )
  } else {
    const anyPlay = data.days.some(d => d.score !== null)
    body.append(
      h('h3', {
        class: 'card-sub',
        text: `Days ${data.days[0]?.day ?? 1} to ${data.currentDay}`,
      }),
      renderGrid(data),
      legend(),
    )
    if (!anyPlay) {
      body.append(
        h('p', {
          class: 'muted',
          text: 'Nothing here yet. Finish a daily board to light up your first day.',
        }),
      )
    }
  }
  body.append(freezeBank(data), howItWorks(data))
}

function openCalendar(): void {
  const ctx = ctxRef
  if (!ctx) return
  const state = ctx.state()
  const body = h('div', {class: 'stack f-streak-freeze-modal'})
  if (!state?.username) {
    body.append(
      h('p', {
        text: 'Log in to keep a streak, earn streak freezes and see your calendar.',
      }),
      h('button', {
        class: 'btn btn-primary',
        text: 'Log in',
        attrs: {type: 'button'},
        on: {click: () => showLoginPrompt()},
      }),
    )
    ctx.openModal('Your streak', body)
    return
  }
  const load = async (): Promise<void> => {
    clear(body)
    body.append(
      h(
        'div',
        {class: 'f-streak-freeze-loading', attrs: {role: 'status'}},
        h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
        h('span', {class: 'muted', text: 'Loading your calendar…'}),
      ),
    )
    const rsp = await ctx.get<StreakCalendarRsp>(`api/f/${ID}/calendar`)
    if (!body.isConnected) return
    if (!rsp.ok) {
      clear(body)
      body.append(
        h('p', {
          attrs: {role: 'alert'},
          text:
            rsp.error.code === 'rate_limited'
              ? 'Slow down a little, then try again.'
              : 'Couldn’t load your streak calendar.',
        }),
        h('button', {
          class: 'btn btn-primary',
          text: 'Try again',
          attrs: {type: 'button'},
          on: {click: () => void load()},
        }),
      )
      return
    }
    renderCalendar(body, rsp.data)
  }
  ctx.openModal('Your streak', body, {wide: true})
  void load()
}

// ------------------------------------------------------------------ registration

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    chip = h('button', {
      class: 'f-streak-freeze-chip',
      attrs: {type: 'button'},
      on: {click: () => openCalendar()},
    })
    chip.hidden = true
    const streak = document.getElementById('streak')
    if (streak?.parentElement) streak.after(chip)
    else ctx.slots.header.append(chip)
    wireStreakBadge()
  },
  onState(state, ctx) {
    wireStreakBadge()
    const x = asState(state.extras?.[ID])
    if (x) current = x
    renderChip()
    noticeFromState(state, ctx)
  },
  onFinish(rsp, ctx) {
    const raw = rsp.extras?.[ID]
    const f =
      raw && typeof raw === 'object' && 'earned' in raw
        ? (raw as StreakFreezeFinish)
        : null
    const s = ctx.state()
    if (!f || !s) return
    // Reflect the new bank immediately (state extras are refreshed on next load).
    if (current) {
      current = {
        ...current,
        freezes: f.freezes,
        pendingBridge: false,
        nextEarnIn: current.every - (f.streak % current.every),
      }
      renderChip()
    }
    noticeFromFinish(f, s.day, ctx)
  },
})

registerHubItem({
  id: ID,
  icon: '',
  label: 'Your streak',
  description: 'Streak calendar and freezes',
  category: 'progress',
  visible: () => current?.loggedIn === true,
  open: () => openCalendar(),
})

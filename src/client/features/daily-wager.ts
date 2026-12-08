// Feature "daily-wager": a card under the guess board. Before the first guess on today's board a
// slider picks how many answers the player expects to find (1..8); placing it can be changed or
// withdrawn until the first counted guess, then it locks. After the game the card reports the
// outcome (wager² laurel points on success, nothing lost otherwise). A hub tile shows the
// lifetime wager record. Server: src/server/features/daily-wager.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  DailyWagerEndpoint,
  type DailyWagerExtras,
  laurelPoints,
  WAGER_MAX,
  WAGER_MIN,
  type WagerPlaceReq,
  type WagerPlaceRsp,
  type WagerRecentEntry,
  type WagerRecordRsp,
  type WagerTotals,
} from '../../shared/features/daily-wager.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'daily-wager'
const STATUSES = ['open', 'placed', 'won', 'lost', 'none']

let root: HTMLElement | null = null
let extras: DailyWagerExtras | null = null
/** Slider position not yet saved (null: follow the stored wager). */
let draft: number | null = null
let busy = false
/** Outcome just settled on this view (pulse + announce once). */
let fresh = false

function loggedOut(ctx: FeatureCtx): boolean {
  const s = ctx.state()
  return !s || s.username === null
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to place a wager.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('daily-wager: showLoginPrompt failed', err)
  }
}

export function isExtras(v: unknown): v is DailyWagerExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as DailyWagerExtras
  return (
    typeof x.status === 'string' &&
    STATUSES.includes(x.status) &&
    typeof x.max === 'number' &&
    typeof x.canChange === 'boolean' &&
    (x.wager === null || typeof x.wager === 'number')
  )
}

/** "Find 5+ answers: 25 laurels". */
export function wagerLine(n: number): string {
  return `Find ${n}+ ${n === 1 ? 'answer' : 'answers'}: ${plural(laurelPoints(n), 'laurel')}`
}

/** The status sentence on the card / hub panel. */
export function statusLine(x: DailyWagerExtras): string {
  const w = x.wager
  switch (x.status) {
    case 'won':
      return `Wager won: you found ${x.found} of the ${w ?? 0} you called. +${plural(x.earned, 'laurel point')}.`
    case 'lost':
      return `Wager missed: you found ${x.found} of the ${w ?? 0} you called. Nothing lost; try again tomorrow.`
    case 'placed':
      if (!w) return ''
      return x.canChange
        ? `Wager set: ${wagerLine(w)}. You can change it until your first guess.`
        : `Wager locked: ${x.found} of ${w} found so far (${plural(x.potential, 'laurel')} if you make it).`
    case 'open':
      return 'Call how many answers you will find. Hit it and earn the wager squared in laurel points; miss and lose nothing.'
    default:
      return x.eligible
        ? 'No wager on this game.'
        : 'Wagers are only taken on today’s board.'
  }
}

async function place(ctx: FeatureCtx, wager: number | null): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  if (!extras?.canChange) return
  busy = true
  render(ctx)
  const body: WagerPlaceReq = {wager}
  const rsp = await ctx.post<WagerPlaceRsp>(DailyWagerEndpoint.Place, body)
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    if (
      rsp.error.code === 'closed' ||
      rsp.error.code === 'game_over' ||
      rsp.error.code === 'no_board'
    ) {
      draft = null
      await ctx.refresh()
      return
    }
    render(ctx)
    return
  }
  extras = rsp.data.extras
  draft = null
  render(ctx)
  if (wager === null) {
    announce('Wager withdrawn.')
    ctx.toast('Wager withdrawn.')
  } else {
    announce(`Wager placed: ${wagerLine(wager)}.`)
    ctx.toast(`🌿 Wager placed: ${wagerLine(wager)}`)
  }
}

function sliderBlock(ctx: FeatureCtx, x: DailyWagerExtras): HTMLElement {
  const max = Math.max(WAGER_MIN, Math.min(WAGER_MAX, x.max))
  const value = Math.max(
    WAGER_MIN,
    Math.min(max, draft ?? x.wager ?? Math.min(3, max)),
  )
  const out = h('output', {
    class: 'f-daily-wager-value',
    text: wagerLine(value),
    attrs: {for: 'f-daily-wager-range', 'aria-live': 'polite'},
  })
  const range = h('input', {
    class: 'f-daily-wager-range',
    attrs: {
      id: 'f-daily-wager-range',
      type: 'range',
      min: String(WAGER_MIN),
      max: String(max),
      step: '1',
      value: String(value),
      'aria-valuetext': wagerLine(value),
      'aria-describedby': 'f-daily-wager-status',
      'data-focus': 'range',
    },
  })
  range.disabled = busy
  range.addEventListener('input', () => {
    const n = Number(range.value)
    if (!Number.isInteger(n)) return
    draft = n
    out.textContent = wagerLine(n)
    range.setAttribute('aria-valuetext', wagerLine(n))
    syncButtons()
  })
  const ticks = h(
    'div',
    {class: 'f-daily-wager-ticks', attrs: {'aria-hidden': 'true'}},
    ...Array.from({length: max - WAGER_MIN + 1}, (_, i) =>
      h('span', {text: String(WAGER_MIN + i)}),
    ),
  )
  const placeBtn = h('button', {
    class: 'btn btn-primary f-daily-wager-place',
    attrs: {type: 'button', 'data-focus': 'place'},
    on: {click: () => void place(ctx, Number(range.value))},
  })
  const withdrawBtn =
    x.wager !== null
      ? h('button', {
          class: 'btn btn-ghost f-daily-wager-withdraw',
          text: 'Withdraw',
          attrs: {type: 'button', 'data-focus': 'withdraw'},
          on: {click: () => void place(ctx, null)},
        })
      : null
  if (withdrawBtn) withdrawBtn.disabled = busy
  function syncButtons(): void {
    const n = Number(range.value)
    const same = x.wager === n
    placeBtn.textContent = busy
      ? 'Saving…'
      : loggedOut(ctx)
        ? 'Log in to wager'
        : x.wager === null
          ? 'Place wager'
          : same
            ? 'Wager placed'
            : 'Change wager'
    placeBtn.disabled = busy || (same && !loggedOut(ctx))
  }
  syncButtons()
  return h(
    'div',
    {class: 'stack f-daily-wager-picker'},
    h('label', {
      class: 'f-daily-wager-label',
      text: 'How many answers will you find?',
      attrs: {for: 'f-daily-wager-range'},
    }),
    range,
    ticks,
    out,
    h('div', {class: 'row f-daily-wager-actions'}, placeBtn, withdrawBtn),
  )
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  const view = s?.guess ?? null
  let x = extras
  if (!s || !view || view.tiles.length === 0) {
    root.hidden = true
    return
  }
  // Logged out: offer the picker on a fresh game of today's board so the login prompt is one tap away.
  if (loggedOut(ctx)) {
    const fresh0 =
      s.isCurrentDay && view.status === 'playing' && view.history.length === 0
    if (!fresh0) {
      root.hidden = true
      return
    }
    x = {
      loggedIn: false,
      status: 'open',
      wager: null,
      min: WAGER_MIN,
      max: Math.min(WAGER_MAX, view.tiles.length),
      canChange: true,
      eligible: true,
      playing: true,
      found: 0,
      potential: 0,
      earned: 0,
      totals: null,
    }
  }
  if (!x || x.status === 'none') {
    root.hidden = true
    return
  }
  const pulse = fresh && !reduceMotion() ? ' f-daily-wager-fresh' : ''
  root.className = `card stack f-daily-wager f-daily-wager-${x.status}${pulse}`
  const badge =
    x.status === 'won'
      ? h('span', {
          class: 'badge f-daily-wager-badge',
          text: `+${x.earned} 🌿`,
          attrs: {title: 'Laurel points earned (not leaderboard score)'},
        })
      : x.status === 'placed' && x.wager
        ? h('span', {
            class: 'badge f-daily-wager-badge',
            text: x.canChange ? `${x.wager}+` : `🔒 ${x.wager}+`,
            attrs: {
              title: x.canChange ? 'Wager set' : 'Wager locked',
            },
          })
        : null
  root.append(
    h(
      'div',
      {class: 'f-daily-wager-head'},
      h('h2', {class: 'card-title', text: '🌿 Daily wager'}),
      badge,
    ),
    h('p', {
      class: 'f-daily-wager-status',
      text: statusLine(x),
      attrs: {id: 'f-daily-wager-status'},
    }),
  )
  if (x.status === 'placed' && !x.canChange && x.wager) {
    const pct = Math.min(100, Math.round((x.found / x.wager) * 100))
    const fill = h('span', {class: 'f-daily-wager-meter-fill'})
    fill.style.width = `${pct}%`
    root.append(
      h(
        'div',
        {
          class: 'f-daily-wager-meter',
          attrs: {
            role: 'progressbar',
            'aria-label': 'Wager progress',
            'aria-valuemin': '0',
            'aria-valuemax': String(x.wager),
            'aria-valuenow': String(Math.min(x.found, x.wager)),
            'aria-valuetext': `${x.found} of ${x.wager} answers found`,
          },
        },
        fill,
      ),
    )
  }
  if (x.canChange && x.playing) root.append(sliderBlock(ctx, x))
  root.hidden = false
}

/** Re-renders and keeps keyboard focus on the same control when it had it. */
function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const focusKey =
    active instanceof HTMLElement && root.contains(active)
      ? active.getAttribute('data-focus')
      : null
  renderCard(ctx)
  if (!focusKey || root.hidden) return
  const el =
    root.querySelector<HTMLElement>(`[data-focus="${focusKey}"]`) ??
    root.querySelector<HTMLElement>('[data-focus="range"]')
  if (el && !(el as HTMLButtonElement).disabled) el.focus()
}

function take(v: unknown): void {
  if (!isExtras(v)) return
  const prev = extras?.status ?? null
  extras = v
  fresh = prev === 'placed' && (v.status === 'won' || v.status === 'lost')
  if (!v.canChange) draft = null
}

// ------------------------------------------------------------------ hub panel

function totalsBlock(t: WagerTotals): HTMLElement {
  const stat = (value: string, label: string) =>
    h(
      'div',
      {class: 'f-daily-wager-stat'},
      h('span', {class: 'f-daily-wager-stat-value', text: value}),
      h('span', {class: 'f-daily-wager-stat-label muted', text: label}),
    )
  const rate = t.wagers > 0 ? `${Math.round((t.won / t.wagers) * 100)}%` : '—'
  return h(
    'div',
    {class: 'f-daily-wager-stats', attrs: {role: 'list'}},
    ...[
      stat(String(t.points), 'laurel points'),
      stat(`${t.won}–${t.lost}`, 'won–missed'),
      stat(rate, 'hit rate'),
      stat(t.bestWin > 0 ? String(t.bestWin) : '—', 'best wager won'),
      stat(String(t.streak), 'win streak'),
    ].map(el => {
      el.setAttribute('role', 'listitem')
      return el
    }),
  )
}

function recentList(recent: WagerRecentEntry[]): HTMLElement {
  if (recent.length === 0) {
    return h('p', {
      class: 'muted',
      text: 'No settled wagers yet. Place one before your first guess today.',
    })
  }
  return h(
    'ol',
    {class: 'f-daily-wager-recent', attrs: {'aria-label': 'Recent wagers'}},
    ...recent.map(e =>
      h(
        'li',
        {class: e.won ? 'is-won' : 'is-lost'},
        h('span', {class: 'f-daily-wager-recent-day', text: `Day ${e.day}`}),
        h('span', {
          class: 'f-daily-wager-recent-call',
          text: `Called ${e.wager}, found ${e.found}`,
        }),
        h('span', {
          class: 'f-daily-wager-recent-points',
          text: e.won ? `+${e.points} 🌿` : 'missed',
        }),
      ),
    ),
  )
}

const RULES = [
  `Before your first guess on today’s board, call how many answers you will find (${WAGER_MIN}–${WAGER_MAX}).`,
  'You can change or withdraw the wager until you guess; then it locks.',
  'Find at least that many and earn the wager squared in laurel points (5 → 25). Fall short and you lose nothing.',
  'Laurel points are separate from your leaderboard score.',
]

function openPanel(ctx: FeatureCtx): void {
  const body = h('div', {
    class: 'stack f-daily-wager-panel',
    attrs: {'aria-busy': 'true'},
  })
  const live = h('p', {
    class: 'muted',
    text: 'Loading your record…',
    attrs: {role: 'status'},
  })
  body.append(
    h(
      'ul',
      {class: 'f-daily-wager-rules'},
      ...RULES.map(t => h('li', {text: t})),
    ),
  )
  if (extras && extras.status !== 'none') {
    body.append(
      h('p', {class: 'f-daily-wager-status', text: statusLine(extras)}),
    )
  }
  body.append(live)
  ctx.openModal('🌿 Daily wager', body)
  if (loggedOut(ctx)) {
    live.textContent = 'Log in to keep a wager record.'
    body.removeAttribute('aria-busy')
    return
  }
  void ctx.get<WagerRecordRsp>(DailyWagerEndpoint.Record).then(rsp => {
    body.removeAttribute('aria-busy')
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      live.textContent = rsp.error.error
      return
    }
    live.replaceWith(
      h('h3', {class: 'f-daily-wager-sub', text: 'Your record'}),
      totalsBlock(rsp.data.totals),
      h('h3', {class: 'f-daily-wager-sub', text: 'Recent wagers'}),
      recentList(rsp.data.recent),
    )
  })
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '🌿',
  label: 'Daily wager',
  description: 'Call your haul, win laurels',
  badge() {
    const x = extras
    if (!x) return null
    if (x.status === 'open') return 'new'
    return x.totals && x.totals.points > 0 ? String(x.totals.points) : null
  },
  open(ctx) {
    openPanel(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-daily-wager',
      attrs: {'aria-label': 'Daily wager'},
    })
    root.hidden = true
    ctx.slots.guessExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isExtras(v)) take(v)
    else {
      extras = null
      draft = null
    }
    fresh = false
    render(ctx)
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) take(v)
    else if (extras) {
      // The hook was skipped (timeout): at least lock the picker locally.
      extras = {
        ...extras,
        canChange: false,
        playing: rsp.state.status === 'playing',
        status: extras.status === 'open' ? 'none' : extras.status,
      }
      draft = null
    }
    render(ctx)
    if (fresh && extras) {
      announce(statusLine(extras))
      ctx.toast(
        extras.status === 'won'
          ? `🌿 Wager won. +${extras.earned} laurel points.`
          : 'Wager missed. Nothing lost.',
      )
    }
    fresh = false
  },
})

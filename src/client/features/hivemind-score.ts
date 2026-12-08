// Feature "hivemind-score": a card under the ask card (once you answered today) with your
// lifetime "in sync with the crowd" percentage, average share and latest result, plus a hub
// panel with the day-by-day history (paginated) and a reset. Server:
// src/server/features/hivemind-score.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  formatShare,
  HIVEMIND_PAGE_SIZE,
  type HivemindDay,
  HivemindEndpoint,
  type HivemindExtras,
  type HivemindHistoryRsp,
  type HivemindOutcome,
  type HivemindResetRsp,
  type HivemindSummary,
  hivemindOutcomeBadge,
  hivemindOutcomeText,
  hivemindTitle,
} from '../../shared/features/hivemind-score.ts'
import {h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'hivemind-score'
const OUTCOMES: readonly HivemindOutcome[] = [
  'sync',
  'off',
  'unranked',
  'hidden',
]

let card: HTMLElement | null = null
/** Set by onAnswer so the card shows before the state reload lands. */
let answeredDay: number | null = null

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

function isSummary(v: unknown): v is HivemindSummary {
  if (!v || typeof v !== 'object') return false
  const s = v as Record<string, unknown>
  return (
    isNum(s.days) &&
    isNum(s.inSync) &&
    isNum(s.syncPct) &&
    isNum(s.avgShare) &&
    isNum(s.streak)
  )
}

function isDay(v: unknown): v is HivemindDay {
  if (!v || typeof v !== 'object') return false
  const d = v as Record<string, unknown>
  return (
    isNum(d.day) &&
    typeof d.prompt === 'string' &&
    typeof d.answer === 'string' &&
    OUTCOMES.includes(d.outcome as HivemindOutcome) &&
    (d.label === null || typeof d.label === 'string') &&
    (d.rank === null || isNum(d.rank)) &&
    isNum(d.share) &&
    (d.crowdSync === null || isNum(d.crowdSync))
  )
}

function isExtras(v: unknown): v is HivemindExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Record<string, unknown>
  return isSummary(x.summary) && (x.last === null || isDay(x.last))
}

function isHistory(v: unknown): v is HivemindHistoryRsp {
  if (!v || typeof v !== 'object') return false
  const x = v as Record<string, unknown>
  return (
    isSummary(x.summary) &&
    Array.isArray(x.items) &&
    x.items.every(isDay) &&
    isNum(x.total) &&
    (x.nextBefore === null || isNum(x.nextBefore))
  )
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see your hive-mind score.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('hivemind-score: showLoginPrompt failed', err)
  }
}

const daysText = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`

/** Horizontal meter of the in-sync percentage. */
function meter(pct: number, label: string): HTMLElement {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)))
  const fill = h('span', {class: 'f-hivemind-score-fill'})
  fill.style.width = `${clamped}%`
  return h(
    'div',
    {
      class: 'f-hivemind-score-meter',
      attrs: {
        role: 'meter',
        'aria-label': label,
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(clamped),
        'aria-valuetext': `${clamped}%`,
      },
    },
    fill,
  )
}

/** Big percentage + title + meter + totals line. */
function summaryBlock(s: HivemindSummary, compact: boolean): HTMLElement {
  if (s.days === 0) {
    return h('p', {
      class: 'muted f-hivemind-score-empty',
      text: 'Your hive-mind score starts once a day you answered closes. Check back after the next rollover.',
    })
  }
  const facts = [
    `In sync on ${s.inSync} of ${daysText(s.days)}`,
    `avg share ${formatShare(s.avgShare)}`,
  ]
  if (s.streak > 1) facts.push(`${s.streak}-day sync streak`)
  return h(
    'div',
    {class: `f-hivemind-score-summary${compact ? ' is-compact' : ''}`},
    h(
      'div',
      {class: 'f-hivemind-score-top'},
      h('span', {
        class: 'f-hivemind-score-pct',
        text: `${s.syncPct}%`,
        attrs: {'aria-hidden': 'true'},
      }),
      h(
        'span',
        {class: 'f-hivemind-score-title'},
        h('span', {class: 'visually-hidden', text: `${s.syncPct}% in sync. `}),
        hivemindTitle(s),
      ),
    ),
    meter(s.syncPct, 'Days in sync with the crowd'),
    h('p', {class: 'muted f-hivemind-score-facts', text: facts.join(' · ')}),
  )
}

function lastLine(d: HivemindDay): HTMLElement {
  return h(
    'p',
    {class: 'f-hivemind-score-last'},
    h('span', {
      class: `badge f-hivemind-score-chip is-${d.outcome}`,
      text: hivemindOutcomeBadge(d.outcome),
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {
      text: ` Day ${d.day}: “${d.label ?? d.answer}” · ${hivemindOutcomeText(d)}`,
    }),
  )
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  const state = ctx.state()
  const x = ctx.extras<unknown>(ID)
  const answered =
    !!state?.ask.myAnswer ||
    (state !== null && answeredDay !== null && answeredDay === state.ask.day)
  if (!state?.username || !answered || !isExtras(x)) {
    card.hidden = true
    card.replaceChildren()
    return
  }
  const open = h('button', {
    class: 'btn btn-ghost f-hivemind-score-open',
    text: 'Hive-mind history',
    attrs: {type: 'button', 'aria-haspopup': 'dialog'},
  })
  open.addEventListener('click', () => openPanel(ctx))
  const parts: HTMLElement[] = [
    h('h2', {
      class: 'card-title f-hivemind-score-heading',
      text: 'Hive mind',
    }),
    summaryBlock(x.summary, true),
  ]
  if (x.last) parts.push(lastLine(x.last))
  parts.push(open)
  card.replaceChildren(...parts)
  card.hidden = false
}

function dayItem(d: HivemindDay): HTMLElement {
  const headId = `f-hivemind-score-day-${d.day}`
  return h(
    'li',
    {
      class: `f-hivemind-score-item is-${d.outcome}`,
      attrs: {'aria-labelledby': headId, 'data-day': String(d.day)},
    },
    h(
      'div',
      {class: 'f-hivemind-score-head'},
      h('h3', {
        class: 'f-hivemind-score-day',
        text: `Day ${d.day}`,
        attrs: {id: headId},
      }),
      h('span', {
        class: `badge f-hivemind-score-chip is-${d.outcome}`,
        text: hivemindOutcomeBadge(d.outcome),
      }),
    ),
    d.prompt
      ? h('p', {class: 'f-hivemind-score-prompt', text: d.prompt})
      : null,
    h(
      'p',
      {class: 'f-hivemind-score-answer'},
      h('span', {class: 'visually-hidden', text: 'You answered: '}),
      h('q', {text: d.answer}),
      d.label && d.label.toLocaleLowerCase() !== d.answer.toLocaleLowerCase()
        ? h('span', {class: 'muted', text: `, grouped as ${d.label}`})
        : null,
    ),
    h('p', {
      class: 'muted f-hivemind-score-outcome',
      text: hivemindOutcomeText(d),
    }),
    d.crowdSync !== null
      ? h('p', {
          class: 'muted f-hivemind-score-crowd',
          text: `${d.crowdSync}% of answerers were in sync that day`,
        })
      : null,
  )
}

function openPanel(ctx: FeatureCtx): void {
  if (!ctx.state()?.username) {
    promptLogin(ctx)
    return
  }
  let nextBefore: number | null = null
  let total = 0
  let loading = false
  let confirmReset = false

  const status = h('p', {
    class: 'muted f-hivemind-score-status',
    text: 'Loading your hive-mind score…',
    attrs: {
      role: 'status',
      'aria-live': 'polite',
      id: 'f-hivemind-score-status',
    },
  })
  status.tabIndex = -1
  const summary = h('div', {class: 'f-hivemind-score-summary-wrap'})
  const list = h('ol', {
    class: 'f-hivemind-score-list',
    attrs: {'aria-label': 'Your days, newest first'},
  })
  list.hidden = true
  const more = h('button', {
    class: 'btn f-hivemind-score-more',
    text: 'Show older days',
    attrs: {type: 'button'},
  })
  more.hidden = true
  const reset = h('button', {
    class: 'btn btn-ghost f-hivemind-score-reset',
    text: 'Reset score',
    attrs: {type: 'button', 'aria-describedby': 'f-hivemind-score-status'},
  })
  reset.hidden = true
  const body = h(
    'div',
    {class: 'stack f-hivemind-score-panel'},
    h('p', {
      class: 'muted f-hivemind-score-intro',
      text: 'When a day closes, your answer is in sync if its group made the top board. Share is how much of the sub said the same thing.',
    }),
    summary,
    status,
    list,
    h('div', {class: 'f-hivemind-score-actions'}, more, reset),
  )
  if (!reduceMotion()) body.classList.add('is-animated')

  function update(extra?: string): void {
    const base =
      total === 0
        ? 'No scored days yet.'
        : `${daysText(total)} in your history.`
    status.textContent = extra ? `${extra} ${base}` : base
    list.hidden = list.childElementCount === 0
    more.hidden = nextBefore === null
    reset.hidden = total === 0
  }

  async function load(): Promise<void> {
    if (loading) return
    loading = true
    more.disabled = true
    const firstPage = nextBefore === null
    const q = new URLSearchParams({limit: String(HIVEMIND_PAGE_SIZE)})
    if (nextBefore !== null) q.set('before', String(nextBefore))
    try {
      const rsp = await ctx.get<HivemindHistoryRsp>(
        `${HivemindEndpoint.History}?${q}`,
      )
      if (!rsp.ok) {
        if (rsp.error.code === 'login_required') promptLogin(ctx)
        status.textContent = rsp.error.error
        return
      }
      if (!isHistory(rsp.data)) {
        status.textContent = 'Couldn’t read your hive-mind score.'
        return
      }
      if (firstPage) {
        summary.replaceChildren(summaryBlock(rsp.data.summary, false))
      }
      const rows = rsp.data.items.map(dayItem)
      list.append(...rows)
      total = rsp.data.total
      nextBefore = rsp.data.nextBefore
      update(
        firstPage
          ? undefined
          : `Showing ${list.childElementCount} of ${total}.`,
      )
      if (!firstPage) {
        const first = rows[0]
        if (first) {
          first.tabIndex = -1
          first.focus()
        }
      }
    } finally {
      loading = false
      more.disabled = false
    }
  }

  more.addEventListener('click', () => void load())
  reset.addEventListener('click', () => {
    if (!confirmReset) {
      confirmReset = true
      reset.textContent = 'Tap again to reset'
      status.textContent =
        'This forgets every scored day and your lifetime hive-mind score. Tap again to confirm.'
      setTimeout(() => {
        if (!confirmReset) return
        confirmReset = false
        reset.textContent = 'Reset score'
      }, 5000)
      return
    }
    confirmReset = false
    reset.disabled = true
    void (async () => {
      const rsp = await ctx.post<HivemindResetRsp>(HivemindEndpoint.Reset, {
        confirm: true,
      })
      reset.disabled = false
      reset.textContent = 'Reset score'
      if (!rsp.ok) {
        if (rsp.error.code === 'login_required') promptLogin(ctx)
        else ctx.toast(rsp.error.error)
        return
      }
      list.replaceChildren()
      summary.replaceChildren(summaryBlock(rsp.data.summary, false))
      total = 0
      nextBefore = null
      update('Hive-mind score reset.')
      status.focus()
      void ctx.refresh()
    })()
  })

  ctx.openModal('Hive mind', body, {wide: true})
  void load()
}

registerHubItem({
  id: ID,
  category: 'stats',
  icon: '🐝',
  label: 'Hive mind',
  description: 'How often your answers match the crowd',
  open: openPanel,
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: 'card stack f-hivemind-score-card',
      attrs: {'aria-label': 'Your hive-mind score'},
    })
    card.hidden = true
    ctx.slots.askExtra.append(card)
    renderCard(ctx)
  },
  onState(state: StateRsp, ctx) {
    // Once the server confirms the answer, its own flag drives the card (so a withdrawal hides it).
    if (state.ask.myAnswer || answeredDay !== state.ask.day) answeredDay = null
    renderCard(ctx)
  },
  onAnswer(_rsp, ctx) {
    answeredDay = ctx.state()?.ask.day ?? null
    renderCard(ctx)
  },
})

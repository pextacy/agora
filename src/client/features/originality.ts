// Feature "originality" ("Original thinker"): a hub panel with the player's lifetime count of
// original thoughts (answers nobody else gave), the share of their answered days that were
// original, and their own last few unique answers. A "New" hub badge appears when a fresh
// original thought arrives. Server: src/server/features/originality.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  ORIGINALITY_MIN_ANSWERS,
  ORIGINALITY_RECENT_MAX,
  type OriginalItem,
  type OriginalityClearRsp,
  type OriginalityDayStats,
  OriginalityEndpoint,
  type OriginalityExtras,
  type OriginalityMeRsp,
  type OriginalitySeenRsp,
  thinkerTitle,
} from '../../shared/features/originality.ts'
import {plural} from '../../shared/util.ts'
import {h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'originality'

/** Set when the panel was opened, so the badge goes away without a state reload. */
let seenLocally = false

function isExtras(v: unknown): v is OriginalityExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as OriginalityExtras).originals === 'number' &&
    typeof (v as OriginalityExtras).days === 'number' &&
    typeof (v as OriginalityExtras).unseen === 'boolean'
  )
}

function isItem(v: unknown): v is OriginalItem {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as OriginalItem).day === 'number' &&
    typeof (v as OriginalItem).answer === 'string' &&
    typeof (v as OriginalItem).prompt === 'string'
  )
}

function isMe(v: unknown): v is OriginalityMeRsp {
  if (!v || typeof v !== 'object') return false
  const r = v as OriginalityMeRsp
  return (
    !!r.stats &&
    typeof r.stats.originals === 'number' &&
    typeof r.stats.days === 'number' &&
    typeof r.stats.percent === 'number' &&
    Array.isArray(r.recent) &&
    r.recent.every(isItem)
  )
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see your original thoughts.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('originality: showLoginPrompt failed', err)
  }
}

function statTile(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'f-originality-stat'},
    h('span', {class: 'f-originality-stat-value', text: value}),
    h('span', {class: 'f-originality-stat-label muted', text: label}),
  )
}

/** Accessible meter of the original share (decorative fill, values announced as text). */
function meter(percent: number): HTMLElement {
  const fill = h('span', {class: 'f-originality-meter-fill'})
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`
  if (!reduceMotion()) fill.classList.add('f-originality-animate')
  return h(
    'div',
    {
      class: 'f-originality-meter',
      attrs: {
        role: 'meter',
        'aria-label': 'Share of your answers that were original',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(percent),
        'aria-valuetext': `${percent} percent`,
      },
    },
    fill,
  )
}

function lastClosedText(d: OriginalityDayStats | null): string | null {
  if (!d) return null
  if (!d.counted) {
    return `Day ${d.day} had too few answers to count (needs ${ORIGINALITY_MIN_ANSWERS}).`
  }
  return `Day ${d.day}: ${plural(d.originals, 'answer', 'answers')} of ${d.answers} were one of a kind.`
}

function recentList(items: readonly OriginalItem[]): HTMLElement {
  if (items.length === 0) {
    return h('p', {
      class: 'muted f-originality-empty',
      text: 'No original thoughts yet. Give an answer nobody else thinks of, and it shows up here the next day.',
    })
  }
  return h(
    'ol',
    {
      class: 'f-originality-list',
      attrs: {'aria-label': 'Your latest unique answers'},
    },
    ...items.map(item =>
      h(
        'li',
        {class: 'f-originality-item'},
        h(
          'div',
          {class: 'f-originality-item-head'},
          h('span', {class: 'f-originality-day', text: `Day ${item.day}`}),
          h('span', {
            class: 'badge f-originality-chip',
            text: '✦ only you',
            attrs: {'aria-hidden': 'true'},
          }),
        ),
        item.prompt
          ? h('p', {class: 'f-originality-prompt muted', text: item.prompt})
          : null,
        h(
          'p',
          {class: 'f-originality-answer'},
          h('span', {class: 'visually-hidden', text: 'Your unique answer: '}),
          h('q', {text: item.answer}),
        ),
      ),
    ),
  )
}

function render(
  ctx: FeatureCtx,
  body: HTMLElement,
  status: HTMLElement,
  data: OriginalityMeRsp,
): void {
  const s = data.stats
  const clearBtn = h('button', {
    class: 'btn btn-ghost f-originality-clear',
    text: 'Reset my record',
    attrs: {type: 'button', 'aria-describedby': 'f-originality-status'},
  })
  let confirmClear = false
  clearBtn.addEventListener('click', () => {
    if (!confirmClear) {
      confirmClear = true
      clearBtn.textContent = 'Tap again to reset'
      status.textContent =
        'This forgets your original thoughts and stats. Tap again to confirm.'
      setTimeout(() => {
        if (!confirmClear) return
        confirmClear = false
        clearBtn.textContent = 'Reset my record'
      }, 5000)
      return
    }
    confirmClear = false
    clearBtn.disabled = true
    void (async () => {
      const rsp = await ctx.post<OriginalityClearRsp>(
        OriginalityEndpoint.Clear,
        {confirm: true},
      )
      clearBtn.disabled = false
      if (!rsp.ok) {
        clearBtn.textContent = 'Reset my record'
        if (rsp.error.code === 'login_required') promptLogin(ctx)
        else ctx.toast(rsp.error.error)
        return
      }
      render(ctx, body, status, {
        stats: {originals: 0, days: 0, percent: 0, lastDay: null},
        recent: [],
        lastClosed: data.lastClosed,
        unseen: false,
      })
      status.textContent = 'Your originality record was reset.'
      status.focus()
    })()
  })

  const summary =
    s.days === 0
      ? 'Answer the daily prompt: an answer nobody else gives earns an original thought when the day closes.'
      : `${plural(s.originals, 'original thought', 'original thoughts')} in ${plural(s.days, 'day', 'days')} of answering (${s.percent}%).`
  const closed = lastClosedText(data.lastClosed)

  const children: (HTMLElement | null)[] = [
    h(
      'div',
      {class: 'f-originality-hero'},
      h('span', {
        class: 'f-originality-glyph',
        text: '✦',
        attrs: {'aria-hidden': 'true'},
      }),
      h(
        'div',
        {class: 'f-originality-hero-text'},
        h('p', {class: 'f-originality-title', text: thinkerTitle(s)}),
        h('p', {class: 'muted f-originality-summary', text: summary}),
      ),
    ),
    h(
      'div',
      {class: 'f-originality-stats'},
      statTile(String(s.originals), 'original thoughts'),
      statTile(`${s.percent}%`, 'of your days'),
      statTile(String(s.days), 'days counted'),
    ),
    meter(s.percent),
    h('h3', {
      class: 'f-originality-heading',
      text: `Your last ${ORIGINALITY_RECENT_MAX} unique answers`,
    }),
    recentList(data.recent),
    closed ? h('p', {class: 'muted f-originality-note', text: closed}) : null,
    h('p', {
      class: 'muted f-originality-note',
      text: 'Only you can see this list. Answers merged or removed by moderators do not count.',
    }),
    s.days > 0
      ? h('div', {class: 'row f-originality-actions'}, clearBtn)
      : null,
    status,
  ]
  body.replaceChildren(...children.filter((c): c is HTMLElement => c !== null))
}

async function markSeen(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.post<OriginalitySeenRsp>(OriginalityEndpoint.Seen, {})
  if (!rsp.ok) console.error('originality: marking seen failed', rsp.error)
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const status = h('p', {
    class: 'muted f-originality-status',
    text: 'Loading…',
    attrs: {
      id: 'f-originality-status',
      role: 'status',
      'aria-live': 'polite',
      tabindex: '-1',
    },
  })
  const body = h(
    'div',
    {class: 'stack f-originality', attrs: {'aria-busy': 'true'}},
    status,
  )
  ctx.openModal('Original thinker', body, {wide: true})
  void (async () => {
    const rsp = await ctx.get<OriginalityMeRsp>(OriginalityEndpoint.Me)
    body.removeAttribute('aria-busy')
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      status.textContent = rsp.error.error
      return
    }
    if (!isMe(rsp.data)) {
      status.textContent = 'Couldn’t read your originality record.'
      return
    }
    status.textContent = ''
    render(ctx, body, status, rsp.data)
    if (rsp.data.unseen) {
      seenLocally = true
      status.textContent = 'New original answer.'
      void markSeen(ctx)
    }
  })()
}

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '✦',
  label: 'Original thinker',
  description: 'Answers only you gave',
  visible(ctx) {
    return !loggedOut(ctx)
  },
  badge(ctx) {
    if (seenLocally) return null
    const x = ctx.extras<unknown>(ID)
    return isExtras(x) && x.unseen ? 'New' : null
  },
  open: openPanel,
})

registerFeature({
  id: ID,
  onState(state: StateRsp, ctx) {
    // A new original thought after the panel was opened (next rollover) shows the badge again.
    const x = ctx.extras<unknown>(ID)
    if (state.username && isExtras(x) && !x.unseen) seenLocally = false
  },
})

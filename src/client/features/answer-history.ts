// Feature "answer-history": hub panel "My answers" listing every answer the player submitted,
// newest first, with where it ranked once the day closed. Paginated ("Show older"), each entry
// can be removed, and the whole list cleared. Server: src/server/features/answer-history.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  ANSWER_HISTORY_PAGE_SIZE,
  type AnswerHistoryClearRsp,
  AnswerHistoryEndpoint,
  type AnswerHistoryExtras,
  type AnswerHistoryItem,
  type AnswerHistoryListRsp,
  type AnswerHistoryRemoveRsp,
  type AnswerOutcome,
  outcomeBadge,
  outcomeText,
} from '../../shared/features/answer-history.ts'
import {h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'answer-history'

/** Cleared locally when the panel opens, so the hub badge goes away without a state reload. */
let seenLocally = false

function isExtras(v: unknown): v is AnswerHistoryExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as AnswerHistoryExtras).count === 'number' &&
    typeof (v as AnswerHistoryExtras).unseen === 'boolean'
  )
}

function isOutcome(v: unknown): v is AnswerOutcome {
  if (!v || typeof v !== 'object') return false
  const o = v as {status?: unknown} & Record<string, unknown>
  if (o.status === 'ranked') {
    return (
      typeof o.label === 'string' &&
      typeof o.rank === 'number' &&
      typeof o.share === 'number' &&
      typeof o.onBoard === 'boolean'
    )
  }
  return (
    o.status === 'pending' ||
    o.status === 'seeded' ||
    o.status === 'unranked' ||
    o.status === 'unknown'
  )
}

function isItem(v: unknown): v is AnswerHistoryItem {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<AnswerHistoryItem>
  return (
    typeof x.day === 'number' &&
    typeof x.prompt === 'string' &&
    typeof x.answer === 'string' &&
    typeof x.at === 'number' &&
    isOutcome(x.outcome)
  )
}

function isList(v: unknown): v is AnswerHistoryListRsp {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<AnswerHistoryListRsp>
  return (
    Array.isArray(x.items) &&
    x.items.every(isItem) &&
    typeof x.total === 'number' &&
    (x.nextBefore === null || typeof x.nextBefore === 'number')
  )
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see your answers.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('answer-history: showLoginPrompt failed', err)
  }
}

function dateText(ms: number): string {
  if (!ms) return ''
  try {
    return new Date(ms).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return ''
  }
}

function answersText(n: number): string {
  return `${n} ${n === 1 ? 'answer' : 'answers'}`
}

/** Tone class for the outcome chip. */
function tone(o: AnswerOutcome): string {
  if (o.status === 'ranked') {
    return o.onBoard ? 'is-board' : 'is-ranked'
  }
  return `is-${o.status}`
}

function openPanel(ctx: FeatureCtx): void {
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  seenLocally = true
  let total = 0
  let nextBefore: number | null = null
  let loading = false
  let confirmClear = false

  const status = h('p', {
    class: 'muted f-answer-history-status',
    text: 'Loading your answers…',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const list = h('ol', {
    class: 'f-answer-history-list',
    attrs: {'aria-label': 'Your answers, newest first'},
  })
  list.hidden = true
  const more = h('button', {
    class: 'btn f-answer-history-more',
    text: 'Show older answers',
    attrs: {type: 'button'},
  })
  more.hidden = true
  const clearBtn = h('button', {
    class: 'btn btn-ghost f-answer-history-clear',
    text: 'Clear history',
    attrs: {type: 'button'},
  })
  clearBtn.hidden = true
  const body = h(
    'div',
    {class: 'stack f-answer-history-panel'},
    h('p', {
      class: 'muted f-answer-history-intro',
      text: 'Every answer you sent in, and where it ranked once the day closed.',
    }),
    status,
    list,
    h('div', {class: 'f-answer-history-actions'}, more, clearBtn),
  )
  if (!reduceMotion()) body.classList.add('is-animated')

  function updateStatus(extra?: string): void {
    const base =
      total === 0
        ? 'No answers yet. Answer today’s prompt and it will show up here.'
        : `${answersText(total)} saved.`
    status.textContent = extra ? `${extra} ${base}` : base
    list.hidden = list.childElementCount === 0
    clearBtn.hidden = total === 0
    more.hidden = nextBefore === null
  }

  function row(item: AnswerHistoryItem): HTMLElement {
    const headId = `f-answer-history-day-${item.day}`
    const date = dateText(item.at)
    const remove = h('button', {
      class: 'f-answer-history-remove',
      text: '✕',
      attrs: {
        type: 'button',
        'aria-label': `Remove your day ${item.day} answer from this list`,
        title: 'Remove from list',
      },
    })
    const li = h(
      'li',
      {
        class: 'f-answer-history-item',
        attrs: {'aria-labelledby': headId, 'data-day': String(item.day)},
      },
      h(
        'div',
        {class: 'f-answer-history-head'},
        h(
          'h3',
          {class: 'f-answer-history-day', attrs: {id: headId}},
          `Day ${item.day}`,
          date
            ? h('span', {
                class: 'muted f-answer-history-date',
                text: ` · ${date}`,
              })
            : null,
        ),
        h('span', {
          class: `badge f-answer-history-chip ${tone(item.outcome)}`,
          text: outcomeBadge(item.outcome),
          attrs: {'aria-hidden': 'true'},
        }),
        remove,
      ),
      item.prompt
        ? h('p', {class: 'f-answer-history-prompt', text: item.prompt})
        : null,
      h(
        'p',
        {class: 'f-answer-history-answer'},
        h('span', {class: 'visually-hidden', text: 'You answered: '}),
        h('q', {text: item.answer}),
      ),
      h('p', {
        class: 'muted f-answer-history-outcome',
        text: outcomeText(item.outcome),
      }),
    )
    remove.addEventListener('click', () => void removeItem(item, li, remove))
    return li
  }

  async function removeItem(
    item: AnswerHistoryItem,
    li: HTMLElement,
    btn: HTMLButtonElement,
  ): Promise<void> {
    btn.disabled = true
    const rsp = await ctx.post<AnswerHistoryRemoveRsp>(
      AnswerHistoryEndpoint.Remove,
      {day: item.day},
    )
    if (!rsp.ok) {
      btn.disabled = false
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      else ctx.toast(rsp.error.error)
      return
    }
    // Move focus somewhere sensible before the row disappears.
    const next =
      (li.nextElementSibling ?? li.previousElementSibling)?.querySelector(
        'button',
      ) ?? (nextBefore !== null ? more : null)
    li.remove()
    total = rsp.data.total
    updateStatus(`Removed day ${item.day}.`)
    if (next instanceof HTMLElement) next.focus()
    else status.focus()
  }

  async function load(): Promise<void> {
    if (loading) return
    loading = true
    more.disabled = true
    const q = new URLSearchParams({limit: String(ANSWER_HISTORY_PAGE_SIZE)})
    if (nextBefore !== null) q.set('before', String(nextBefore))
    const firstPage = nextBefore === null
    try {
      const rsp = await ctx.get<AnswerHistoryListRsp>(
        `${AnswerHistoryEndpoint.List}?${q}`,
      )
      if (!rsp.ok) {
        if (rsp.error.code === 'login_required') promptLogin(ctx)
        status.textContent = rsp.error.error
        return
      }
      if (!isList(rsp.data)) {
        status.textContent = 'Couldn’t read your answers.'
        return
      }
      const rows = rsp.data.items.map(row)
      list.append(...rows)
      total = rsp.data.total
      nextBefore = rsp.data.nextBefore
      updateStatus(
        firstPage
          ? undefined
          : `Showing ${list.childElementCount} of ${total}.`,
      )
      // Keyboard users who asked for more land on the first new entry.
      if (!firstPage) rows[0]?.querySelector('button')?.focus()
    } finally {
      loading = false
      more.disabled = false
    }
  }

  more.addEventListener('click', () => void load())
  clearBtn.addEventListener('click', () => {
    if (!confirmClear) {
      confirmClear = true
      clearBtn.textContent = 'Tap again to clear all'
      clearBtn.setAttribute('aria-describedby', status.id || '')
      status.textContent = `This removes all ${answersText(total)} from this list. Tap again to confirm.`
      setTimeout(() => {
        if (!confirmClear) return
        confirmClear = false
        clearBtn.textContent = 'Clear history'
      }, 5000)
      return
    }
    confirmClear = false
    clearBtn.disabled = true
    void (async () => {
      const rsp = await ctx.post<AnswerHistoryClearRsp>(
        AnswerHistoryEndpoint.Clear,
        {confirm: true},
      )
      clearBtn.disabled = false
      clearBtn.textContent = 'Clear history'
      if (!rsp.ok) {
        if (rsp.error.code === 'login_required') promptLogin(ctx)
        else ctx.toast(rsp.error.error)
        return
      }
      list.replaceChildren()
      total = 0
      nextBefore = null
      updateStatus('History cleared.')
      status.focus()
    })()
  })
  status.id = 'f-answer-history-status'
  status.tabIndex = -1

  ctx.openModal('My answers', body, {wide: true})
  void load()
}

registerHubItem({
  id: ID,
  category: 'stats',
  icon: '',
  label: 'My answers',
  description: 'Everything you answered and how it ranked',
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
    // A fresh unseen result after the panel was opened (e.g. the day rolled over) shows again.
    const x = ctx.extras<unknown>(ID)
    if (state.username && isExtras(x) && !x.unseen) seenLocally = false
  },
})

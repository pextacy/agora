// Feature "daily-quests": a checklist card under the guess board with today's three quests
// (progress comes from the server only), a toast + screen-reader announcement when one is
// completed, and a hub panel with the player's quest record. Server:
// src/server/features/daily-quests.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  DailyQuestsEndpoint,
  type DailyQuestsExtras,
  type DailyQuestsHistoryRsp,
  type DailyQuestsTodayRsp,
  isDailyQuestsExtras,
  type QuestId,
  type QuestTier,
  type QuestView,
} from '../../shared/features/daily-quests.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'daily-quests'

let root: HTMLElement | null = null
let extras: DailyQuestsExtras | null = null
/** Completed quest ids last seen for a day: the baseline completion toasts diff against. */
let known: {day: number; done: Set<QuestId>} | null = null
/** Quest ids to highlight once after they complete. */
let fresh = new Set<QuestId>()
let loadingHistory = false
/** The ctx from mount, used by adopt() for toasts and by the hub badge. */
let ctx0: FeatureCtx | null = null

const TIER_LABEL: Record<QuestTier, string> = {
  easy: 'Easy',
  medium: 'Medium',
  hard: 'Hard',
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to track your daily quests.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('daily-quests: showLoginPrompt failed', err)
  }
}

function questSpeech(q: QuestView): string {
  const state = q.done
    ? 'done'
    : q.need > 1
      ? `${q.have} of ${q.need}`
      : 'not done yet'
  return `${q.title}, ${TIER_LABEL[q.tier].toLowerCase()}: ${state}.`
}

// ------------------------------------------------------------------ completion

/**
 * Adopts a new payload and toasts the quests it completed. Completions are found by diffing
 * against the last payload of the same day; with no baseline (first load) only the server's
 * `justCompleted` (set by a guess/finish) counts, so a page load never toasts old quests.
 */
function adopt(x: DailyQuestsExtras, fromAction: boolean): void {
  const doneNow = new Set(x.quests.filter(q => q.done).map(q => q.id))
  let newly: QuestId[]
  if (known && known.day === x.day) {
    const before = known.done
    newly = [...doneNow].filter(id => !before.has(id))
  } else {
    newly = fromAction ? x.justCompleted.filter(id => doneNow.has(id)) : []
  }
  extras = x
  known = {day: x.day, done: doneNow}
  if (newly.length === 0) return
  fresh = new Set(newly)
  const titles = newly
    .map(id => x.quests.find(q => q.id === id))
    .filter((q): q is QuestView => !!q)
  for (const q of titles) ctx0?.toast(`${q.icon} Quest complete: ${q.title}`)
  const all = x.completed >= x.total
  if (all) ctx0?.toast('🌟 All three daily quests done.')
  announce(
    `Quest complete: ${titles.map(q => q.title).join(', ')}. ${x.completed} of ${x.total} done today.`,
  )
}

// ------------------------------------------------------------------ card

function progressBar(q: QuestView): HTMLElement | null {
  if (q.need <= 1) return null
  const pct = Math.round((Math.min(q.have, q.need) / q.need) * 100)
  const fill = h('span', {class: 'f-daily-quests-bar-fill'})
  // CSSOM (not a style attribute) so a strict CSP allows it.
  fill.style.width = `${pct}%`
  return h(
    'span',
    {
      class: 'f-daily-quests-bar',
      attrs: {
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': String(q.need),
        'aria-valuenow': String(Math.min(q.have, q.need)),
        'aria-label': `${q.title} progress`,
      },
    },
    fill,
  )
}

function questItem(q: QuestView): HTMLElement {
  const isFresh = fresh.has(q.id) && !reduceMotion()
  return h(
    'li',
    {
      class: `f-daily-quests-item${q.done ? ' is-done' : ''}${isFresh ? ' f-daily-quests-fresh' : ''}`,
      attrs: {'aria-label': questSpeech(q)},
    },
    h('span', {
      class: 'f-daily-quests-check',
      text: q.done ? '✓' : '',
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {
      class: 'f-daily-quests-icon',
      text: q.icon,
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'span',
      {class: 'f-daily-quests-body', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-daily-quests-title', text: q.title}),
      h(
        'span',
        {class: 'f-daily-quests-meta'},
        h('span', {
          class: `f-daily-quests-tier f-daily-quests-tier-${q.tier}`,
          text: TIER_LABEL[q.tier],
        }),
        q.need > 1 && !q.done
          ? h('span', {
              class: 'f-daily-quests-count muted',
              text: `${q.have}/${q.need}`,
            })
          : null,
      ),
      q.done ? null : progressBar(q),
    ),
  )
}

function checklist(x: DailyQuestsExtras, label: string): HTMLElement {
  return h(
    'ul',
    {class: 'f-daily-quests-list', attrs: {'aria-label': label}},
    ...x.quests.map(questItem),
  )
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const x = extras
  const s = ctx.state()
  if (!x || !s || x.quests.length === 0) {
    root.hidden = true
    return
  }
  const all = x.completed >= x.total
  root.append(
    h(
      'div',
      {class: 'f-daily-quests-head'},
      h('h2', {class: 'card-title', text: 'Daily quests'}),
      h('span', {
        class: `badge f-daily-quests-score${all ? ' is-all' : ''}`,
        text: `${x.completed}/${x.total}`,
        attrs: {'aria-label': `${x.completed} of ${x.total} quests done`},
      }),
    ),
    checklist(x, 'Today’s quests'),
  )
  if (loggedOut(ctx)) {
    root.append(
      h('button', {
        class: 'btn btn-ghost f-daily-quests-login',
        text: 'Log in to track quests',
        attrs: {type: 'button'},
        on: {click: () => promptLogin(ctx)},
      }),
    )
  } else if (all) {
    root.append(
      h('p', {
        class: 'muted f-daily-quests-note',
        text: '🌟 All done for today. New quests with tomorrow’s board.',
      }),
    )
  } else {
    root.append(
      h('p', {
        class: 'muted f-daily-quests-note',
        text: 'Quests update as you play. New ones every day.',
      }),
    )
  }
  root.hidden = false
  fresh = new Set()
}

// ------------------------------------------------------------------ hub panel

function stat(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'f-daily-quests-stat'},
    h('span', {class: 'f-daily-quests-stat-value', text: value}),
    h('span', {class: 'f-daily-quests-stat-label muted', text: label}),
  )
}

function historyBody(rsp: DailyQuestsHistoryRsp): HTMLElement {
  const stats = h(
    'div',
    {class: 'f-daily-quests-stats'},
    stat(String(rsp.totalCompleted), 'quests done'),
    stat(
      String(rsp.perfectDays),
      rsp.perfectDays === 1 ? 'perfect day' : 'perfect days',
    ),
    stat(String(rsp.perfectRun), 'perfect run'),
  )
  const days = rsp.recent
  const strip = h(
    'ol',
    {
      class: 'f-daily-quests-days',
      attrs: {'aria-label': 'Quests completed in recent days, newest first'},
    },
    ...days.map(d =>
      h(
        'li',
        {
          class: `f-daily-quests-day f-daily-quests-day-${Math.max(0, Math.min(3, d.completed))}`,
          attrs: {
            'aria-label': `Day ${d.day}: ${d.completed} of 3`,
            title: `Day ${d.day}: ${d.completed}/3`,
          },
        },
        h('span', {
          class: 'f-daily-quests-day-n',
          text: String(d.completed),
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    ),
  )
  return h(
    'div',
    {class: 'stack f-daily-quests-panel'},
    stats,
    rsp.today
      ? h(
          'section',
          {
            class: 'stack',
            attrs: {'aria-labelledby': 'f-daily-quests-today-h'},
          },
          h('h3', {
            class: 'f-daily-quests-sub',
            text: `Today · ${rsp.today.completed}/${rsp.today.total}`,
            attrs: {id: 'f-daily-quests-today-h'},
          }),
          checklist(rsp.today, 'Today’s quests'),
        )
      : null,
    days.length > 0
      ? h(
          'section',
          {
            class: 'stack',
            attrs: {'aria-labelledby': 'f-daily-quests-recent-h'},
          },
          h('h3', {
            class: 'f-daily-quests-sub',
            text: `Last ${plural(days.length, 'day', 'days')}`,
            attrs: {id: 'f-daily-quests-recent-h'},
          }),
          strip,
        )
      : null,
    h('p', {
      class: 'muted f-daily-quests-note',
      text: 'Three quests a day: one easy, one medium, one hard. Your record is kept while you keep playing (inactive records expire after 30 days).',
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
      class: 'f-daily-quests-modal',
      attrs: {'aria-live': 'polite', 'aria-busy': 'true'},
    },
    h('p', {class: 'muted', text: 'Loading your quests…'}),
  )
  ctx.openModal('Daily quests', body)
  const rsp = await ctx.get<DailyQuestsHistoryRsp>(DailyQuestsEndpoint.History)
  loadingHistory = false
  clear(body)
  body.setAttribute('aria-busy', 'false')
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    body.append(h('p', {class: 'muted', text: rsp.error.error}))
    return
  }
  if (rsp.data.today && isDailyQuestsExtras(rsp.data.today)) {
    const cur = ctx.state()
    // Keep the card in sync when the panel is opened on today's post.
    if (cur?.isCurrentDay && rsp.data.today.day === cur.day) {
      adopt(rsp.data.today, false)
      renderCard(ctx)
    }
  }
  body.append(historyBody(rsp.data))
}

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🗺️',
  label: 'Quests',
  description: 'Daily quests & your record',
  badge: () => {
    const x = extras
    return x && x.completed < x.total && ctx0 && !loggedOut(ctx0)
      ? `${x.completed}/${x.total}`
      : null
  },
  open: ctx => void openHistory(ctx),
})

// ------------------------------------------------------------------ registration

registerFeature({
  id: ID,
  mount(ctx) {
    ctx0 = ctx
    root = h('section', {
      class: 'card stack f-daily-quests',
      attrs: {'aria-label': 'Daily quests'},
    })
    root.hidden = true
    ctx.slots.guessExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isDailyQuestsExtras(v)) adopt(v, false)
    else extras = null
    renderCard(ctx)
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isDailyQuestsExtras(v)) adopt(v, true)
    renderCard(ctx)
  },
  onAnswer(_rsp, ctx) {
    const x = extras
    if (!x || loggedOut(ctx)) return
    if (!x.quests.some(q => q.id === 'answer' && !q.done)) return
    void ctx
      .get<DailyQuestsTodayRsp>(DailyQuestsEndpoint.Today)
      .then(rsp => {
        if (!rsp.ok || !rsp.data.today) return
        if (!isDailyQuestsExtras(rsp.data.today)) return
        if (rsp.data.today.day !== x.day) return
        adopt(rsp.data.today, true)
        renderCard(ctx)
      })
      .catch(err => console.error('daily-quests: refresh failed', err))
  },
})

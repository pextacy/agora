// Feature "on-this-day": "One week ago r/sub said..." A card under the results (once the game is
// over) and a hub panel showing the real boards from 7 and 30 days ago, with a link into archive
// practice. Server: src/server/features/on-this-day.ts.
import {
  agoText,
  ON_THIS_DAY_ID,
  OnThisDayEndpoint,
  type OnThisDayEntry,
  type OnThisDayRsp,
  toArchiveDay,
} from '../../shared/features/on-this-day.ts'
import {clear, h} from '../dom.ts'
import {openArchivePractice} from './archive.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = ON_THIS_DAY_ID
const C = 'f-on-this-day'

let box: HTMLElement | null = null
/** Current day the card was loaded for; avoids refetching on every state refresh. */
let loadedFor = -1
let data: OnThisDayRsp | null = null
/** Separate flags: a card load in flight must not swallow a hub-panel open (and back). */
let cardLoading = false
let panelLoading = false

function entryEl(
  ctx: FeatureCtx,
  e: OnThisDayEntry,
  sub: string,
  close?: () => void,
): HTMLElement {
  const list = h('ol', {class: `${C}-tiles`})
  for (const t of e.tiles) {
    list.append(
      h(
        'li',
        {
          class: `${C}-tile`,
          attrs: {'aria-label': `Number ${t.rank}: ${t.label}, ${t.share}%`},
        },
        h('span', {
          class: `${C}-rank`,
          text: `#${t.rank}`,
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: `${C}-label`,
          text: t.label,
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: `${C}-share`,
          text: `${t.share}%`,
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    )
  }
  return h(
    'section',
    {
      class: `${C}-entry`,
      attrs: {'aria-label': `${agoText(e.ago)}, Day ${e.day}`},
    },
    h('p', {
      class: `${C}-lead`,
      text: `${agoText(e.ago)} r/${sub} said...`,
    }),
    h('p', {class: `${C}-prompt`, text: e.prompt}),
    list,
    h(
      'div',
      {class: `${C}-foot`},
      h('span', {
        class: 'muted',
        text: `Day ${e.day} · ${e.totalAnswers.toLocaleString('en-US')} answers`,
      }),
      h('button', {
        class: `btn btn-ghost ${C}-practice`,
        text: 'Practice this board',
        attrs: {
          type: 'button',
          'aria-label': `Practice the board from Day ${e.day}`,
        },
        on: {
          click: () => {
            close?.()
            openArchivePractice(ctx, toArchiveDay({...e, seeded: false}))
          },
        },
      }),
    ),
  )
}

function cardBody(
  ctx: FeatureCtx,
  d: OnThisDayRsp,
  close?: () => void,
): HTMLElement {
  const wrap = h('div', {class: `${C}-body stack`})
  if (d.entries.length === 0) {
    wrap.append(
      h('p', {
        class: 'muted',
        text: 'Nothing to look back on yet. Boards from a week and a month ago show up here once real answers built them.',
      }),
    )
    return wrap
  }
  for (const e of d.entries) wrap.append(entryEl(ctx, e, d.subreddit, close))
  return wrap
}

async function load(ctx: FeatureCtx): Promise<OnThisDayRsp | null> {
  const rsp = await ctx.get<OnThisDayRsp>(OnThisDayEndpoint.Card)
  if (!rsp.ok) {
    console.error(`${ID}: ${rsp.error.error}`)
    return null
  }
  return rsp.data
}

function renderCard(ctx: FeatureCtx): void {
  if (!box) {
    box = h('section', {
      class: `card ${C}`,
      attrs: {'aria-label': 'On this day'},
    })
    box.hidden = true
  }
  if (!box.isConnected) ctx.slots.resultsExtra.append(box)
  clear(box)
  if (!data || data.entries.length === 0) {
    box.hidden = true
    return
  }
  box.hidden = false
  box.append(
    h('h2', {class: `card-title ${C}-title`, text: 'On this day'}),
    cardBody(ctx, data),
  )
}

async function refreshCard(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s?.guess || s.guess.status === 'playing') {
    if (box) box.hidden = true
    return
  }
  const day = s.currentDay
  if (loadedFor === day || cardLoading) {
    renderCard(ctx)
    return
  }
  cardLoading = true
  try {
    const d = await load(ctx)
    // A failed load is retried on the next state load.
    if (d) {
      data = d
      loadedFor = day
    }
  } finally {
    cardLoading = false
  }
  renderCard(ctx)
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (panelLoading) return
  panelLoading = true
  try {
    const d = await load(ctx)
    if (!d) {
      ctx.toast('Couldn’t load past boards. Try again in a moment.')
      return
    }
    data = d
    loadedFor = ctx.state()?.currentDay ?? -1
    let close: () => void = () => {}
    const holder = h('div')
    close = ctx.openModal('On this day', holder)
    holder.append(cardBody(ctx, d, () => close()))
  } finally {
    panelLoading = false
  }
}

registerHubItem({
  id: ID,
  category: 'community',
  icon: '',
  label: 'On this day',
  description: 'What we said a week and a month ago',
  open: ctx => void openPanel(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    void refreshCard(ctx)
  },
})

// Feature "hall-of-fame": a hub panel (Menu, Hall of Fame) with one card per subreddit
// all-time record (highest score, longest streak, most perfect boards, most games played,
// fastest perfect board) naming the holder and the day, plus a "New record." toast when the
// finished game set one. Moderators get a two-step "Reset" on each held record.
// Server: src/server/features/hall-of-fame.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  FAME_META,
  type FameCategory,
  type FameRecordsRsp,
  type FameRecordView,
  type FameResetReq,
  HALL_OF_FAME_ID,
  HallOfFameEndpoint,
  isFameFinishExtras,
  speakFameValue,
} from '../../shared/features/hall-of-fame.ts'
import {pluralLocale} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = HALL_OF_FAME_ID

/** Categories set by this player in the last finished game (highlighted in the panel). */
let freshCategories = new Set<FameCategory>()

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in as a moderator to reset records.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('hall-of-fame: showLoginPrompt failed', err)
  }
}

/** Holder name. The card shows a "You" badge, so only the spoken text adds "(you)". */
function holderText(r: FameRecordView, spoken = false): string {
  if (r.value === null) return 'No record yet. Be the first.'
  const who = r.holder ? `u/${r.holder}` : 'a former player'
  return r.mine && spoken ? `${who} (you)` : who
}

function speech(r: FameRecordView): string {
  const label = FAME_META[r.category].label
  if (r.value === null) return `${label}: no record yet.`
  const day = r.day !== null ? `, set on day ${r.day}` : ''
  return `${label}: ${speakFameValue(r.category, r.value)} by ${holderText(r, true)}${day}.`
}

// ------------------------------------------------------------------ panel

type Panel = {
  ctx: FeatureCtx
  body: HTMLElement
  status: HTMLElement
  data: FameRecordsRsp | null
  /** Category whose reset is awaiting the second click. */
  confirming: FameCategory | null
  busy: boolean
  closed: boolean
}

function say(p: Panel, text: string): void {
  p.status.textContent = ''
  setTimeout(() => {
    p.status.textContent = text
  }, 60)
}

function resetButton(p: Panel, r: FameRecordView): HTMLElement | null {
  if (!p.data?.canModerate || r.value === null) return null
  const label = FAME_META[r.category].label
  const confirming = p.confirming === r.category
  return h('button', {
    class: `btn ${confirming ? 'btn-primary' : 'btn-ghost'} f-hall-of-fame-reset`,
    text: confirming ? 'Confirm reset' : 'Reset',
    attrs: {
      type: 'button',
      'aria-label': confirming
        ? `Confirm: reset the ${label} record`
        : `Reset the ${label} record`,
      ...(p.busy ? {disabled: ''} : {}),
    },
    on: {
      click: () => {
        if (!confirming) {
          p.confirming = r.category
          render(p)
          say(p, `Press Confirm reset to clear the ${label} record.`)
          return
        }
        void reset(p, r.category)
      },
      keydown: ev => {
        if (ev.key === 'Escape' && confirming) {
          ev.stopPropagation()
          p.confirming = null
          render(p)
        }
      },
    },
  })
}

function card(p: Panel, r: FameRecordView): HTMLElement {
  const meta = FAME_META[r.category]
  const fresh = freshCategories.has(r.category) && r.mine
  const cls = [
    'f-hall-of-fame-card',
    r.value === null ? 'is-vacant' : '',
    r.mine ? 'is-mine' : '',
    fresh && !reduceMotion() ? 'f-hall-of-fame-fresh' : '',
  ]
    .filter(Boolean)
    .join(' ')
  return h(
    'li',
    {class: cls, attrs: {'aria-label': speech(r)}},
    h(
      'div',
      {class: 'f-hall-of-fame-card-head', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-hall-of-fame-label', text: meta.label}),
      r.mine
        ? h('span', {class: 'badge f-hall-of-fame-mine', text: 'You'})
        : null,
    ),
    h(
      'div',
      {class: 'f-hall-of-fame-value', attrs: {'aria-hidden': 'true'}},
      r.display,
      r.value !== null && meta.unit
        ? h('span', {class: 'f-hall-of-fame-unit muted', text: ` ${meta.unit}`})
        : null,
    ),
    h(
      'div',
      {class: 'f-hall-of-fame-holder', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-hall-of-fame-name', text: holderText(r)}),
      r.day !== null
        ? h('span', {class: 'muted f-hall-of-fame-day', text: `Day ${r.day}`})
        : null,
    ),
    resetButton(p, r),
  )
}

function meLine(p: Panel): HTMLElement {
  const me = p.data?.me
  if (!me) {
    return h('p', {
      class: 'muted f-hall-of-fame-me',
      text: 'Log in and play to chase a record.',
    })
  }
  const held =
    me.held.length > 0
      ? ` You hold ${pluralLocale(me.held.length, 'record', 'records', 'en-US')}.`
      : ''
  return h('p', {
    class: 'f-hall-of-fame-me',
    text: `Your last 30 days: ${pluralLocale(me.games, 'game', 'games', 'en-US')}, ${pluralLocale(me.perfect, 'perfect board', 'perfect boards', 'en-US')}.${held}`,
  })
}

function render(p: Panel): void {
  if (p.closed) return
  clear(p.body)
  if (!p.data) {
    p.body.append(h('p', {class: 'muted', text: 'Loading records…'}))
    return
  }
  p.body.append(
    h('p', {
      class: 'muted f-hall-of-fame-intro',
      text: `All-time records of r/${p.ctx.state()?.subreddit ?? 'this community'}. Ties keep the first holder. Fastest counts perfect boards, timed from your first guess.`,
    }),
    h(
      'ul',
      {
        class: 'f-hall-of-fame-grid',
        attrs: {'aria-label': 'Hall of Fame records'},
      },
      ...p.data.records.map(r => card(p, r)),
    ),
    meLine(p),
  )
}

async function load(p: Panel): Promise<void> {
  const rsp = await p.ctx.get<FameRecordsRsp>(HallOfFameEndpoint.Records)
  if (p.closed) return
  if (!rsp.ok) {
    clear(p.body)
    const retry = h('button', {
      class: 'btn btn-ghost',
      text: 'Try again',
      attrs: {type: 'button'},
      on: {click: () => void load(p)},
    })
    p.body.append(
      h('p', {class: 'muted', text: rsp.error.error}),
      h('div', {class: 'row'}, retry),
    )
    say(p, rsp.error.error)
    return
  }
  p.data = rsp.data
  render(p)
  freshCategories = new Set()
}

async function reset(p: Panel, category: FameCategory): Promise<void> {
  if (p.busy) return
  if (p.ctx.state()?.username === null) {
    promptLogin(p.ctx)
    return
  }
  p.busy = true
  render(p)
  const body: FameResetReq = {category, confirm: true}
  const rsp = await p.ctx.post<FameRecordsRsp>(HallOfFameEndpoint.Reset, body)
  p.busy = false
  p.confirming = null
  if (p.closed) return
  const label = FAME_META[category].label
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(p.ctx)
    else p.ctx.toast(rsp.error.error)
    render(p)
    return
  }
  p.data = rsp.data
  render(p)
  p.ctx.toast(`${label} record reset.`)
  say(p, `${label} record reset.`)
}

function openPanel(ctx: FeatureCtx): void {
  const status = h('p', {
    class: 'visually-hidden f-hall-of-fame-status',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const body = h('div', {class: 'f-hall-of-fame-body'})
  const p: Panel = {
    ctx,
    body,
    status,
    data: null,
    confirming: null,
    busy: false,
    closed: false,
  }
  const content = h('div', {class: 'f-hall-of-fame'}, status, body)
  render(p)
  ctx.openModal('Hall of Fame', content, {
    wide: true,
    onClose: () => {
      p.closed = true
    },
  })
  void load(p)
}

// ------------------------------------------------------------------ finish toast

/** Toast text for the records a finished game set. */
export function newRecordToasts(rsp: Pick<GuessRsp, 'extras'>): string[] {
  const x = rsp.extras?.[ID]
  if (!isFameFinishExtras(x)) return []
  return x.newRecords.map(r => {
    const meta = FAME_META[r.category]
    const unit = r.category === 'fastest' ? '' : ` ${meta.unit}`
    return `New record. ${meta.label}: ${r.display}${unit}`
  })
}

registerHubItem({
  id: ID,
  category: 'community',
  icon: '',
  label: 'Hall of Fame',
  description: 'All-time records of this community',
  badge: () => (freshCategories.size > 0 ? 'New' : null),
  open(ctx) {
    openPanel(ctx)
  },
})

registerFeature({
  id: ID,
  onFinish(rsp, ctx) {
    const x = rsp.extras?.[ID]
    if (!isFameFinishExtras(x)) return
    freshCategories = new Set(x.newRecords.map(r => r.category))
    for (const t of newRecordToasts(rsp)) ctx.toast(t)
  },
})

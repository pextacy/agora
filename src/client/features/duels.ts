// Feature "duels": challenge another player by username on today's board. The hub ("✦ More")
// tile opens a panel with the W-L-D record, a challenge form (DUELS_PER_DAY per day) and the
// open/finished duels; a small card shows today's duels under the board (while playing) or the
// results (once finished). Accepting is implicit: the opponent just plays today. Server:
// src/server/features/duels.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  DUELS_ID,
  type DuelChallengeReq,
  type DuelChallengeRsp,
  DuelsEndpoint,
  type DuelsExtras,
  type DuelsListRsp,
  type DuelView,
  type DuelWithdrawReq,
  type DuelWithdrawRsp,
  normaliseUsername,
} from '../../shared/features/duels.ts'
import {announceIn, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = DUELS_ID

/** Today's duels from state / finish extras. */
let extras: DuelsExtras | null = null
/** Card under the board / results. */
let card: HTMLElement | null = null
/** Open panel (null when closed). */
let panel: {
  body: HTMLElement
  status: HTMLElement
  data: DuelsListRsp | null
  loading: boolean
  error: string | null
  busy: boolean
  draft: string
} | null = null

function isExtras(v: unknown): v is DuelsExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as DuelsExtras).loggedIn === 'boolean' &&
    Array.isArray((v as DuelsExtras).today)
  )
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to duel other players.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('duels: showLoginPrompt failed', err)
  }
}

/** Open incoming duels the viewer still has to play (hub badge). */
function waitingOnMe(x: DuelsExtras | null): number {
  if (!x || x.played) return 0
  return x.today.filter(d => d.status === 'open' && d.myScore === null).length
}

// ------------------------------------------------------------------ duel rows

function outcomeText(d: DuelView): string {
  switch (d.status) {
    case 'open':
      if (d.myScore === null && d.theirScore === null) return 'Open'
      return d.myScore === null ? 'Your move' : 'Waiting'
    case 'expired':
      return 'Expired'
    case 'withdrawn':
      return 'Withdrawn'
    case 'finished':
      return d.outcome === 'won'
        ? 'You won'
        : d.outcome === 'lost'
          ? 'You lost'
          : 'Draw'
  }
}

function outcomeClass(d: DuelView): string {
  if (d.status !== 'finished') return `is-${d.status}`
  return `is-${d.outcome ?? 'draw'}`
}

function scoreText(n: number | null): string {
  return n === null ? 'not played' : String(n)
}

/** Visible score: "120 to 95" once both played, otherwise only the side that has played. */
function scoreLine(d: DuelView): string {
  if (d.myScore !== null && d.theirScore !== null)
    return `${d.myScore} to ${d.theirScore}`
  if (d.myScore !== null) return `You: ${d.myScore}`
  if (d.theirScore !== null) return `Them: ${d.theirScore}`
  return ''
}

function detailText(d: DuelView): string {
  if (d.status === 'finished' && d.forfeit) {
    return d.outcome === 'won'
      ? `u/${d.opponent} didn’t play`
      : 'You didn’t play that day'
  }
  if (d.status === 'open') {
    if (d.myScore === null && d.theirScore !== null)
      return `u/${d.opponent} has played. Finish today’s game to settle it.`
    if (d.myScore !== null) return `Waiting for u/${d.opponent} to play today.`
    return d.outgoing
      ? `Sent. u/${d.opponent} accepts by playing today.`
      : `u/${d.opponent} challenged you. Play today’s game to answer.`
  }
  if (d.status === 'expired') return 'Neither of you played that day.'
  if (d.status === 'withdrawn') return 'Called off before anyone played.'
  return ''
}

function rowLabel(d: DuelView): string {
  const dir = d.outgoing ? 'You challenged' : 'Challenged by'
  const scores =
    d.myScore !== null || d.theirScore !== null
      ? `, you ${scoreText(d.myScore)}, them ${scoreText(d.theirScore)}`
      : ''
  return `${dir} u/${d.opponent}, day ${d.day}: ${outcomeText(d)}${scores}. ${detailText(d)}`
}

function duelRow(d: DuelView, onWithdraw?: (d: DuelView) => void): HTMLElement {
  const withdraw =
    onWithdraw && d.canWithdraw
      ? h('button', {
          class: 'btn btn-ghost f-duels-withdraw',
          text: 'Withdraw',
          attrs: {
            type: 'button',
            'aria-label': `Withdraw duel with u/${d.opponent}`,
            'data-focus': `withdraw-${d.id}`,
          },
          on: {click: () => onWithdraw(d)},
        })
      : null
  return h(
    'li',
    {
      class: `f-duels-item ${outcomeClass(d)}`,
      attrs: {'aria-label': rowLabel(d)},
    },
    h(
      'div',
      {class: 'f-duels-line', attrs: {'aria-hidden': 'true'}},
      h('span', {
        class: 'f-duels-dir',
        text: d.outgoing ? 'To' : 'From',
        attrs: {title: d.outgoing ? 'You challenged' : 'Challenged you'},
      }),
      h('span', {class: 'f-duels-name', text: `u/${d.opponent}`}),
      h('span', {
        class: 'f-duels-score',
        text: scoreLine(d),
      }),
      h('span', {
        class: `badge f-duels-chip ${outcomeClass(d)}`,
        text: outcomeText(d),
      }),
    ),
    h(
      'div',
      {class: 'f-duels-sub', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'muted f-duels-detail', text: detailText(d)}),
      withdraw,
    ),
  )
}

function duelList(
  items: readonly DuelView[],
  label: string,
  onWithdraw?: (d: DuelView) => void,
): HTMLElement {
  return h(
    'ul',
    {class: 'f-duels-list', attrs: {'aria-label': label}},
    ...items.map(d => duelRow(d, onWithdraw)),
  )
}

// ------------------------------------------------------------------ panel

async function loadPanel(ctx: FeatureCtx): Promise<void> {
  if (!panel) return
  panel.loading = true
  panel.error = null
  renderPanel(ctx)
  const rsp = await ctx.get<DuelsListRsp>(DuelsEndpoint.List)
  if (!panel) return
  panel.loading = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    panel.error = rsp.error.error
  } else {
    panel.data = rsp.data
    extras = {
      loggedIn: rsp.data.loggedIn,
      day: rsp.data.day,
      today: rsp.data.today,
      outgoingToday: rsp.data.outgoingToday,
      limit: rsp.data.limit,
      played: rsp.data.played,
    }
    renderCard(ctx)
  }
  renderPanel(ctx)
}

async function submitChallenge(ctx: FeatureCtx, raw: string): Promise<void> {
  if (!panel || panel.busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const name = normaliseUsername(raw)
  if (!name) {
    announceIn(panel.status, 'Type a Reddit username, like u/example.')
    ctx.toast('That is not a valid Reddit username.')
    return
  }
  panel.busy = true
  panel.draft = raw
  renderPanel(ctx, 'challenge')
  const body: DuelChallengeReq = {opponent: name}
  const rsp = await ctx.post<DuelChallengeRsp>(DuelsEndpoint.Challenge, body)
  if (!panel) return
  panel.busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    announceIn(panel.status, rsp.error.error)
    renderPanel(ctx, 'input')
    return
  }
  panel.draft = ''
  const msg = `Challenge sent to u/${rsp.data.duel.opponent}.`
  ctx.toast(msg)
  announceIn(
    panel.status,
    `${msg} ${rsp.data.limit - rsp.data.outgoingToday} left today.`,
  )
  await loadPanel(ctx)
  focusIn(panel?.body, 'input')
}

async function withdrawDuel(ctx: FeatureCtx, d: DuelView): Promise<void> {
  if (!panel || panel.busy) return
  panel.busy = true
  renderPanel(ctx)
  const body: DuelWithdrawReq = {id: d.id}
  const rsp = await ctx.post<DuelWithdrawRsp>(DuelsEndpoint.Withdraw, body)
  if (!panel) return
  panel.busy = false
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    announceIn(panel.status, rsp.error.error)
  } else {
    announceIn(panel.status, `Duel with u/${d.opponent} withdrawn.`)
  }
  await loadPanel(ctx)
  focusIn(panel?.body, 'input')
}

function focusIn(root: HTMLElement | null | undefined, key: string): void {
  const el = root?.querySelector<HTMLElement>(`[data-focus="${key}"]`)
  if (el && !(el as HTMLButtonElement).disabled) el.focus()
}

function challengeForm(
  ctx: FeatureCtx,
  data: DuelsListRsp | null,
): HTMLElement {
  const p = panel
  const s = ctx.state()
  const out = loggedOut(ctx)
  const notToday = !!s && !s.isCurrentDay
  const left = data ? Math.max(0, data.limit - data.outgoingToday) : null
  const none = left === 0
  const input = h('input', {
    class: 'ask-input f-duels-input',
    attrs: {
      id: 'f-duels-name',
      type: 'text',
      inputmode: 'text',
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      maxlength: '40',
      placeholder: 'u/username',
      'aria-describedby': 'f-duels-help',
      'data-focus': 'input',
    },
  })
  input.value = p?.draft ?? ''
  input.disabled = notToday || none
  input.addEventListener('input', () => {
    if (panel) panel.draft = input.value
  })
  const btn = h('button', {
    class: 'btn btn-primary f-duels-send',
    text: p?.busy ? 'Sending…' : 'Challenge',
    attrs: {type: 'submit', 'data-focus': 'challenge'},
  })
  if (p?.busy) btn.setAttribute('aria-disabled', 'true')
  btn.disabled = notToday || none
  const help = notToday
    ? 'Duels are played on today’s board. Open today’s post to challenge someone.'
    : out
      ? 'Log in to challenge another player. They accept by playing today’s game.'
      : left === null
        ? 'They accept by playing today’s game; higher final score wins.'
        : none
          ? 'You’ve sent all your challenges for today. Come back tomorrow.'
          : `${left} of ${data?.limit ?? 0} challenges left today. They accept by playing today’s game; higher final score wins.`
  const form = h(
    'form',
    {class: 'stack f-duels-form', attrs: {'aria-label': 'Challenge a player'}},
    h('label', {
      class: 'f-duels-label',
      text: 'Challenge a player',
      attrs: {for: 'f-duels-name'},
    }),
    h('div', {class: 'f-duels-row'}, input, btn),
    h('p', {
      class: 'muted f-duels-help',
      text: help,
      attrs: {id: 'f-duels-help'},
    }),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (out) {
      promptLogin(ctx)
      return
    }
    void submitChallenge(ctx, input.value)
  })
  return form
}

function recordLine(data: DuelsListRsp): HTMLElement {
  const r = data.record
  const label = `Your record: ${r.wins} won, ${r.losses} lost, ${r.draws} drawn (last 30 days).`
  return h(
    'div',
    {class: 'f-duels-record', attrs: {'aria-label': label, role: 'group'}},
    h('span', {
      class: 'f-duels-rec is-won',
      text: `${r.wins} won`,
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {class: 'muted', text: '·', attrs: {'aria-hidden': 'true'}}),
    h('span', {
      class: 'f-duels-rec is-lost',
      text: `${r.losses} lost`,
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {class: 'muted', text: '·', attrs: {'aria-hidden': 'true'}}),
    h('span', {
      class: 'f-duels-rec is-draw',
      text: `${r.draws} drawn`,
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {
      class: 'muted f-duels-rec-note',
      text: 'last 30 days',
      attrs: {'aria-hidden': 'true'},
    }),
  )
}

function renderPanel(ctx: FeatureCtx, keepFocus?: string): void {
  const p = panel
  if (!p) return
  const active = document.activeElement
  const key =
    keepFocus ??
    (active instanceof HTMLElement && p.body.contains(active)
      ? active.dataset.focus
      : undefined)
  clear(p.body)
  const data = p.data
  p.body.append(
    data ? recordLine(data) : '',
    challengeForm(ctx, data),
    p.status,
  )
  if (p.loading && !data) {
    p.body.append(h('p', {class: 'muted', text: 'Loading duels…'}))
  } else if (p.error && !data) {
    p.body.append(
      h('p', {class: 'muted', text: p.error}),
      h('button', {
        class: 'btn btn-ghost',
        text: 'Try again',
        attrs: {type: 'button', 'data-focus': 'retry'},
        on: {click: () => void loadPanel(ctx)},
      }),
    )
  } else if (data) {
    const onWithdraw = (d: DuelView) => void withdrawDuel(ctx, d)
    p.body.append(
      h('h3', {class: 'f-duels-heading', text: 'Today'}),
      data.today.length > 0
        ? duelList(data.today, 'Today’s duels', onWithdraw)
        : h('p', {class: 'muted f-duels-empty', text: 'No duels today yet.'}),
    )
    if (data.past.length > 0) {
      p.body.append(
        h('h3', {class: 'f-duels-heading', text: 'Earlier'}),
        duelList(data.past, 'Earlier duels'),
      )
    }
  }
  if (key) focusIn(p.body, key)
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const status = h('p', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const body = h('div', {class: 'stack f-duels-panel'})
  panel = {
    body,
    status,
    data: null,
    loading: true,
    error: null,
    busy: false,
    draft: '',
  }
  ctx.openModal('Duels', body, {
    onClose: () => {
      panel = null
    },
  })
  void loadPanel(ctx)
  setTimeout(() => focusIn(body, 'input'), 0)
}

// ------------------------------------------------------------------ inline card

function cardSummary(x: DuelsExtras): string {
  const finished = x.today.filter(d => d.status === 'finished')
  const won = finished.filter(d => d.outcome === 'won').length
  if (!x.played) {
    const n = x.today.filter(d => d.status === 'open').length
    return n === 1
      ? 'You have 1 duel today. Your final score counts.'
      : `You have ${n} duels today. Your final score counts.`
  }
  if (finished.length === 0)
    return 'Your score is in. Waiting for your opponents.'
  return `You won ${won} of ${finished.length} settled ${finished.length === 1 ? 'duel' : 'duels'} today.`
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  const s: StateRsp | null = ctx.state()
  const x = extras
  clear(card)
  const live = x?.today.filter(d => d.status !== 'withdrawn') ?? []
  if (!s?.isCurrentDay || !s.guess || !x?.loggedIn || live.length === 0) {
    card.hidden = true
    return
  }
  const over = s.guess.status !== 'playing'
  const slot = over ? ctx.slots.resultsExtra : ctx.slots.guessExtra
  if (card.parentElement !== slot) slot.append(card)
  card.classList.toggle('f-duels-anim', !reduceMotion())
  card.append(
    h(
      'div',
      {class: 'f-duels-head'},
      h('h2', {class: 'card-title', text: 'Duels'}),
      h('button', {
        class: 'btn btn-ghost f-duels-open',
        text: over ? 'Challenge more' : 'View all',
        attrs: {type: 'button', 'aria-haspopup': 'dialog'},
        on: {click: () => openPanel(ctx)},
      }),
    ),
    h('p', {class: 'muted f-duels-summary', text: cardSummary(x)}),
    over ? duelList(live, 'Today’s duels') : '',
  )
  card.hidden = false
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'play',
  icon: '⚔️',
  label: 'Duels',
  description: 'Challenge a player on today’s board',
  badge: () => {
    const n = waitingOnMe(extras)
    return n > 0 ? String(n) : null
  },
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: 'card stack f-duels-card',
      attrs: {'aria-label': 'Today’s duels'},
    })
    card.hidden = true
    ctx.slots.guessExtra.append(card)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    renderCard(ctx)
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) extras = v
    renderCard(ctx)
  },
  onFinish(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (!isExtras(v)) return
    extras = v
    renderCard(ctx)
    const settled = v.today.filter(d => d.status === 'finished')
    const won = settled.filter(d => d.outcome === 'won').length
    if (settled.length > 0) {
      ctx.toast(`Duels: you won ${won} of ${settled.length}.`)
    } else if (v.today.some(d => d.status === 'open')) {
      ctx.toast('Your duel score is locked in.')
    }
  },
})

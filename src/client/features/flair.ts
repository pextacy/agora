// Feature "flair":
// #33 Streak flair rewards: toast when a streak milestone (3/7/14/30) sets a new flair, plus a
//     small "flair rewards" card after the game with the next milestone and an opt-out switch.
// #34 Citizen of the Week: header banner ("🏛️ Citizen of the Week: u/x") opening a modal with
//     the podium, recent citizens, how it is picked and the player's flair settings.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  type CitizenHistoryRsp,
  type CitizenView,
  FLAIR_ID,
  FLAIR_MILESTONES,
  type FlairAward,
  type FlairMe,
  type FlairPrefsRsp,
  type FlairState,
  isCitizenFlairText,
  streakFlairText,
} from '../../shared/features/flair.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = FLAIR_ID
const SEEN_CITIZEN_KEY = `${ID}:seen-citizen`

let ctxRef: FeatureCtx | null = null
let current: FlairState | null = null
let banner: HTMLElement | null = null
let card: HTMLElement | null = null

function asState(v: unknown): FlairState | null {
  return v && typeof v === 'object' && 'enabled' in v && 'citizen' in v
    ? (v as FlairState)
    : null
}

function days(n: number): string {
  return plural(n, 'day', 'days')
}

function dayRange(c: CitizenView): string {
  const range =
    c.fromDay === c.toDay
      ? `Day ${c.fromDay}`
      : `Days ${c.fromDay} to ${c.toDay}`
  return c.label ? `${range} · ${c.label}` : range
}

function points(c: {score: number; games: number}): string {
  return `${plural(c.score, 'pt', 'pts')} over ${plural(c.games, 'game', 'games')}`
}

// ------------------------------------------------------------------ header banner (#34)

function renderBanner(): void {
  if (!banner) return
  const c = current?.citizen ?? null
  clear(banner)
  if (!c) {
    banner.hidden = true
    return
  }
  banner.hidden = false
  banner.classList.toggle('f-flair-banner-you', c.isYou)
  const who = c.isYou ? 'You are' : `u/${c.username}`
  const label = c.isYou
    ? `You are this week’s Citizen of the Week with ${points(c)}. Open details`
    : `Citizen of the Week: u/${c.username}, ${points(c)}. Open details`
  banner.setAttribute('aria-label', label)
  banner.title = 'Citizen of the Week: details'
  banner.append(
    h(
      'span',
      {class: 'f-flair-banner-text'},
      h('span', {class: 'f-flair-banner-kicker', text: 'Citizen of the Week'}),
      h('span', {class: 'f-flair-banner-name', text: who}),
    ),
    h('span', {class: 'f-flair-banner-score', text: `${c.score} pts`}),
  )
}

function celebrateCitizen(ctx: FeatureCtx): void {
  const c = current?.citizen
  if (!c?.isYou) return
  if (loadLocal<string>(SEEN_CITIZEN_KEY, '') === c.week) return
  saveLocal(SEEN_CITIZEN_KEY, c.week)
  setTimeout(
    () => ctx.toast(`You’re this week’s Citizen of the Week (${points(c)}).`),
    900,
  )
  if (banner && !reduceMotion()) {
    banner.classList.remove('f-flair-glow')
    void banner.offsetWidth
    banner.classList.add('f-flair-glow')
  }
}

// ------------------------------------------------------------------ results card (#33)

function milestoneChips(me: FlairMe | null): HTMLElement {
  const row = h('ol', {
    class: 'f-flair-steps',
    attrs: {'aria-label': 'Streak flair milestones'},
  })
  for (const m of FLAIR_MILESTONES) {
    const earned = (me?.milestone ?? 0) >= m
    row.append(
      h(
        'li',
        {
          class: `f-flair-step${earned ? ' f-flair-step-earned' : ''}`,
          attrs: {
            'aria-label': `${m}-day streak: ${earned ? 'reached' : 'not reached yet'}`,
          },
        },
        h('span', {text: `${m}d`}),
      ),
    )
  }
  return row
}

function statusLine(x: FlairState): string {
  const me = x.me
  if (!me) return 'Log in to earn flair for daily streaks.'
  if (me.optedOut)
    return 'You turned Agora flair off. Your flair is left alone.'
  if (me.ourFlair) {
    const next =
      me.next !== null &&
      me.daysToNext !== null &&
      !isCitizenFlairText(me.ourFlair)
        ? ` · next: ${me.next}-day flair in ${days(me.daysToNext)}`
        : ''
    return `Your flair: ${me.ourFlair}${next}`
  }
  if (me.customFlair) {
    return 'You have your own flair, so Agora won’t replace it.'
  }
  if (me.next !== null && me.daysToNext !== null) {
    return `Play ${days(me.daysToNext)} in a row to earn “${streakFlairText(me.next)}”.`
  }
  return 'Every streak flair earned. Keep it going.'
}

function renderCard(): void {
  if (!card) return
  const x = current
  const st = ctxRef?.state()
  const over = st?.guess && st.guess.status !== 'playing'
  clear(card)
  // Only for communities with flair rewards on, once the game is over.
  if (!x?.enabled || !over) {
    card.hidden = true
    return
  }
  card.hidden = false
  card.append(
    h(
      'div',
      {class: 'f-flair-card-head'},
      h('h3', {class: 'card-title f-flair-card-title', text: 'Streak flair'}),
      h('button', {
        class: 'btn btn-ghost f-flair-more',
        text: 'Details',
        attrs: {type: 'button', 'aria-haspopup': 'dialog'},
        on: {click: () => openDetails()},
      }),
    ),
    milestoneChips(x.me),
    h('p', {
      class: 'f-flair-status',
      text: statusLine(x),
      attrs: {'aria-live': 'polite'},
    }),
  )
}

// ------------------------------------------------------------------ details modal

function podiumList(c: CitizenView): HTMLElement {
  const list = h('ol', {
    class: 'f-flair-podium',
    attrs: {'aria-label': 'Top 3 this week'},
  })
  c.podium.forEach((p, i) => {
    list.append(
      h(
        'li',
        {class: 'f-flair-podium-row'},
        h('span', {
          class: 'f-flair-podium-medal',
          text: `${i + 1}.`,
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {class: 'f-flair-podium-name', text: `u/${p.username}`}),
        h('span', {class: 'f-flair-podium-pts muted', text: points(p)}),
      ),
    )
  })
  return list
}

function citizenSection(c: CitizenView | null): HTMLElement {
  if (!c) {
    return h(
      'section',
      {class: 'f-flair-section'},
      h('p', {
        class: 'muted',
        text: 'No Citizen of the Week yet. The first one is crowned on Sunday from the last 7 days of play.',
      }),
    )
  }
  return h(
    'section',
    {
      class: 'f-flair-section f-flair-hero',
      attrs: {'aria-label': 'This week’s citizen'},
    },
    h('p', {
      class: 'f-flair-hero-name',
      text: c.isYou ? `u/${c.username} (you)` : `u/${c.username}`,
    }),
    h('p', {class: 'f-flair-hero-meta', text: `${points(c)} · ${dayRange(c)}`}),
    c.podium.length > 1 ? podiumList(c) : null,
  )
}

function pastSection(past: CitizenView[]): HTMLElement | null {
  if (past.length === 0) return null
  const list = h('ul', {class: 'f-flair-past'})
  for (const p of past) {
    list.append(
      h(
        'li',
        {class: 'f-flair-past-row'},
        h('span', {
          class: 'f-flair-past-name',
          text: `u/${p.username}${p.isYou ? ' (you)' : ''}`,
        }),
        h('span', {class: 'muted', text: `${p.score} pts · ${dayRange(p)}`}),
      ),
    )
  }
  return h(
    'section',
    {class: 'f-flair-section'},
    h('h3', {class: 'f-flair-h', text: 'Recent citizens'}),
    list,
  )
}

function howSection(enabled: boolean): HTMLElement {
  return h(
    'section',
    {class: 'f-flair-section'},
    h('h3', {class: 'f-flair-h', text: 'How it works'}),
    h(
      'ul',
      {class: 'f-flair-how'},
      h('li', {
        text: 'Every Sunday (00:30 UTC) the player with the most leaderboard points over the last 7 game days becomes Citizen of the Week. Ties go to whoever played more games.',
      }),
      h('li', {
        text: `Streak flair: reach a ${FLAIR_MILESTONES.slice(0, -1).join(', ')} or ${FLAIR_MILESTONES.at(-1)}-day streak to get “${streakFlairText(7)}” style flair.`,
      }),
      h('li', {
        text: enabled
          ? 'Agora never replaces a flair you picked yourself, and you can switch Agora flair off below.'
          : 'Flair rewards are off in this community. The mods can turn them on in the app settings.',
      }),
    ),
  )
}

function prefsSection(x: FlairState, onChange: () => void): HTMLElement | null {
  if (!x.enabled) return null
  const sec = h(
    'section',
    {class: 'f-flair-section'},
    h('h3', {class: 'f-flair-h', text: 'Your flair'}),
  )
  if (!x.me) {
    sec.append(
      h('p', {class: 'muted', text: 'Log in to earn streak flair.'}),
      h('button', {
        class: 'btn btn-primary',
        text: 'Log in',
        attrs: {type: 'button'},
        on: {click: () => showLoginPrompt()},
      }),
    )
    return sec
  }
  const me = x.me
  const status = h('p', {
    class: 'f-flair-status',
    text: statusLine(x),
    attrs: {'aria-live': 'polite'},
  })
  const sw = h('button', {
    class: 'btn f-flair-switch',
    attrs: {
      type: 'button',
      role: 'switch',
      'aria-checked': String(!me.optedOut),
    },
    text: me.optedOut ? 'Agora flair: off' : 'Agora flair: on',
  })
  sw.addEventListener('click', async () => {
    const ctx = ctxRef
    if (!ctx || !current?.me) return
    const optOut = !current.me.optedOut
    sw.disabled = true
    const rsp = await ctx.post<FlairPrefsRsp>(`api/f/${ID}/prefs`, {optOut})
    sw.disabled = false
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') showLoginPrompt()
      ctx.toast(rsp.error.error)
      return
    }
    current = {...current, me: rsp.data.me}
    ctx.toast(prefsToast(rsp.data, optOut))
    onChange()
    renderCard()
  })
  sec.append(milestoneChips(me), status, sw)
  return sec
}

function prefsToast(r: FlairPrefsRsp, optOut: boolean): string {
  if (optOut) {
    return r.change === 'removed'
      ? 'Agora flair off. Your Agora flair was removed.'
      : 'Agora flair off. We won’t change your flair.'
  }
  if (r.change === 'set') return `Agora flair on: ${r.me.ourFlair ?? ''}`.trim()
  if (r.skipped === 'custom')
    return 'Agora flair on. You have your own flair, so we kept it.'
  if (r.skipped === 'error')
    return 'Agora flair on. Reddit didn’t accept the flair right now.'
  return 'Agora flair on.'
}

function openDetails(): void {
  const ctx = ctxRef
  if (!ctx) return
  const body = h('div', {class: 'f-flair-modal stack'})
  const pastSlot = h('div', {
    class: 'f-flair-past-slot',
    attrs: {'aria-busy': 'true'},
  })
  const render = (): void => {
    const x = current ?? {enabled: false, citizen: null, me: null}
    clear(body)
    body.append(
      citizenSection(x.citizen),
      pastSlot,
      prefsSection(x, render) ?? h('span'),
      howSection(x.enabled),
    )
  }
  render()
  pastSlot.append(
    h('p', {class: 'muted f-flair-loading', text: 'Loading recent citizens…'}),
  )
  ctx.openModal('Citizen of the Week', body)

  void ctx.get<CitizenHistoryRsp>(`api/f/${ID}/citizens`).then(rsp => {
    clear(pastSlot)
    pastSlot.removeAttribute('aria-busy')
    if (!rsp.ok) {
      pastSlot.append(
        h('p', {
          class: 'muted',
          text: 'Couldn’t load recent citizens. Try again later.',
        }),
      )
      return
    }
    // The server may know a newer pick than this view's state.
    if (current && rsp.data.current?.week !== current.citizen?.week) {
      current = {
        ...current,
        citizen: rsp.data.current,
        enabled: rsp.data.enabled,
      }
      renderBanner()
      render()
    }
    const past = pastSection(rsp.data.past)
    if (past) pastSlot.append(past)
  })
}

// ------------------------------------------------------------------ finish toast (#33)

function awardToast(a: FlairAward): string | null {
  const head = `${a.milestone}-day streak.`
  if (a.applied) return `${head} New flair: “${a.text}”`
  switch (a.skipped) {
    case 'custom':
      return `${head} You keep your own flair; we didn’t replace it.`
    case 'citizen':
      return `${head} Your Citizen of the Week flair stays this week.`
    case 'error':
      return `${head} Your flair couldn’t be updated right now.`
    case 'opted-out':
    case 'no-username':
      return null
    default:
      return head
  }
}

// ------------------------------------------------------------------ registration

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    banner = h('button', {
      class: 'f-flair-banner',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {click: () => openDetails()},
    })
    banner.hidden = true
    ctx.slots.header.append(banner)
    card = h('div', {class: 'card f-flair-card'})
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(state: StateRsp, ctx) {
    ctxRef = ctx
    current = asState(state.extras?.[ID])
    renderBanner()
    renderCard()
    celebrateCitizen(ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    const x = asState(rsp.extras?.[ID])
    if (!x) return
    current = {enabled: x.enabled, citizen: x.citizen, me: x.me}
    renderBanner()
    renderCard()
    const msg = x.award ? awardToast(x.award) : null
    // After the core finish announcement (and other features' first toasts).
    if (msg) setTimeout(() => ctx.toast(msg), 3000)
  },
})

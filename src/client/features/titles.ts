// Feature "titles": earned honorifics (Philosopher, Oracle, Marathoner...). A results-card
// summary shows the equipped title and the closest one to unlock; the hub panel ("✦ More" →
// Titles) lists every title with progress and lets the citizen equip one. A toast announces
// each newly unlocked title once. Server: src/server/features/titles.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  type EquipReq,
  type EquipRsp,
  TITLES,
  type TitleEntry,
  type TitleId,
  TitlesEndpoint,
  type TitlesExtras,
  type TitlesRsp,
  type TitlesSeenReq,
  type TitleUnlock,
  titleDef,
} from '../../shared/features/titles.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'titles'

let card: HTMLElement | null = null
let extras: TitlesExtras | null = null
/** Title ids already announced in this view (never toast twice, even if the ack fails). */
const announced = new Set<string>()
/** Panel state while the hub panel is open. */
let panel: {
  body: HTMLElement
  data: TitlesRsp | null
  busy: boolean
  close: () => void
} | null = null

function promptLogin(ctx: FeatureCtx, what: string): void {
  ctx.toast(`Log in to ${what}.`)
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('titles: showLoginPrompt failed', err)
  }
}

export function isTitlesExtras(v: unknown): v is TitlesExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as TitlesExtras).loggedIn === 'boolean' &&
    typeof (v as TitlesExtras).earned === 'number' &&
    Array.isArray((v as TitlesExtras).newly)
  )
}

function label(id: TitleId | null): string {
  const d = id ? titleDef(id) : undefined
  return d ? `${d.icon} ${d.name}` : 'No title'
}

function progressBar(
  progress: number,
  goal: number,
  name: string,
): HTMLElement {
  const pct = goal > 0 ? Math.round((Math.min(progress, goal) / goal) * 100) : 0
  const fill = h('span', {class: 'f-titles-bar-fill'})
  fill.style.width = `${pct}%`
  return h(
    'span',
    {
      class: 'f-titles-bar',
      attrs: {
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': String(goal),
        'aria-valuenow': String(Math.min(progress, goal)),
        'aria-label': `${name}: ${Math.min(progress, goal)} of ${goal}`,
      },
    },
    fill,
  )
}

// ------------------------------------------------------------------ unlock toasts

function celebrate(list: readonly TitleUnlock[], ctx: FeatureCtx): void {
  const fresh = list.filter(u => !announced.has(u.id) && titleDef(u.id))
  if (fresh.length === 0) return
  for (const u of fresh) announced.add(u.id)
  for (const u of fresh) {
    const d = titleDef(u.id)
    if (d) ctx.toast(`${d.icon} New title unlocked: ${d.name}`)
  }
  if (extras && !extras.equipped) {
    ctx.toast('Equip it from ✦ More → Titles.')
  }
  const body: TitlesSeenReq = {ids: fresh.map(u => u.id)}
  void ctx.post(TitlesEndpoint.Seen, body).catch(() => undefined)
}

// ------------------------------------------------------------------ results card

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  clear(card)
  const s = ctx.state()
  const x = extras
  const over = !!s?.guess && s.guess.status !== 'playing'
  if (!s || !x?.loggedIn || !over) {
    card.hidden = true
    return
  }
  const eq = x.equipped ? titleDef(x.equipped) : undefined
  const next = x.next ? titleDef(x.next.id) : undefined
  card.append(
    h(
      'div',
      {class: 'f-titles-head'},
      h('h2', {class: 'card-title', text: 'Your title'}),
      h('span', {
        class: 'badge f-titles-count',
        text: `${x.earned}/${x.total}`,
        attrs: {'aria-label': `${x.earned} of ${x.total} titles earned`},
      }),
    ),
    h(
      'p',
      {class: `f-titles-current${eq ? '' : ' muted'}`},
      eq
        ? h('span', {
            class: 'f-titles-icon',
            text: eq.icon,
            attrs: {'aria-hidden': 'true'},
          })
        : null,
      h('span', {
        class: 'f-titles-name',
        text: eq
          ? eq.name
          : x.earned > 0
            ? 'No title equipped'
            : 'No title yet',
      }),
    ),
  )
  if (x.next && next) {
    card.append(
      h(
        'div',
        {class: 'f-titles-next'},
        h('span', {
          class: 'muted f-titles-next-text',
          text: `Next: ${next.icon} ${next.name} · ${x.next.progress}/${x.next.goal}`,
        }),
        progressBar(x.next.progress, x.next.goal, next.name),
        h('span', {class: 'muted f-titles-hint', text: next.hint}),
      ),
    )
  }
  card.append(
    h('button', {
      class: 'btn btn-ghost f-titles-open',
      text: x.earned > 0 ? 'Choose title' : 'See all titles',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {click: () => void openPanel(ctx)},
    }),
  )
  card.hidden = false
}

// ------------------------------------------------------------------ hub panel

function option(
  ctx: FeatureCtx,
  data: TitlesRsp,
  entry: TitleEntry | null,
): HTMLElement {
  const def = entry ? titleDef(entry.id) : undefined
  const id = entry?.id ?? null
  const earned = entry === null || entry.earned !== null
  const selected = data.equipped === id
  const name = def ? def.name : 'No title'
  const desc = def
    ? earned
      ? def.description
      : def.hint
    : 'Play without an honorific.'
  const btn = h(
    'button',
    {
      class: `f-titles-option${selected ? ' is-selected' : ''}${earned ? '' : ' is-locked'}`,
      attrs: {
        type: 'button',
        role: 'radio',
        'aria-checked': String(selected),
        'data-title': id ?? '',
        tabindex: selected ? '0' : '-1',
        ...(earned ? {} : {'aria-disabled': 'true'}),
        'aria-label': `${name}${earned ? '' : ', locked'}. ${desc}${
          entry && !earned
            ? ` Progress ${entry.progress} of ${entry.goal}.`
            : ''
        }`,
      },
      on: {click: () => void equip(ctx, id, earned)},
    },
    h('span', {
      class: 'f-titles-option-icon',
      text: def ? (earned ? def.icon : '🔒') : '—',
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'span',
      {class: 'f-titles-option-text', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-titles-option-name', text: name}),
      h('span', {class: 'f-titles-option-desc muted', text: desc}),
      entry && !earned ? progressBar(entry.progress, entry.goal, name) : null,
    ),
    selected
      ? h('span', {
          class: 'f-titles-check',
          text: '✓',
          attrs: {'aria-hidden': 'true'},
        })
      : null,
  )
  return btn
}

/** Roving focus + arrow keys over the radio options (locked ones are skipped). */
function onRadioKey(ev: KeyboardEvent, group: HTMLElement): void {
  const keys = [
    'ArrowDown',
    'ArrowRight',
    'ArrowUp',
    'ArrowLeft',
    'Home',
    'End',
  ]
  if (!keys.includes(ev.key)) return
  const opts = [
    ...group.querySelectorAll<HTMLButtonElement>('.f-titles-option'),
  ].filter(b => b.getAttribute('aria-disabled') !== 'true')
  if (opts.length === 0) return
  const i = opts.indexOf(document.activeElement as HTMLButtonElement)
  let n = i
  if (ev.key === 'Home') n = 0
  else if (ev.key === 'End') n = opts.length - 1
  else if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight')
    n = (i + 1) % opts.length
  else n = (i - 1 + opts.length) % opts.length
  ev.preventDefault()
  for (const o of opts) o.tabIndex = -1
  const target = opts[n]
  if (target) {
    target.tabIndex = 0
    target.focus()
  }
}

function renderPanel(ctx: FeatureCtx, focusId?: string): void {
  if (!panel) return
  const {body, data} = panel
  clear(body)
  if (!data) {
    body.append(
      h('p', {
        class: 'muted',
        text: 'Loading titles…',
        attrs: {role: 'status'},
      }),
    )
    return
  }
  const earnedCount = data.titles.filter(t => t.earned).length
  body.append(
    h('p', {
      class: 'muted f-titles-intro',
      text: data.loggedIn
        ? `Earn titles by playing and wear one with pride. ${earnedCount} of ${TITLES.length} earned.`
        : 'Earn titles by playing and wear one with pride. Log in to start earning.',
    }),
  )
  if (!data.loggedIn) {
    body.append(
      h('button', {
        class: 'btn btn-primary',
        text: 'Log in',
        attrs: {type: 'button'},
        on: {click: () => promptLogin(ctx, 'earn titles')},
      }),
    )
  }
  const earned = data.titles.filter(t => t.earned)
  const locked = data.titles.filter(t => !t.earned)
  const group = h(
    'div',
    {
      class: `f-titles-list${panel.busy ? ' is-busy' : ''}`,
      attrs: {
        role: 'radiogroup',
        'aria-label': 'Equipped title',
        ...(panel.busy ? {'aria-busy': 'true'} : {}),
      },
      on: {keydown: ev => onRadioKey(ev, group)},
    },
    ...(data.loggedIn ? [option(ctx, data, null)] : []),
    ...earned.map(t => option(ctx, data, t)),
    ...locked.map(t => option(ctx, data, t)),
  )
  // If nothing is selected (e.g. logged out), let the first enabled option take focus.
  if (!group.querySelector('[tabindex="0"]')) {
    const first = group.querySelector<HTMLElement>(
      '.f-titles-option:not([aria-disabled="true"])',
    )
    if (first) first.tabIndex = 0
  }
  body.append(group)
  if (focusId !== undefined) {
    group
      .querySelector<HTMLElement>(`[data-title="${CSS.escape(focusId)}"]`)
      ?.focus()
  }
}

async function loadPanel(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<TitlesRsp>(TitlesEndpoint.Me)
  if (!panel) return
  if (!rsp.ok) {
    clear(panel.body)
    panel.body.append(
      h('p', {class: 'muted', text: rsp.error.error, attrs: {role: 'alert'}}),
    )
    return
  }
  panel.data = rsp.data
  renderPanel(ctx)
  panel.body
    .querySelector<HTMLElement>('.f-titles-option[tabindex="0"]')
    ?.focus()
  if (rsp.data.newly.length > 0) celebrate(rsp.data.newly, ctx)
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (panel) return
  const body = h('div', {class: 'f-titles-panel stack'})
  const close = ctx.openModal('Titles', body, {
    onClose: () => {
      panel = null
    },
  })
  panel = {body, data: null, busy: false, close}
  renderPanel(ctx)
  await loadPanel(ctx)
}

async function equip(
  ctx: FeatureCtx,
  id: TitleId | null,
  earned: boolean,
): Promise<void> {
  if (!panel?.data || panel.busy) return
  if (loggedOut(ctx) || !panel.data.loggedIn) {
    promptLogin(ctx, 'equip a title')
    return
  }
  if (!earned) {
    const d = id ? titleDef(id) : undefined
    if (d) ctx.toast(`🔒 ${d.hint}`)
    return
  }
  if (panel.data.equipped === id) return
  panel.busy = true
  renderPanel(ctx, id ?? '')
  const body: EquipReq = {id}
  const rsp = await ctx.post<EquipRsp>(TitlesEndpoint.Equip, body)
  if (!panel) return
  panel.busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx, 'equip a title')
    else ctx.toast(rsp.error.error)
    renderPanel(ctx, panel.data.equipped ?? '')
    return
  }
  panel.data = {...panel.data, equipped: rsp.data.equipped}
  if (extras) extras = {...extras, equipped: rsp.data.equipped}
  renderPanel(ctx, rsp.data.equipped ?? '')
  renderCard(ctx)
  const text = rsp.data.equipped
    ? `Title equipped: ${label(rsp.data.equipped)}`
    : 'Title removed.'
  announce(text)
  ctx.toast(text)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🎖️',
  label: 'Titles',
  description: 'Earn and wear an honorific',
  badge: ctx => {
    const x = ctx.extras<unknown>(ID)
    if (!isTitlesExtras(x) || !x.loggedIn || x.earned === 0) return null
    return String(x.earned)
  },
  open: ctx => void openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: `card stack f-titles${reduceMotion() ? ' f-titles-still' : ''}`,
      attrs: {'aria-label': 'Your title'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isTitlesExtras(v) ? v : null
    renderCard(ctx)
    if (extras?.loggedIn) celebrate(extras.newly, ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (!isTitlesExtras(v)) return
    extras = v
    renderCard(ctx)
    if (v.loggedIn) celebrate(v.newly, ctx)
  },
})

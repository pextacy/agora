// Feature "crowd-favourites": vote for the funniest rare answers of the day that just closed.
// A card under the results shows the top 3 (live standings and yesterday's frozen winners) and
// opens the ballot; the ballot is also a "✦ More" hub item. Moderators see hidden entries and a
// hide/show toggle in the ballot. Server: src/server/features/crowd-favourites.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  CROWD_FAVOURITES_ID,
  type CrowdBallotRsp,
  type CrowdEntry,
  CrowdFavouritesEndpoint,
  type CrowdFavouritesExtras,
  type CrowdStanding,
} from '../../shared/features/crowd-favourites.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = CROWD_FAVOURITES_ID

let root: HTMLElement | null = null
let extras: CrowdFavouritesExtras | null = null
let ballot: CrowdBallotRsp | null = null
let ballotBody: HTMLElement | null = null
let picks = new Set<string>()
let busy = false
/** data-focus of the ballot control to restore after a re-render. */
let focusKey: string | null = null

function isExtras(v: unknown): v is CrowdFavouritesExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    Array.isArray((v as CrowdFavouritesExtras).top) &&
    typeof (v as CrowdFavouritesExtras).open === 'boolean'
  )
}

function standings(list: readonly CrowdStanding[], label: string): HTMLElement {
  return h(
    'ol',
    {class: 'f-crowd-favourites-top', attrs: {'aria-label': label}},
    ...list.map(s =>
      h(
        'li',
        {
          class: 'f-crowd-favourites-place',
          attrs: {
            'aria-label': `Number ${s.rank}: ${s.text}, ${s.votes} ${s.votes === 1 ? 'vote' : 'votes'}`,
          },
        },
        h('span', {
          class: 'f-crowd-favourites-medal',
          text: `#${s.rank}`,
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: 'f-crowd-favourites-text',
          text: `“${s.text}”`,
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: 'f-crowd-favourites-votes muted',
          text: String(s.votes),
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    ),
  )
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to vote for crowd favourites.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('crowd-favourites: showLoginPrompt failed', err)
  }
}

// ------------------------------------------------------------------ ballot modal

function entryRow(
  ctx: FeatureCtx,
  b: CrowdBallotRsp,
  e: CrowdEntry,
): HTMLElement {
  const voted = b.voted !== null
  const inputId = `f-crowd-favourites-e-${b.entries.indexOf(e)}`
  const box = h('input', {
    class: 'f-crowd-favourites-check',
    attrs: {
      type: 'checkbox',
      id: inputId,
      value: e.id,
      'data-focus': `box-${e.id}`,
    },
  })
  box.checked = voted ? (b.voted?.includes(e.id) ?? false) : picks.has(e.id)
  box.disabled =
    voted ||
    e.yours ||
    e.hidden ||
    (!picks.has(e.id) && picks.size >= b.picksMax)
  box.addEventListener('change', () => {
    if (box.checked) picks.add(e.id)
    else picks.delete(e.id)
    renderBallot(ctx)
    document.getElementById(inputId)?.focus()
  })
  const tag = e.yours
    ? h('span', {class: 'badge f-crowd-favourites-tag', text: 'Your answer'})
    : e.hidden
      ? h('span', {class: 'badge f-crowd-favourites-tag', text: 'Hidden'})
      : null
  const modBtn = b.isMod
    ? h('button', {
        class: 'btn btn-ghost f-crowd-favourites-mod',
        text: e.hidden ? 'Show' : 'Hide',
        attrs: {
          type: 'button',
          'aria-label': `${e.hidden ? 'Show' : 'Hide'} “${e.text}”`,
          'data-focus': `mod-${e.id}`,
        },
        on: {click: () => void hide(ctx, e.id, !e.hidden)},
      })
    : null
  return h(
    'li',
    {class: `f-crowd-favourites-entry${e.hidden ? ' is-hidden' : ''}`},
    box,
    h('label', {
      class: 'f-crowd-favourites-label',
      text: e.text,
      attrs: {for: inputId},
    }),
    tag,
    modBtn,
  )
}

function renderBallot(ctx: FeatureCtx): void {
  if (!ballotBody || !ballot) return
  const active = document.activeElement
  // Keep the key across the "sending" render, where focus parks on the legend.
  if (
    active instanceof HTMLElement &&
    ballotBody.contains(active) &&
    !(focusKey && active.getAttribute('data-focus') === 'legend')
  ) {
    focusKey = active.getAttribute('data-focus') ?? 'legend'
  }
  clear(ballotBody)
  const b = ballot
  const voted = b.voted !== null
  if (b.entries.length === 0) {
    ballotBody.append(
      h('p', {
        class: 'muted',
        text: 'No ballot today. It needs rare answers from the last prompt.',
      }),
    )
    return
  }
  const submit = h('button', {
    class: 'btn btn-primary',
    text: busy
      ? 'Sending…'
      : voted
        ? 'Voted'
        : `Vote (${picks.size} of ${b.picksMax})`,
    attrs: {type: 'submit', 'data-focus': 'submit'},
  })
  submit.disabled = voted || busy || picks.size === 0
  const form = h(
    'form',
    {class: 'stack f-crowd-favourites-form'},
    h(
      'fieldset',
      {class: 'f-crowd-favourites-fieldset'},
      h('legend', {
        class: 'f-crowd-favourites-legend',
        attrs: {tabindex: '-1', 'data-focus': 'legend'},
        text: voted
          ? b.top.length > 0
            ? 'Thanks for voting. Standings so far are below.'
            : 'Thanks for voting.'
          : `Pick up to ${b.picksMax} of the funniest rare answers.`,
      }),
      h(
        'ul',
        {class: 'f-crowd-favourites-entries'},
        ...b.entries.map(e => entryRow(ctx, b, e)),
      ),
    ),
    h('div', {class: 'row'}, submit),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    void vote(ctx)
  })
  ballotBody.append(
    b.prompt
      ? h('p', {class: 'f-crowd-favourites-prompt', text: `“${b.prompt}”`})
      : '',
    form,
    voted && b.top.length > 0 ? standings(b.top, 'Standings so far') : '',
  )
  restoreBallotFocus()
}

function restoreBallotFocus(): void {
  if (!ballotBody || !focusKey) return
  const el = ballotBody.querySelector<HTMLElement>(
    `[data-focus="${CSS.escape(focusKey)}"]`,
  )
  if (el && !(el as HTMLButtonElement).disabled) el.focus()
  else ballotBody.querySelector<HTMLElement>('[data-focus="legend"]')?.focus()
  if (!busy) focusKey = null
}

async function vote(ctx: FeatureCtx): Promise<void> {
  if (busy || !ballot || picks.size === 0) return
  busy = true
  renderBallot(ctx)
  const rsp = await ctx.post<CrowdBallotRsp>(CrowdFavouritesEndpoint.Vote, {
    ids: [...picks],
  })
  busy = false
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    renderBallot(ctx)
    return
  }
  ballot = rsp.data
  picks = new Set()
  if (extras) extras = {...extras, voted: true, top: rsp.data.top}
  ctx.toast('Vote counted. Thanks.')
  announce('Vote counted.')
  renderBallot(ctx)
  render(ctx)
}

async function hide(
  ctx: FeatureCtx,
  id: string,
  hidden: boolean,
): Promise<void> {
  const rsp = await ctx.post<CrowdBallotRsp>(CrowdFavouritesEndpoint.Hide, {
    id,
    hidden,
  })
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  ballot = rsp.data
  picks.delete(id)
  if (extras) extras = {...extras, top: rsp.data.top}
  announce(hidden ? 'Entry hidden.' : 'Entry shown.')
  renderBallot(ctx)
  render(ctx)
}

async function openBallot(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s || s.username === null) {
    promptLogin(ctx)
    return
  }
  const rsp = await ctx.get<CrowdBallotRsp>(CrowdFavouritesEndpoint.Ballot)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  ballot = rsp.data
  picks = new Set()
  const wrap = h('div', {class: 'stack f-crowd-favourites-modal'})
  ballotBody = h('div', {class: 'stack'})
  wrap.append(ballotBody)
  if (rsp.data.yesterday) {
    wrap.append(
      h('h3', {
        class: 'f-crowd-favourites-sub',
        text: 'Yesterday’s favourites',
      }),
      standings(rsp.data.yesterday.top, 'Yesterday’s favourites'),
    )
  }
  renderBallot(ctx)
  ctx.openModal('Crowd favourites', wrap, {
    onClose: () => {
      ballotBody = null
      focusKey = null
    },
  })
}

// ------------------------------------------------------------------ results card

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  const x = extras
  if (!s || !x || !s.guess || s.guess.status === 'playing') {
    root.hidden = true
    return
  }
  const hasToday = x.top.length > 0
  const hasYesterday = !!x.yesterday && x.yesterday.top.length > 0
  if (!x.open && !hasToday && !hasYesterday) {
    root.hidden = true
    return
  }
  const canVote = x.open && !x.voted
  root.append(h('h2', {class: 'card-title', text: 'Crowd favourites'}))
  if (hasYesterday && x.yesterday) {
    root.append(
      h('p', {
        class: 'muted f-crowd-favourites-help',
        text: 'Yesterday the crowd picked these rare answers.',
      }),
      standings(x.yesterday.top, 'Yesterday’s favourites'),
    )
  }
  if (hasToday) {
    root.append(
      h('p', {
        class: 'muted f-crowd-favourites-help',
        text: 'Today’s votes so far:',
      }),
      standings(x.top, 'Today’s standings'),
    )
  } else if (canVote) {
    root.append(
      h('p', {
        class: 'muted f-crowd-favourites-help',
        text: 'Vote for the funniest rare answers from the last prompt. Names are never shown.',
      }),
    )
  }
  root.append(
    h(
      'div',
      {class: 'row'},
      h('button', {
        class: canVote ? 'btn btn-primary' : 'btn btn-ghost',
        text: canVote ? 'Vote now' : 'See the ballot',
        attrs: {type: 'button'},
        on: {click: () => void openBallot(ctx)},
      }),
    ),
  )
  root.hidden = false
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Crowd favourites',
  category: 'community',
  description: 'Vote for the funniest rare answers',
  badge: () => (extras?.open && !extras.voted ? 'Vote' : null),
  open: ctx => void openBallot(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-crowd-favourites',
      attrs: {'aria-label': 'Crowd favourites'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    render(ctx)
  },
  onFinish(_rsp, ctx) {
    render(ctx)
  },
})

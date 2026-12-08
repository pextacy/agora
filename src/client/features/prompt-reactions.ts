// Feature "prompt-reactions": a small card under the ask card, shown once the player answered
// ("Good question?" 👍 / 👎, one vote, tap again to clear or the other to change) with the share of
// players who liked it, plus a mod-only hub panel listing the last 30 prompts by approval.
// Server: src/server/features/prompt-reactions.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  PromptReactionsEndpoint,
  type PromptReactionsExtras,
  type PromptReactionsRow,
  type PromptReactionsSummaryRsp,
  type PromptReactionsVoteReq,
  type PromptReactionsVoteRsp,
  type Reaction,
  type ReactionTally,
  SUMMARY_DAYS,
  tallyOf,
} from '../../shared/features/prompt-reactions.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'prompt-reactions'
const ICON: Record<Reaction, string> = {up: 'Yes', down: 'No'}

let root: HTMLElement | null = null
let extras: PromptReactionsExtras | null = null
/** Mod flag from the latest state (vote responses do not carry it). */
let knownMod = false
let busy = false
/** Reaction just chosen: it pops once on the next render. */
let fresh: Reaction | null = null

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to rate the question.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('prompt-reactions: showLoginPrompt failed', err)
  }
}

export function tallyText(t: ReactionTally): string {
  if (t.total === 0 || t.percent === null) return 'No votes yet'
  return `${t.percent}% liked · ${plural(t.total, 'vote', 'votes')}`
}

function isExtras(v: unknown): v is PromptReactionsExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as PromptReactionsExtras
  return (
    typeof x.day === 'number' &&
    typeof x.up === 'number' &&
    typeof x.down === 'number' &&
    typeof x.open === 'boolean' &&
    (x.mine === null || x.mine === 'up' || x.mine === 'down')
  )
}

/** Local tally after moving this player's vote (optimistic UI). */
function moved(
  x: PromptReactionsExtras,
  next: Reaction | null,
): PromptReactionsExtras {
  let {up, down} = x
  if (x.mine === 'up') up--
  if (x.mine === 'down') down--
  if (next === 'up') up++
  if (next === 'down') down++
  return {...x, ...tallyOf(up, down), mine: next}
}

// ------------------------------------------------------------------ voting

async function vote(ctx: FeatureCtx, choice: Reaction): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const x = extras
  if (!x?.open) {
    ctx.toast('Voting on this question is closed.')
    return
  }
  // Tapping your current vote again clears it.
  const next: Reaction | null = x.mine === choice ? null : choice
  const prev = x
  busy = true
  extras = moved(x, next)
  fresh = next
  render(ctx)
  const body: PromptReactionsVoteReq = {vote: next}
  const rsp = await ctx.post<PromptReactionsVoteRsp>(
    PromptReactionsEndpoint.Vote,
    body,
  )
  busy = false
  if (!rsp.ok) {
    extras = prev
    fresh = null
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    render(ctx)
    if (rsp.error.code === 'closed') await ctx.refresh()
    return
  }
  extras = {...rsp.data.extras, isMod: knownMod}
  render(ctx)
  fresh = null
  const t = tallyText(extras)
  if (next === null) {
    announce(`Vote removed. ${t}.`)
    ctx.toast('Vote removed.')
  } else {
    announce(`You ${next === 'up' ? 'liked' : 'disliked'} this question. ${t}.`)
    ctx.toast(next === 'up' ? 'Thanks for the feedback.' : 'Noted, thanks.')
  }
}

function voteButton(
  ctx: FeatureCtx,
  x: PromptReactionsExtras,
  r: Reaction,
): HTMLButtonElement {
  const pressed = x.mine === r
  const label =
    r === 'up' ? 'I like this question' : 'I don’t like this question'
  const b = h(
    'button',
    {
      class: `btn f-prompt-reactions-btn f-prompt-reactions-${r}${pressed ? ' is-on' : ''}${pressed && fresh === r && !reduceMotion() ? ' f-prompt-reactions-pop' : ''}`,
      attrs: {
        type: 'button',
        'aria-pressed': String(pressed),
        'aria-label': pressed ? `${label} (selected, tap to clear)` : label,
        'data-focus': r,
        ...(busy || !x.open ? {'aria-disabled': 'true'} : {}),
      },
      on: {click: () => void vote(ctx, r)},
    },
    h('span', {
      class: 'f-prompt-reactions-icon',
      text: ICON[r],
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {
      class: 'f-prompt-reactions-count',
      text: String(r === 'up' ? x.up : x.down),
      attrs: {'aria-hidden': 'true'},
    }),
  )
  return b
}

function meter(t: ReactionTally): HTMLElement {
  const pct = t.percent ?? 0
  return h(
    'span',
    {class: 'f-prompt-reactions-track', attrs: {'aria-hidden': 'true'}},
    h('span', {
      class: 'f-prompt-reactions-fill',
      attrs: {style: `width:${pct}%`},
    }),
  )
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const focused =
    active instanceof HTMLElement && root.contains(active)
      ? (active.dataset.focus ?? null)
      : null
  renderCard(ctx)
  if (focused && !root.hidden) {
    root.querySelector<HTMLElement>(`[data-focus="${focused}"]`)?.focus()
  }
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  const x = extras
  const answered = !!s?.ask.myAnswer
  if (!s || !x || x.day !== s.ask.day || (!answered && x.mine === null)) {
    root.hidden = true
    return
  }
  // The tally shows once you voted (or voting closed), so it does not sway your vote.
  const showTally = x.mine !== null || !x.open
  const help = !x.open
    ? x.mine === null
      ? 'Voting on this question is closed.'
      : `Voting is closed. You ${x.mine === 'up' ? 'liked' : 'disliked'} it.`
    : x.mine === null
      ? 'Tell the mods whether this was a good question. Votes are anonymous.'
      : 'Thanks. Tap again to clear, or the other button to change.'
  root.append(
    h(
      'div',
      {class: 'f-prompt-reactions-head'},
      h('h2', {
        class: 'card-title f-prompt-reactions-title',
        text: 'Good question?',
        attrs: {id: 'f-prompt-reactions-q'},
      }),
      h(
        'div',
        {
          class: 'row f-prompt-reactions-actions',
          attrs: {role: 'group', 'aria-labelledby': 'f-prompt-reactions-q'},
        },
        voteButton(ctx, x, 'up'),
        voteButton(ctx, x, 'down'),
      ),
    ),
    showTally
      ? h(
          'div',
          {class: 'f-prompt-reactions-tally'},
          meter(x),
          h('span', {
            class: 'f-prompt-reactions-pct',
            text: tallyText(x),
            attrs: {'aria-live': 'polite'},
          }),
        )
      : '',
    h('p', {class: 'muted f-prompt-reactions-help', text: help}),
  )
  root.hidden = false
}

// ------------------------------------------------------------------ mod panel

function dayLabel(day: number, current: number): string {
  if (day === current) return 'Today'
  if (day === current - 1) return 'Yesterday'
  return `Day ${day}`
}

function row(d: PromptReactionsRow, current: number, i: number): HTMLElement {
  const when = dayLabel(d.day, current)
  return h(
    'li',
    {
      class: 'f-prompt-reactions-mod-row',
      attrs: {
        'aria-label': `${i + 1}. ${when}: ${d.prompt || 'unknown prompt'}. ${tallyText(d)}${d.total > 0 ? `, ${d.up} up and ${d.down} down` : ''}.`,
      },
    },
    h(
      'div',
      {class: 'f-prompt-reactions-mod-top', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-prompt-reactions-mod-day', text: when}),
      h('span', {
        class: 'f-prompt-reactions-mod-pct',
        text: d.percent === null ? 'None' : `${d.percent}%`,
      }),
      h('span', {
        class: 'f-prompt-reactions-mod-n muted',
        text: d.total === 0 ? 'no votes' : `${d.up} up · ${d.down} down`,
      }),
    ),
    h(
      'div',
      {class: 'f-prompt-reactions-mod-prompt', attrs: {'aria-hidden': 'true'}},
      d.prompt || '(no prompt)',
      d.promptId === ''
        ? h('span', {class: 'badge f-prompt-reactions-mod-tag', text: 'custom'})
        : null,
    ),
    meter(d),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const body = h(
    'div',
    {class: 'stack f-prompt-reactions-mod', attrs: {'aria-busy': 'true'}},
    h('p', {
      class: 'muted',
      text: 'Loading reactions…',
      attrs: {role: 'status'},
    }),
  )
  ctx.openModal('Question reactions', body, {wide: true})
  const rsp = await ctx.get<PromptReactionsSummaryRsp>(
    PromptReactionsEndpoint.Summary,
  )
  clear(body)
  body.setAttribute('aria-busy', 'false')
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    body.append(
      h('p', {class: 'muted', text: rsp.error.error, attrs: {role: 'alert'}}),
    )
    return
  }
  const data = rsp.data
  body.append(
    h('p', {
      class: 'muted',
      text: `How players who answered felt about each question (last ${SUMMARY_DAYS} days), most liked first. Only moderators see this.`,
    }),
    h(
      'p',
      {class: 'f-prompt-reactions-mod-overall'},
      h('strong', {text: 'Overall: '}),
      tallyText(data.overall),
    ),
  )
  if (data.prompts.length === 0) {
    body.append(h('p', {class: 'muted', text: 'No questions yet.'}))
    return
  }
  body.append(
    h(
      'ol',
      {
        class: 'f-prompt-reactions-mod-list',
        attrs: {'aria-label': 'Questions sorted by approval'},
      },
      ...data.prompts.map((d, i) => row(d, data.currentDay, i)),
    ),
  )
}

registerHubItem({
  id: ID,
  category: 'community',
  icon: '👍',
  label: 'Question reactions',
  description: 'Mods: which questions players liked',
  visible: ctx => {
    const x = ctx.extras<unknown>(ID)
    return knownMod || (isExtras(x) && x.isMod === true)
  },
  open: ctx => void openPanel(ctx),
})

// ------------------------------------------------------------------ lifecycle

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-prompt-reactions',
      attrs: {'aria-label': 'Rate today’s question'},
    })
    root.hidden = true
    ctx.slots.askExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    knownMod = extras?.isMod === true
    render(ctx)
  },
  onAnswer(_rsp, ctx) {
    // The core updates state.ask.myAnswer before emitting: the card appears now.
    render(ctx)
  },
})

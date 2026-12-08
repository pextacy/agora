// Feature "mod-polls": a community poll card in the footer while a moderator-run poll is open.
// Players vote once with one tap and then see the results as bars; moderators always see the
// results and can close the poll early. Moderators create polls from the "✦ More" hub panel.
// Server: src/server/features/mod-polls.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  isModPollsExtras,
  type ModPollCloseReq,
  type ModPollCloseRsp,
  type ModPollCreateReq,
  type ModPollCreateRsp,
  ModPollsEndpoint,
  type ModPollsExtras,
  type ModPollView,
  type ModPollVoteReq,
  type ModPollVoteRsp,
  POLL_OPTION_MAX,
  POLL_OPTIONS_MAX,
  POLL_OPTIONS_MIN,
  POLL_QUESTION_MAX,
  POLL_QUESTION_MIN,
} from '../../shared/features/mod-polls.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, formatCountdown, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'mod-polls'
const C = 'f-mod-polls'

let card: HTMLElement | null = null
let extras: ModPollsExtras | null = null
let busy = false
/** Card shows the inline "close for everyone?" step. */
let confirmingClose = false
/** Poll id whose bars should grow in once (right after this player's vote). */
let animateFor: string | null = null

function promptLogin(ctx: FeatureCtx, what: string): void {
  ctx.toast(`Log in to ${what}.`)
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('mod-polls: showLoginPrompt failed', err)
  }
}

function readExtras(ctx: FeatureCtx): ModPollsExtras | null {
  const raw = ctx.extras<unknown>(ID)
  return isModPollsExtras(raw) ? raw : null
}

function closesText(poll: ModPollView): string {
  return `Closes in ${formatCountdown(poll.closesAt - Date.now())}`
}

// ------------------------------------------------------------------ actions

async function castVote(ctx: FeatureCtx, option: number): Promise<void> {
  const poll = extras?.poll
  if (busy || !poll) return
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'vote')
    return
  }
  busy = true
  render(ctx, `[data-focus="opt-${option}"]`)
  const body: ModPollVoteReq = {pollId: poll.id, option}
  const rsp = await ctx.post<ModPollVoteRsp>(ModPollsEndpoint.Vote, body)
  busy = false
  if (!rsp.ok) {
    const code = rsp.error.code
    if (code === 'login_required') promptLogin(ctx, 'vote')
    else ctx.toast(rsp.error.error)
    if (code === 'closed' || code === 'already_answered') {
      await refreshCurrent(ctx)
      return
    }
    render(ctx)
    return
  }
  if (extras) extras = {...extras, poll: rsp.data.poll}
  animateFor = reduceMotion() ? null : rsp.data.poll.id
  render(ctx, '.f-mod-polls-results')
  animateFor = null
  const r = rsp.data.poll.results
  const pct = r?.percents[option] ?? 0
  announce(
    `Vote counted for ${poll.options[option] ?? 'your choice'}. It has ${pct}% of ${plural(r?.total ?? 1, 'vote', 'votes')}.`,
  )
  ctx.toast('Vote counted')
}

async function closePoll(ctx: FeatureCtx, pollId: string): Promise<boolean> {
  if (busy) return false
  busy = true
  render(ctx)
  const body: ModPollCloseReq = {pollId}
  const rsp = await ctx.post<ModPollCloseRsp>(ModPollsEndpoint.Close, body)
  busy = false
  confirmingClose = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx, 'manage polls')
    else ctx.toast(rsp.error.error)
    await refreshCurrent(ctx)
    return false
  }
  ctx.toast('Poll closed.')
  announce('Poll closed.')
  if (extras) extras = {...extras, poll: null}
  render(ctx)
  return true
}

/** Re-reads only this feature's data (cheaper than a full state refresh). */
async function refreshCurrent(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<unknown>(ModPollsEndpoint.Current)
  if (rsp.ok && isModPollsExtras(rsp.data)) extras = rsp.data
  render(ctx)
}

// ------------------------------------------------------------------ card

function optionButtons(ctx: FeatureCtx, poll: ModPollView): HTMLElement {
  return h(
    'div',
    {
      class: `${C}-options`,
      attrs: {role: 'group', 'aria-labelledby': `${C}-q`},
    },
    ...poll.options.map((label, i) => {
      const b = h('button', {
        class: `btn btn-ghost ${C}-option`,
        text: label,
        attrs: {
          type: 'button',
          'aria-label': `Vote for ${label}`,
          'data-focus': `opt-${i}`,
        },
        on: {click: () => void castVote(ctx, i)},
      })
      if (busy) b.setAttribute('aria-disabled', 'true')
      return b
    }),
  )
}

function resultBars(poll: ModPollView): HTMLElement | null {
  const r = poll.results
  if (!r) return null
  const grow = animateFor === poll.id
  const list = h(
    'ul',
    {
      class: `${C}-results`,
      attrs: {
        'aria-label': `Results, ${plural(r.total, 'vote', 'votes')}`,
        tabindex: '-1',
      },
    },
    ...poll.options.map((label, i) => {
      const pct = r.percents[i] ?? 0
      const n = r.counts[i] ?? 0
      const mine = poll.myVote === i
      const fill = h('span', {class: `${C}-fill`})
      fill.style.width = grow ? '0%' : `${pct}%`
      if (grow) {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            fill.style.width = `${pct}%`
          })
        })
      }
      return h(
        'li',
        {
          class: `${C}-row${mine ? ' is-mine' : ''}`,
          attrs: {
            'aria-label': `${label}: ${pct}%, ${plural(n, 'vote', 'votes')}${mine ? ', your vote' : ''}`,
          },
        },
        h(
          'span',
          {class: `${C}-row-head`, attrs: {'aria-hidden': 'true'}},
          h('span', {
            class: `${C}-label`,
            text: mine ? `${label} (your vote)` : label,
          }),
          h('span', {class: `${C}-pct`, text: `${pct}%`}),
        ),
        h('span', {class: `${C}-bar`, attrs: {'aria-hidden': 'true'}}, fill),
      )
    }),
  )
  return list
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  clear(card)
  const poll = extras?.poll ?? null
  if (!poll) {
    card.hidden = true
    confirmingClose = false
    return
  }
  card.hidden = false
  const r = poll.results
  const voted = poll.myVote !== null
  const meta = r
    ? `${plural(r.total, 'vote', 'votes')} · ${closesText(poll)}`
    : closesText(poll)
  card.append(
    h(
      'div',
      {class: `${C}-head`},
      h('span', {class: 'card-sub', text: 'Community poll'}),
      h('span', {class: `muted ${C}-meta`, text: meta}),
    ),
    h('h2', {
      class: `card-title ${C}-question`,
      text: poll.question,
      attrs: {id: `${C}-q`},
    }),
  )
  if (r && (voted || extras?.isMod)) {
    card.append(resultBars(poll) ?? '')
    if (!voted) {
      card.append(
        h('p', {
          class: `muted ${C}-note`,
          text: 'You see the results because you moderate this community.',
        }),
      )
    }
  }
  if (!voted) {
    card.append(optionButtons(ctx, poll))
    if (loggedOut(ctx)) {
      card.append(h('p', {class: `muted ${C}-note`, text: 'Log in to vote.'}))
    } else if (!r) {
      card.append(
        h('p', {
          class: `muted ${C}-note`,
          text: 'One vote each. Results appear after you vote.',
        }),
      )
    }
  }
  if (extras?.isMod) card.append(modControls(ctx, poll))
}

/** Close button with an inline confirm step (webviews may block window.confirm). */
function modControls(ctx: FeatureCtx, poll: ModPollView): HTMLElement {
  const busyAttr: Record<string, string> = busy ? {'aria-disabled': 'true'} : {}
  if (!confirmingClose) {
    return h(
      'div',
      {class: `row ${C}-mod`},
      h('button', {
        class: `btn btn-ghost ${C}-close`,
        text: 'Close poll',
        attrs: {type: 'button', 'data-focus': 'close', ...busyAttr},
        on: {
          click: () => {
            if (busy) return
            confirmingClose = true
            render(ctx, '[data-focus="close-no"]')
          },
        },
      }),
    )
  }
  const cancel = () => {
    if (busy) return
    confirmingClose = false
    render(ctx, '[data-focus="close"]')
  }
  const group = h(
    'div',
    {
      class: `row ${C}-mod ${C}-confirm`,
      attrs: {role: 'group', 'aria-labelledby': `${C}-confirm-q`},
    },
    h('span', {
      class: `${C}-confirm-q`,
      text: 'Close this poll for everyone?',
      attrs: {id: `${C}-confirm-q`},
    }),
    h('button', {
      class: `btn btn-primary ${C}-danger`,
      text: busy ? 'Closing…' : 'Close poll',
      attrs: {type: 'button', 'data-focus': 'close-yes', ...busyAttr},
      on: {
        click: () => {
          if (busy) return
          void closePoll(ctx, poll.id)
        },
      },
    }),
    h('button', {
      class: 'btn btn-ghost',
      text: 'Keep open',
      attrs: {type: 'button', 'data-focus': 'close-no', ...busyAttr},
      on: {click: cancel},
    }),
  )
  group.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') {
      ev.stopPropagation()
      cancel()
    }
  })
  return group
}

/** Re-renders and keeps keyboard focus (or moves it to `focusSel` when given). */
function render(ctx: FeatureCtx, focusSel?: string): void {
  if (!card) return
  const active = document.activeElement
  const key =
    active instanceof HTMLElement && card.contains(active)
      ? (active.dataset.focus ?? '')
      : null
  renderCard(ctx)
  if (card.hidden) return
  const target =
    (focusSel ? card.querySelector<HTMLElement>(focusSel) : null) ??
    (key ? card.querySelector<HTMLElement>(`[data-focus="${key}"]`) : null)
  if (target && (focusSel || key !== null)) target.focus()
}

// ------------------------------------------------------------------ create panel (mods)

function createForm(ctx: FeatureCtx, done: () => void): HTMLElement {
  const errId = `${C}-form-err`
  const question = h('input', {
    class: `ask-input ${C}-input`,
    attrs: {
      type: 'text',
      id: `${C}-question`,
      maxlength: String(POLL_QUESTION_MAX),
      placeholder: 'Which theme should next week have?',
      autocomplete: 'off',
      required: '',
      'aria-describedby': errId,
    },
  })
  const optionsBox = h('div', {class: `${C}-form-options`})
  const error = h('p', {
    class: `${C}-form-err`,
    attrs: {id: errId, role: 'alert', 'aria-live': 'assertive'},
  })
  const addBtn = h('button', {
    class: `btn btn-ghost ${C}-add`,
    text: '+ Add option',
    attrs: {type: 'button'},
  })
  const submit = h('button', {
    class: 'btn btn-primary',
    text: 'Start poll',
    attrs: {type: 'submit'},
  })
  const values: string[] = Array.from({length: POLL_OPTIONS_MIN}, () => '')

  const renderOptions = (focusIndex?: number) => {
    clear(optionsBox)
    values.forEach((v, i) => {
      const input = h('input', {
        class: `ask-input ${C}-input`,
        attrs: {
          type: 'text',
          maxlength: String(POLL_OPTION_MAX),
          placeholder: `Option ${i + 1}`,
          'aria-label': `Option ${i + 1}`,
          autocomplete: 'off',
          'aria-describedby': errId,
        },
      })
      input.value = v
      input.addEventListener('input', () => {
        values[i] = input.value
      })
      const remove =
        values.length > POLL_OPTIONS_MIN
          ? h('button', {
              class: `btn btn-ghost ${C}-remove`,
              text: '✕',
              attrs: {type: 'button', 'aria-label': `Remove option ${i + 1}`},
              on: {
                click: () => {
                  values.splice(i, 1)
                  renderOptions(Math.min(i, values.length - 1))
                },
              },
            })
          : null
      optionsBox.append(h('div', {class: `row ${C}-form-row`}, input, remove))
      if (i === focusIndex) setTimeout(() => input.focus(), 0)
    })
    addBtn.hidden = values.length >= POLL_OPTIONS_MAX
  }
  addBtn.addEventListener('click', () => {
    if (values.length >= POLL_OPTIONS_MAX) return
    values.push('')
    renderOptions(values.length - 1)
  })
  renderOptions()

  let sending = false
  const form = h(
    'form',
    {class: `stack ${C}-form`, attrs: {novalidate: ''}},
    h('label', {
      class: `${C}-form-label`,
      text: 'Question',
      attrs: {for: `${C}-question`},
    }),
    question,
    h(
      'fieldset',
      {class: `${C}-fieldset`},
      h('legend', {
        class: `${C}-form-label`,
        text: `Options (${POLL_OPTIONS_MIN} to ${POLL_OPTIONS_MAX})`,
      }),
      optionsBox,
      addBtn,
    ),
    error,
    h('p', {
      class: `muted ${C}-form-help`,
      text: 'The poll shows on every Agora post and closes at the next rollover. Players vote once and see results after voting.',
    }),
    h('div', {class: `row ${C}-form-actions`}, submit),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (sending) return
    const q = question.value.trim()
    const opts = values.map(v => v.trim())
    const filled = opts.filter(v => v !== '')
    if ([...q].length < POLL_QUESTION_MIN) {
      error.textContent = `The question needs at least ${POLL_QUESTION_MIN} characters.`
      question.focus()
      return
    }
    if (filled.length < POLL_OPTIONS_MIN) {
      error.textContent = `Add at least ${POLL_OPTIONS_MIN} options.`
      return
    }
    error.textContent = ''
    sending = true
    submit.disabled = true
    submit.textContent = 'Starting…'
    const body: ModPollCreateReq = {question: q, options: filled}
    void ctx
      .post<ModPollCreateRsp>(ModPollsEndpoint.Create, body)
      .then(async rsp => {
        sending = false
        submit.disabled = false
        submit.textContent = 'Start poll'
        if (!rsp.ok) {
          if (rsp.error.code === 'login_required') {
            promptLogin(ctx, 'manage polls')
            return
          }
          error.textContent = rsp.error.error
          return
        }
        ctx.toast('Poll started')
        done()
        await refreshCurrent(ctx)
        card?.scrollIntoView({
          behavior: reduceMotion() ? 'auto' : 'smooth',
          block: 'nearest',
        })
      })
  })
  setTimeout(() => question.focus(), 0)
  return form
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'manage polls')
    return
  }
  let close: () => void = () => {}
  const body = h('div', {class: `stack ${C}-panel`})
  const poll = extras?.poll ?? null
  if (poll) {
    const r = poll.results
    body.append(
      h('p', {
        class: 'muted',
        text: 'A poll is running. Close it to start a new one.',
      }),
      h('h3', {class: `${C}-panel-q`, text: poll.question}),
      resultBars(poll) ?? '',
      h('p', {
        class: 'muted',
        text: `${plural(r?.total ?? 0, 'vote', 'votes')} · ${closesText(poll)}`,
      }),
      h(
        'div',
        {class: 'row'},
        h('button', {
          class: 'btn btn-primary',
          text: 'Close poll now',
          attrs: {type: 'button'},
          on: {
            click: () => {
              void closePoll(ctx, poll.id).then(closed => {
                close()
                if (closed) openPanel(ctx)
              })
            },
          },
        }),
      ),
    )
  } else {
    body.append(createForm(ctx, () => close()))
  }
  close = ctx.openModal(poll ? 'Community poll' : 'New community poll', body)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'mod',
  icon: '🗳️',
  label: 'Polls',
  description: 'Ask the community a question',
  visible: ctx => readExtras(ctx)?.isMod === true,
  badge: ctx => (readExtras(ctx)?.poll ? 'live' : null),
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: `card ${C}`,
      attrs: {'aria-label': 'Community poll', 'aria-live': 'off'},
    })
    card.hidden = true
    ctx.slots.footer.append(card)
    extras = readExtras(ctx)
    render(ctx)
  },
  onState(_state, ctx) {
    extras = readExtras(ctx)
    render(ctx)
  },
})

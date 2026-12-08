// Feature "predict": a card in the ask-extra slot. After answering today's question the player
// predicts which answer will be #1 on tomorrow's board; the next day's post shows how the
// prediction scored ("Oracle of Delphi" for #1) and how all predictors did.
// Server: src/server/features/predict.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {AnswerRsp, StateRsp} from '../../shared/api.ts'
import {
  PREDICT_MAX_LENGTH,
  PredictEndpoint,
  type PredictExtras,
  type PredictOpenView,
  type PredictResultView,
  type PredictSubmitReq,
  type PredictSubmitRsp,
} from '../../shared/features/predict.ts'
import {pluralLocale} from '../../shared/util.ts'
import {clear, formatCountdown, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'predict'

let root: HTMLElement | null = null
let live: HTMLElement | null = null
let extras: PredictExtras | null = null
let busy = false
let draft = ''
let ticker: ReturnType<typeof setInterval> | undefined

function quote(text: string): string {
  return `“${text}”`
}

function stopTicker(): void {
  if (ticker !== undefined) clearInterval(ticker)
  ticker = undefined
}

// ------------------------------------------------------------------ result card

function outcomeLine(
  mine: NonNullable<PredictResultView['mine']>,
): HTMLElement {
  const text = quote(mine.text)
  switch (mine.outcome) {
    case 'oracle':
      return h(
        'div',
        {class: 'f-predict-outcome f-predict-outcome-oracle'},
        h('p', {
          class: 'f-predict-line',
          text: `Your prediction ${text} was #1.`,
        }),
        h('span', {
          class: 'badge f-predict-oracle',
          text: 'Oracle',
        }),
      )
    case 'top':
      return h(
        'div',
        {class: 'f-predict-outcome f-predict-outcome-top'},
        h('p', {
          class: 'f-predict-line',
          text: `Your prediction ${text} was #${mine.rank ?? '?'}: on the board, but not #1.`,
        }),
        h('span', {class: 'badge f-predict-partial', text: 'On the board'}),
      )
    case 'off':
      return h('p', {
        class: 'f-predict-line',
        text: `Your prediction ${text} ranked #${mine.rank ?? '?'} and didn’t make the board.`,
      })
    case 'miss':
      return h('p', {
        class: 'f-predict-line',
        text: `Your prediction ${text} didn’t match any answer.`,
      })
    case 'void':
      return h('p', {
        class: 'f-predict-line',
        text: `Your prediction ${text} wasn’t scored.`,
      })
    default:
      return h('p', {
        class: 'f-predict-line',
        text: `Your prediction ${text} has been scored. Finish today’s board to see how it did.`,
      })
  }
}

function renderResult(r: PredictResultView): HTMLElement {
  const card = h(
    'section',
    {
      class: 'card stack f-predict f-predict-result',
      attrs: {'aria-labelledby': 'f-predict-result-title'},
    },
    h('h3', {
      class: 'card-title f-predict-title',
      text: 'Yesterday’s predictions',
      attrs: {id: 'f-predict-result-title'},
    }),
    h('p', {class: 'muted f-predict-prompt', text: quote(r.prompt)}),
  )

  if (r.pending) {
    if (r.mine) {
      card.append(
        h('p', {
          class: 'f-predict-line',
          text: `You predicted ${quote(r.mine.text)}.`,
        }),
      )
    }
    card.append(
      h('p', {
        class: 'muted',
        attrs: {role: 'status'},
        text: `${pluralLocale(r.predictors, 'prediction is', 'predictions are')} being scored. Results appear here in a few minutes.`,
      }),
    )
    return card
  }

  if (r.seeded) {
    card.append(
      h('p', {
        class: 'badge badge-seeded',
        text: 'Seeded board: too few real answers, so predictions were not scored.',
      }),
    )
    if (r.mine) {
      card.append(
        h('p', {
          class: 'f-predict-line',
          text: `You predicted ${quote(r.mine.text)}.`,
        }),
      )
    }
    card.append(
      h('p', {
        class: 'muted',
        text: `${pluralLocale(r.predictors, 'player', 'players')} predicted.`,
      }),
    )
    return card
  }

  if (r.mine) card.append(outcomeLine(r.mine))
  else if (r.spoilerHidden)
    card.append(
      h('p', {
        class: 'muted',
        text: 'Finish today’s board to see which predictions came true.',
      }),
    )

  const stats = h(
    'div',
    {
      class: 'f-predict-stats',
      attrs: {
        role: 'group',
        'aria-label': `${r.oraclePct}% of ${pluralLocale(r.predictors, 'predictor', 'predictors')} got it right`,
      },
    },
    statTile(`${r.oraclePct}%`, 'of predictors got it right'),
    statTile(`${r.onBoardPct}%`, 'picked a board answer'),
    statTile(
      r.predictors.toLocaleString('en-US'),
      r.predictors === 1 ? 'predictor' : 'predictors',
    ),
  )
  card.append(stats)
  if (r.mostPredicted) {
    card.append(
      h('p', {
        class: 'f-predict-line',
        text: `Most predicted: ${quote(r.mostPredicted.label)} (#${r.mostPredicted.rank}, ${r.mostPredicted.pct}% of predictors)`,
      }),
    )
  }
  if (r.lifetime) {
    card.append(
      h('p', {
        class: 'muted f-predict-record',
        text: `Your record: ${pluralLocale(r.lifetime.oracles, 'oracle', 'oracles')} · ${r.lifetime.onBoard.toLocaleString('en-US')} on the board · ${pluralLocale(r.lifetime.made, 'prediction', 'predictions')}`,
      }),
    )
  }
  return card
}

function statTile(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'f-predict-stat'},
    h('span', {class: 'f-predict-stat-value', text: value}),
    h('span', {class: 'f-predict-stat-label', text: label}),
  )
}

// ------------------------------------------------------------------ open card

/** The core updates state.ask after answering / withdrawing without re-fetching extras. */
function hasAnswered(open: PredictOpenView, state: StateRsp | null): boolean {
  if (state && state.ask.day === open.day) return state.ask.myAnswer !== null
  return open.answered
}

function openCard(...children: HTMLElement[]): HTMLElement {
  return h(
    'section',
    {
      class: 'card stack f-predict f-predict-open',
      attrs: {'aria-label': 'Predict tomorrow’s #1'},
    },
    ...children,
  )
}

function renderForm(ctx: FeatureCtx, open: PredictOpenView): HTMLElement {
  const inputId = 'f-predict-input'
  const input = h('input', {
    class: 'f-predict-input',
    attrs: {
      id: inputId,
      type: 'text',
      maxlength: String(PREDICT_MAX_LENGTH),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      enterkeyhint: 'send',
      placeholder: 'e.g. the answer you think most people gave',
      'aria-describedby': 'f-predict-count f-predict-note',
    },
  })
  input.value = draft
  const count = h('span', {
    class: 'char-count muted',
    attrs: {id: 'f-predict-count'},
  })
  const button = h('button', {
    class: 'btn btn-primary f-predict-submit',
    text: busy ? 'Saving…' : 'Predict',
    attrs: {type: 'submit'},
  })
  const update = (): void => {
    draft = input.value
    const len = input.value.length
    count.textContent = `${len}/${PREDICT_MAX_LENGTH}`
    count.classList.toggle('is-over', len > PREDICT_MAX_LENGTH)
    button.disabled =
      busy || input.value.trim().length === 0 || len > PREDICT_MAX_LENGTH
  }
  input.addEventListener('input', update)
  input.disabled = busy
  update()

  const form = h(
    'form',
    {class: 'stack f-predict-form', attrs: {novalidate: ''}},
    h('label', {
      class: 'f-predict-label',
      text: 'Which answer will be #1 on tomorrow’s board?',
      attrs: {for: inputId},
    }),
    h('div', {class: 'row f-predict-row'}, input, button),
    count,
    h('p', {
      class: 'muted f-predict-note',
      text: `One prediction per day, final once sent. Only you see it. ${predictorsLine(open.predictors)}`,
      attrs: {id: 'f-predict-note'},
    }),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const text = input.value.trim()
    if (busy || !text || text.length > PREDICT_MAX_LENGTH) return
    void submit(ctx, text)
  })
  return form
}

function predictorsLine(n: number): string {
  if (n === 0) return 'Be the first to predict.'
  return `${pluralLocale(n, 'player has', 'players have')} predicted so far.`
}

function closesText(state: StateRsp | null): string {
  if (!state) return 'Scored when answers close.'
  return `Scored when answers close, in ${formatCountdown(state.ask.closesAt - Date.now())}.`
}

function renderOpen(
  ctx: FeatureCtx,
  open: PredictOpenView,
  loggedIn: boolean,
): HTMLElement | null {
  const state = ctx.state()
  if (!open.accepting) {
    if (!open.mine) return null
    return openCard(
      h('p', {
        class: 'f-predict-line',
        text: `You predicted ${quote(open.mine)}.`,
      }),
      h('p', {
        class: 'muted',
        text: open.resolved
          ? 'Scored. See how it did on the next day’s post.'
          : 'Answers are closed; it will be scored at the next rollover.',
      }),
    )
  }
  if (!loggedIn) {
    return openCard(
      h('p', {
        class: 'muted',
        text: 'Answer today’s question, then guess which answer most people gave.',
      }),
      h('button', {
        class: 'btn btn-ghost f-predict-login',
        text: 'Log in to predict',
        attrs: {type: 'button'},
        on: {click: () => showLoginPrompt()},
      }),
    )
  }
  if (open.mine) {
    const closes = h('span', {text: closesText(state)})
    stopTicker()
    ticker = setInterval(() => {
      if (!closes.isConnected) {
        stopTicker()
        return
      }
      closes.textContent = closesText(ctx.state())
    }, 60_000)
    return openCard(
      h(
        'p',
        {class: 'f-predict-line f-predict-mine'},
        'Your prediction: ',
        h('strong', {text: quote(open.mine)}),
      ),
      h('p', {class: 'muted'}, closes, ` ${predictorsLine(open.predictors)}`),
    )
  }
  if (!hasAnswered(open, state)) {
    return openCard(
      h('p', {
        class: 'muted',
        text: 'Answer first, then predict which answer will top tomorrow’s board.',
      }),
    )
  }
  return openCard(renderForm(ctx, open))
}

// ------------------------------------------------------------------ lifecycle

function render(ctx: FeatureCtx): void {
  if (!root) return
  const focused =
    document.activeElement instanceof HTMLElement &&
    root.contains(document.activeElement)
      ? document.activeElement.id
      : ''
  stopTicker()
  clear(root)
  if (!extras) {
    root.hidden = true
    return
  }
  const parts: HTMLElement[] = []
  if (extras.result) parts.push(renderResult(extras.result))
  if (extras.open) {
    const open = renderOpen(ctx, extras.open, extras.loggedIn)
    if (open) parts.push(open)
  }
  root.hidden = parts.length === 0
  root.append(...parts)
  if (focused) document.getElementById(focused)?.focus()
}

async function submit(ctx: FeatureCtx, text: string): Promise<void> {
  busy = true
  render(ctx)
  const body: PredictSubmitReq = {prediction: text}
  const rsp = await ctx.post<PredictSubmitRsp>(PredictEndpoint.Submit, body)
  busy = false
  if (!rsp.ok) {
    const code = rsp.error.code
    if (code === 'login_required') showLoginPrompt()
    ctx.toast(rsp.error.error)
    if (
      code === 'already_answered' ||
      code === 'closed' ||
      code === 'not_found'
    ) {
      draft = ''
      await ctx.refresh()
      return
    }
    render(ctx)
    document.getElementById('f-predict-input')?.focus()
    return
  }
  draft = ''
  if (extras?.open) {
    extras = {
      ...extras,
      open: {
        ...extras.open,
        mine: rsp.data.prediction,
        predictors: rsp.data.predictors,
      },
    }
  }
  render(ctx)
  announce(`Prediction locked in: ${rsp.data.prediction}`)
  ctx.toast('Prediction saved. It is scored at rollover.')
}

function announce(text: string): void {
  if (live) live.textContent = text
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('div', {class: 'stack f-predict-root'})
    root.hidden = true
    live = h('p', {
      class: 'visually-hidden f-predict-live',
      attrs: {role: 'status', 'aria-live': 'polite'},
    })
    ctx.slots.askExtra.append(root, live)
  },
  onState(_state, ctx) {
    const next = ctx.extras<PredictExtras>(ID) ?? null
    if (extras?.open && next?.open && extras.open.day !== next.open.day)
      draft = ''
    extras = next
    render(ctx)
  },
  onAnswer(_rsp: AnswerRsp, ctx) {
    render(ctx)
  },
})

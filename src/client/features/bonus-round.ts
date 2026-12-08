// Feature "bonus-round": a card under the results (resultsExtra) once today's board is done,
// showing a past board's prompt and one shot at naming its #1 answer; a correct shot earns a
// bonus badge. A "✦ More" hub tile shows the player's bonus record. Server:
// src/server/features/bonus-round.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  BONUS_GUESS_MAX_LENGTH,
  type BonusAttemptView,
  type BonusGuessReq,
  type BonusGuessRsp,
  type BonusRecordView,
  BonusRoundEndpoint,
  type BonusRoundExtras,
  isBonusRoundExtras,
} from '../../shared/features/bonus-round.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'bonus-round'

let root: HTMLElement | null = null
let extras: BonusRoundExtras | null = null
/** Post day the cached extras belong to. */
let extrasDay: number | null = null
let busy = false
let draft = ''
/** True right after this view took the shot (animate + move focus once). */
let fresh = false

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to play the bonus round.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('bonus-round: showLoginPrompt failed', err)
  }
}

function recordLine(r: BonusRecordView): string {
  if (r.plays === 0) return 'No bonus badges yet.'
  const parts = [
    `🏅 ${plural(r.badges, 'bonus badge', 'bonus badges')}`,
    `${r.plays} played`,
  ]
  if (r.streak > 1) parts.push(`🔥 ${r.streak} in a row`)
  if (r.best > 1) parts.push(`best run ${r.best}`)
  return parts.join(' · ')
}

/** One sentence describing a shot (also used for the live region). */
export function attemptSentence(a: BonusAttemptView): string {
  if (a.correct) {
    return `Correct. “${a.answer}” was #1 with ${a.share}%. Bonus badge earned.`
  }
  const where =
    a.rank === null
      ? 'wasn’t on that board'
      : `was #${a.rank} on that board, not #1`
  return `“${a.guess}” ${where}. The #1 answer was “${a.answer}” (${a.share}%).`
}

async function submit(ctx: FeatureCtx, text: string): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  busy = true
  render(ctx)
  const body: BonusGuessReq = {guess: text}
  const rsp = await ctx.post<BonusGuessRsp>(BonusRoundEndpoint.Guess, body)
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    if (
      rsp.error.code === 'game_over' ||
      rsp.error.code === 'no_board' ||
      rsp.error.code === 'closed'
    ) {
      await ctx.refresh()
      return
    }
    render(ctx)
    root?.querySelector<HTMLInputElement>('.f-bonus-round-input')?.focus()
    return
  }
  extras = rsp.data.extras
  extrasDay = ctx.state()?.day ?? null
  draft = ''
  fresh = true
  render(ctx)
  fresh = false
  announce(attemptSentence(rsp.data.attempt))
  ctx.toast(
    rsp.data.badgeEarned
      ? '🏅 Bonus badge earned.'
      : `The #1 was “${rsp.data.attempt.answer}”.`,
  )
}

function promptBlock(x: BonusRoundExtras): HTMLElement | null {
  const r = x.round
  if (!r) return null
  return h(
    'figure',
    {class: 'f-bonus-round-prompt'},
    h('figcaption', {
      class: 'f-bonus-round-from muted',
      text: `From Day ${r.sourceDay + 1}${r.seeded ? ' · seeded board' : ''}`,
    }),
    h('blockquote', {
      class: 'f-bonus-round-q',
      text: r.prompt,
      attrs: {id: 'f-bonus-round-q'},
    }),
  )
}

function renderForm(ctx: FeatureCtx): HTMLElement {
  const inputId = 'f-bonus-round-input'
  const input = h('input', {
    class: 'guess-input f-bonus-round-input',
    attrs: {
      id: inputId,
      type: 'text',
      maxlength: String(BONUS_GUESS_MAX_LENGTH),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      enterkeyhint: 'send',
      placeholder: 'The #1 answer was…',
      'aria-describedby': 'f-bonus-round-q f-bonus-round-note',
    },
  })
  input.value = draft
  const button = h('button', {
    class: 'btn btn-primary f-bonus-round-submit',
    text: busy ? 'Checking…' : 'Take the shot',
    attrs: {type: 'submit'},
  })
  const update = (): void => {
    draft = input.value
    const text = input.value.trim()
    button.disabled =
      busy || text.length === 0 || text.length > BONUS_GUESS_MAX_LENGTH
  }
  input.addEventListener('input', update)
  input.disabled = busy
  if (busy) button.setAttribute('aria-busy', 'true')
  update()
  const form = h(
    'form',
    {class: 'stack f-bonus-round-form', attrs: {novalidate: ''}},
    h('label', {
      class: 'f-bonus-round-label',
      text: 'Name its #1 answer',
      attrs: {for: inputId},
    }),
    h('div', {class: 'row f-bonus-round-row'}, input, button),
    h('p', {
      class: 'muted f-bonus-round-note',
      text: 'One guess only, final once sent. Get it right for a bonus badge.',
      attrs: {id: 'f-bonus-round-note'},
    }),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const text = input.value.trim()
    if (busy || !text || text.length > BONUS_GUESS_MAX_LENGTH) return
    void submit(ctx, text)
  })
  return form
}

function renderResult(a: BonusAttemptView): HTMLElement {
  const animate = fresh && !reduceMotion()
  return h(
    'div',
    {
      class: `f-bonus-round-result ${a.correct ? 'is-correct' : 'is-miss'}${animate ? ' f-bonus-round-pop' : ''}`,
      attrs: {role: 'status', tabindex: '-1'},
    },
    h('span', {
      class: 'f-bonus-round-mark',
      text: a.correct ? '🏅' : '✗',
      attrs: {'aria-hidden': 'true'},
    }),
    h('p', {class: 'f-bonus-round-verdict', text: attemptSentence(a)}),
  )
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s: StateRsp | null = ctx.state()
  const x = extras
  if (
    !s ||
    !x ||
    extrasDay !== s.day ||
    !x.unlocked ||
    !x.available ||
    (!x.round && !x.attempt)
  ) {
    root.hidden = true
    return
  }
  root.append(
    h(
      'div',
      {class: 'f-bonus-round-head'},
      h('h2', {
        class: 'card-title',
        text: '✦ Bonus round',
        attrs: {id: 'f-bonus-round-title'},
      }),
      x.record.badges > 0
        ? h('span', {
            class: 'badge f-bonus-round-badges',
            text: `🏅 ${x.record.badges}`,
            attrs: {
              'aria-label': plural(
                x.record.badges,
                'bonus badge',
                'bonus badges',
              ),
            },
          })
        : null,
    ),
    promptBlock(x) ?? '',
  )
  if (x.attempt) root.append(renderResult(x.attempt))
  else root.append(renderForm(ctx))
  root.append(
    h('p', {class: 'muted f-bonus-round-record', text: recordLine(x.record)}),
  )
  root.hidden = false
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const hadFocus = active instanceof HTMLElement && root.contains(active)
  const wasInput = hadFocus && active.classList.contains('f-bonus-round-input')
  renderCard(ctx)
  if (root.hidden) return
  if (fresh) {
    root.querySelector<HTMLElement>('.f-bonus-round-result')?.focus()
  } else if (wasInput || (hadFocus && busy)) {
    root.querySelector<HTMLInputElement>('.f-bonus-round-input')?.focus()
  }
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const x = extras && extrasDay === ctx.state()?.day ? extras : null
  const status = !x
    ? 'Finish today’s board on today’s post to unlock the bonus round.'
    : x.attempt
      ? attemptSentence(x.attempt)
      : !x.available
        ? 'No bonus round today. There is no past board to draw from yet.'
        : x.unlocked
          ? 'Your bonus round is waiting under your results.'
          : 'Finish today’s board to unlock today’s bonus round.'
  const r = x?.record
  const stat = (label: string, value: number) =>
    h(
      'div',
      {class: 'f-bonus-round-stat'},
      h('dt', {class: 'muted', text: label}),
      h('dd', {text: String(value)}),
    )
  const body = h(
    'div',
    {class: 'stack f-bonus-round-panel'},
    h('p', {
      class: 'muted',
      text: 'After today’s board, get one guess at the #1 answer of a past board. Right answers earn bonus badges.',
    }),
    r
      ? h(
          'dl',
          {class: 'f-bonus-round-stats'},
          stat('Badges', r.badges),
          stat('Played', r.plays),
          stat('Streak', r.streak),
          stat('Best', r.best),
        )
      : null,
    h('p', {class: 'f-bonus-round-status', text: status}),
  )
  const go =
    x?.unlocked && x.available && !x.attempt && root && !root.hidden
      ? h('button', {
          class: 'btn btn-primary',
          text: 'Play the bonus round',
          attrs: {type: 'button'},
        })
      : null
  if (go) body.append(go)
  const close = ctx.openModal('Bonus round', body)
  go?.addEventListener('click', () => {
    close()
    root?.scrollIntoView({
      behavior: reduceMotion() ? 'auto' : 'smooth',
      block: 'center',
    })
    root?.querySelector<HTMLInputElement>('.f-bonus-round-input')?.focus()
  })
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '🏅',
  label: 'Bonus round',
  description: 'One guess at a past #1',
  visible: ctx => ctx.state()?.username !== null,
  badge: () =>
    extras?.unlocked && extras.available && !extras.attempt && extras.round
      ? '1'
      : null,
  open: openPanel,
})

function take(v: unknown, day: number | null): void {
  if (isBonusRoundExtras(v)) {
    extras = v
    extrasDay = day
  }
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-bonus-round',
      attrs: {'aria-labelledby': 'f-bonus-round-title'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isBonusRoundExtras(v)) take(v, state.day)
    else if (extrasDay !== state.day || !state.guess) extras = null
    render(ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    take(rsp.extras?.[ID], ctx.state()?.day ?? null)
    render(ctx)
  },
})

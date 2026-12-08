// Feature "welcome-back": a header card for a player returning after 7 or more game days away,
// summing up the days missed, the most played boards with the crowd's top answer, and what
// happened to their streak. "Got it" hides it for good. Server: src/server/features/welcome-back.ts.
import {
  type MissedBoard,
  WELCOME_BACK_ID,
  type WelcomeBackCard,
  type WelcomeBackDismissRsp,
  WelcomeBackEndpoint,
  type WelcomeBackExtras,
} from '../../shared/features/welcome-back.ts'
import {plural} from '../../shared/util.ts'
import {type Child, clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = WELCOME_BACK_ID

let root: HTMLElement | null = null
let data: WelcomeBackExtras | null = null
let dismissedDay: number | null = null

/** Appends the truthy children only. */
function appendAll(parent: HTMLElement, ...kids: Child[]): void {
  for (const k of kids) if (k) parent.append(k)
}

function isExtras(v: unknown): v is WelcomeBackExtras {
  const c = (v as WelcomeBackExtras | null)?.card
  return (
    !!c &&
    typeof (v as WelcomeBackExtras).day === 'number' &&
    typeof c.awayDays === 'number' &&
    Array.isArray(c.top) &&
    !!c.streak
  )
}

/** Opening line, e.g. "You were away for 9 days. 8 boards ran without you." */
export function awayText(c: WelcomeBackCard): string {
  const ran =
    c.missedCount > 0
      ? ` ${plural(c.missedCount, 'board')} ran without you.`
      : ''
  return `You were away for ${plural(c.awayDays, 'day')}.${ran}`
}

export function streakText(c: WelcomeBackCard): string {
  const s = c.streak
  if (s.lost > 1 && s.lastDay !== null) {
    return `Your ${plural(s.lost, 'day')} streak ended after day ${s.lastDay}. Your best is ${plural(s.best, 'day')}. Today starts a new one.`
  }
  if (s.best > 0) {
    return `Your best streak is ${plural(s.best, 'day')}. Today starts a new one.`
  }
  return 'Finish today’s board to start a streak.'
}

function boardRow(b: MissedBoard): HTMLElement {
  return h(
    'li',
    {class: 'f-welcome-back-board'},
    h('span', {class: 'f-welcome-back-prompt', text: b.prompt}),
    h('span', {
      class: 'muted f-welcome-back-meta',
      text: `Day ${b.day}. ${plural(b.players, 'player')}.${b.topAnswer ? ` Top answer: ${b.topAnswer}.` : ''}`,
    }),
  )
}

async function dismiss(ctx: FeatureCtx): Promise<void> {
  const d = data
  if (!d) return
  dismissedDay = d.day
  render()
  const rsp = await ctx.post<WelcomeBackDismissRsp>(
    WelcomeBackEndpoint.Dismiss,
    {day: d.day},
  )
  if (!rsp.ok && rsp.error.code !== 'closed') ctx.toast(rsp.error.error)
}

let ctxRef: FeatureCtx | null = null

function render(): void {
  if (!root) return
  clear(root)
  const d = data
  if (!d || dismissedDay === d.day) {
    root.hidden = true
    return
  }
  const c = d.card
  appendAll(
    root,
    h('h2', {class: 'card-title f-welcome-back-title', text: 'Welcome back'}),
    h('p', {class: 'f-welcome-back-lead', text: awayText(c)}),
    c.top.length === 0
      ? false
      : h(
          'div',
          {class: 'stack f-welcome-back-missed'},
          h('h3', {
            class: 'f-welcome-back-h',
            text: 'Most played while you were gone',
          }),
          h('ul', {class: 'f-welcome-back-list'}, ...c.top.map(boardRow)),
        ),
    h('p', {class: 'muted f-welcome-back-streak', text: streakText(c)}),
    h(
      'div',
      {class: 'row'},
      h('button', {
        class: 'btn btn-ghost',
        text: 'Got it',
        attrs: {type: 'button'},
        on: {click: () => ctxRef && void dismiss(ctxRef)},
      }),
    ),
  )
  root.hidden = false
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    root = h('section', {
      class: 'card stack f-welcome-back',
      attrs: {'aria-label': 'Welcome back'},
    })
    root.hidden = true
    ctx.slots.header.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    data = isExtras(v) ? v : null
    render()
  },
})

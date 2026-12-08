// Feature "author-impact": under the results, "Your answer built tile #2. 340 players found it so
// far." for players whose answer to the prompt became a tile. Nothing when it missed the board.
// Server: src/server/features/author-impact.ts.
import type {GuessRsp} from '../../shared/api.ts'
import {
  type AuthorImpact,
  type AuthorImpactExtras,
  impactDetail,
  impactHeadline,
} from '../../shared/features/author-impact.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'author-impact'

let root: HTMLElement | null = null
let impact: AuthorImpact | null = null
let impactDay: number | null = null

function isExtras(v: unknown): v is AuthorImpactExtras {
  if (!v || typeof v !== 'object' || !('impact' in v)) return false
  const i = (v as AuthorImpactExtras).impact
  return (
    i === null ||
    (typeof i === 'object' &&
      typeof i.rank === 'number' &&
      typeof i.finds === 'number' &&
      typeof i.label === 'string')
  )
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  const i = impact
  if (!s || !i || impactDay !== s.day || s.guess?.status === 'playing') {
    root.hidden = true
    return
  }
  root.append(
    h(
      'p',
      {class: 'f-author-impact-head'},
      h('strong', {text: impactHeadline(i)}),
    ),
    h('p', {
      class: 'muted f-author-impact-detail',
      text: `You wrote “${i.answer}”, grouped as “${i.label}”. ${impactDetail(i)}`,
    }),
  )
  root.hidden = false
}

function take(v: unknown, day: number | null): boolean {
  if (!isExtras(v)) return false
  impact = v.impact
  impactDay = day
  return true
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-author-impact',
      attrs: {'aria-label': 'Your answer on this board'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    if (!take(ctx.extras<unknown>(ID), state.day) && impactDay !== state.day) {
      impact = null
      impactDay = null
    }
    render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    if (take(rsp.extras?.[ID], ctx.state()?.day ?? null)) render(ctx)
  },
})

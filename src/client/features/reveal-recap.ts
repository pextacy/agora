// Feature "reveal-recap": once the game is over, a compact "Your recap" card under the results
// shows the share grid squares; "Step through" opens a modal that walks through your own guesses
// in order (hit or miss, the tile each hit found, points and strikes after each step), so the
// grid you share can be explained. Different from ghost-replay, which replays the top player.
// Server: src/server/features/reveal-recap.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  type RecapStep,
  RevealRecapEndpoint,
  type RevealRecapRsp,
  stepText,
} from '../../shared/features/reveal-recap.ts'
import {clear, h, prefersReducedMotion} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'reveal-recap'
const C = `f-${ID}`

let root: HTMLElement | null = null
let recap: RevealRecapRsp | null = null
let recapDay: number | null = null
let loading = false

function finished(ctx: FeatureCtx): boolean {
  const g = ctx.state()?.guess
  return !!g && g.status !== 'playing' && g.history.length > 0
}

async function load(
  ctx: FeatureCtx,
  quiet: boolean,
): Promise<RevealRecapRsp | null> {
  const day = ctx.state()?.day ?? null
  if (recap && recapDay === day) return recap
  if (loading) return null
  loading = true
  const rsp = await ctx.get<RevealRecapRsp>(RevealRecapEndpoint.Recap)
  loading = false
  if (!rsp.ok) {
    if (!quiet) {
      if (rsp.error.code === 'login_required') {
        try {
          showLoginPrompt()
        } catch (err) {
          console.error('reveal-recap: showLoginPrompt failed', err)
        }
      }
      ctx.toast(rsp.error.error)
    }
    return null
  }
  recap = rsp.data
  recapDay = day
  return recap
}

function square(s: RecapStep, current = false): HTMLElement {
  return h('span', {
    class: `${C}-sq is-${s.outcome}${current ? ' is-current' : ''}`,
    text: String(s.n),
    attrs: {'aria-hidden': 'true'},
  })
}

function stepRow(s: RecapStep, strikesMax: number): HTMLElement {
  const text = stepText(s)
  return h(
    'li',
    {
      class: `${C}-step is-${s.outcome}`,
      attrs: {'aria-label': `Step ${s.n}. ${text}`},
    },
    square(s),
    h(
      'span',
      {class: `${C}-step-main`, attrs: {'aria-hidden': 'true'}},
      h('span', {class: `${C}-step-text`, text}),
      h('span', {
        class: `${C}-step-meta muted`,
        text: `${s.points} pts · ${s.strikes}/${strikesMax} strikes`,
      }),
    ),
  )
}

function summary(r: RevealRecapRsp): string {
  const hits = r.steps.filter(s => s.outcome === 'hit').length
  const misses = r.steps.length - hits
  return `${r.steps.length} guesses: ${hits} hit, ${misses} missed.`
}

function openModal(ctx: FeatureCtx, r: RevealRecapRsp): void {
  const reduce = prefersReducedMotion()
  let shown = reduce ? r.steps.length : 0
  const grid = h('div', {class: `${C}-grid`, attrs: {'aria-hidden': 'true'}})
  const list = h('ol', {
    class: `${C}-steps`,
    attrs: {'aria-label': 'Your guesses in order'},
  })
  const tail = h('div', {class: `stack ${C}-tail`})
  const prev = h('button', {
    class: 'btn btn-ghost',
    text: 'Back',
    attrs: {type: 'button', 'aria-label': 'Previous step'},
  })
  const next = h('button', {
    class: 'btn btn-primary',
    text: 'Next',
    attrs: {type: 'button', 'aria-label': 'Next step'},
  })
  const all = h('button', {
    class: 'btn btn-ghost',
    text: 'Show all',
    attrs: {type: 'button'},
  })
  const status = h('p', {
    class: `visually-hidden`,
    attrs: {role: 'status', 'aria-live': 'polite'},
  })

  const render = () => {
    clear(grid)
    clear(list)
    clear(tail)
    r.steps.forEach((s, i) => {
      grid.append(
        i < shown
          ? square(s, i === shown - 1)
          : h('span', {class: `${C}-sq is-pending`}),
      )
    })
    for (const s of r.steps.slice(0, shown))
      list.append(stepRow(s, r.strikesMax))
    prev.disabled = shown === 0
    next.disabled = shown >= r.steps.length
    all.hidden = shown >= r.steps.length
    if (shown >= r.steps.length) {
      const last = r.steps.at(-1)
      tail.append(
        h('p', {
          class: `${C}-end`,
          text:
            r.status === 'won'
              ? `You cleared the board with ${last?.points ?? 0} board points.`
              : `Out of strikes with ${last?.points ?? 0} board points.`,
        }),
      )
      if (r.missed.length > 0) {
        tail.append(
          h('p', {class: 'muted', text: 'Still hidden when you finished:'}),
          h(
            'ul',
            {class: `${C}-missed`},
            ...r.missed.map(m =>
              h('li', {text: `#${m.rank} ${m.label} (${m.share}%)`}),
            ),
          ),
        )
      }
    }
  }
  const step = (delta: number) => {
    shown = Math.max(0, Math.min(r.steps.length, shown + delta))
    render()
    const s = r.steps[shown - 1]
    status.textContent = s ? `Step ${s.n}. ${stepText(s)}` : ''
    // A button that just became disabled drops focus: move it to the other one.
    if (delta > 0 && next.disabled) prev.focus()
    else if (delta < 0 && prev.disabled) next.focus()
  }
  prev.addEventListener('click', () => step(-1))
  next.addEventListener('click', () => step(1))
  all.addEventListener('click', () => {
    shown = r.steps.length
    render()
    status.textContent = summary(r)
    prev.focus()
  })
  render()
  const body = h(
    'div',
    {class: `stack ${C}-modal`},
    h('p', {class: 'muted', text: `“${r.prompt}”. ${summary(r)}`}),
    h('p', {
      class: `muted ${C}-help`,
      text: 'Each numbered square is one guess, in share-grid order. The list below says what each one found or if it was a strike.',
    }),
    grid,
    h('div', {class: `row ${C}-controls`}, prev, next, all),
    list,
    tail,
    status,
  )
  ctx.openModal('Your recap', body, {wide: true})
  if (!reduce) next.focus()
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (!finished(ctx)) {
    ctx.toast('Finish this board to see your recap.')
    return
  }
  const r = await load(ctx, false)
  if (r) openModal(ctx, r)
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  const r = recap
  if (
    !s ||
    !r ||
    recapDay !== s.day ||
    !finished(ctx) ||
    r.steps.length === 0
  ) {
    root.hidden = true
    return
  }
  root.append(
    h('h2', {class: 'card-title', text: 'Your recap'}),
    h('p', {class: 'muted', text: summary(r)}),
    h(
      'div',
      {class: `${C}-grid`, attrs: {'aria-hidden': 'true'}},
      ...r.steps.map(st => square(st)),
    ),
    h(
      'div',
      {class: 'row'},
      h('button', {
        class: 'btn btn-ghost',
        text: 'Step through',
        attrs: {type: 'button', 'aria-label': 'Step through your guesses'},
        on: {click: () => openModal(ctx, r)},
      }),
    ),
  )
  root.hidden = false
}

async function sync(ctx: FeatureCtx): Promise<void> {
  const day = ctx.state()?.day ?? null
  if (recapDay !== day) {
    recap = null
    recapDay = null
  }
  if (!finished(ctx) || ctx.state()?.username == null) {
    renderCard(ctx)
    return
  }
  await load(ctx, true)
  renderCard(ctx)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Your recap',
  category: 'stats',
  description: 'Your guesses in order',
  visible: ctx => finished(ctx),
  open: ctx => void open(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: `card stack ${C}`,
      attrs: {'aria-label': 'Your recap'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_s, ctx) {
    void sync(ctx)
  },
  onFinish(_rsp, ctx) {
    recap = null
    recapDay = null
    void sync(ctx)
  },
})

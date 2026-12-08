// Feature "popular-misses": a results card "Everyone also guessed…" listing the most common
// wrong guesses on this board with player counts. Only shown once the viewer's game is over
// (the server only sends the list then). Mods get a "hide" button per row.
// Server: src/server/features/popular-misses.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  type PopularMissEntry,
  PopularMissesEndpoint,
  type PopularMissesExtras,
  type PopularMissesHideReq,
  type PopularMissesHideRsp,
  popularMissCountText,
} from '../../shared/features/popular-misses.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'popular-misses'

let card: HTMLElement | null = null
let data: PopularMissesExtras | null = null
let loading = false
/** Text currently being hidden by a moderator (its button shows busy). */
let hiding: string | null = null
/** Animate the bars once per fresh list (not on every re-render). */
let animate = false

function isExtras(v: unknown): v is PopularMissesExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<PopularMissesExtras>
  return (
    typeof x.boardDay === 'number' &&
    Array.isArray(x.entries) &&
    x.entries.every(
      e =>
        !!e &&
        typeof e.text === 'string' &&
        typeof e.count === 'number' &&
        typeof e.mine === 'boolean',
    )
  )
}

function gameOver(state: StateRsp | null): boolean {
  const s = state?.guess?.status
  return s === 'won' || s === 'lost'
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see what everyone guessed.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('popular-misses: showLoginPrompt failed', err)
  }
}

function setData(next: PopularMissesExtras | null): void {
  const changed =
    !!next &&
    (!data ||
      data.boardDay !== next.boardDay ||
      data.entries.map(e => `${e.text}:${e.count}`).join('|') !==
        next.entries.map(e => `${e.text}:${e.count}`).join('|'))
  data = next
  if (changed) animate = true
}

// ------------------------------------------------------------------ render

function row(
  e: PopularMissEntry,
  i: number,
  max: number,
  ctx: FeatureCtx,
): HTMLElement {
  const pct = max > 0 ? Math.max(4, Math.round((e.count / max) * 100)) : 0
  const count = popularMissCountText(e.count)
  const speech = `${i + 1}. “${e.text}”, ${count}${e.mine ? ', you guessed this too' : ''}`
  const bar = h('span', {
    class: `f-popular-misses-bar${animate && !reduceMotion() ? ' is-growing' : ''}`,
    attrs: {'aria-hidden': 'true', style: `--f-popular-misses-w:${pct}%`},
  })
  const hide =
    data?.isMod === true
      ? h('button', {
          class: 'btn btn-ghost f-popular-misses-hide',
          text: hiding === e.text ? '…' : '✕',
          attrs: {
            type: 'button',
            'aria-label': `Hide “${e.text}” from this list (moderators)`,
            title: 'Hide (moderators)',
            ...(hiding !== null ? {'aria-disabled': 'true'} : {}),
          },
          on: {click: () => void hideEntry(ctx, e.text)},
        })
      : null
  return h(
    'li',
    {
      class: `f-popular-misses-item${e.mine ? ' is-mine' : ''}`,
      attrs: {'aria-label': speech},
    },
    bar,
    h(
      'span',
      {class: 'f-popular-misses-row', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-popular-misses-rank', text: `${i + 1}`}),
      h('span', {class: 'f-popular-misses-text', text: `“${e.text}”`}),
      e.mine
        ? h('span', {class: 'badge f-popular-misses-mine', text: 'you too'})
        : null,
      h('span', {class: 'f-popular-misses-count', text: count}),
    ),
    hide,
  )
}

function render(ctx: FeatureCtx): void {
  const state = ctx.state()
  const show =
    !!data && gameOver(state) && state?.guess?.boardDay === data.boardDay
  if (!show || !data) {
    card?.remove()
    card = null
    return
  }
  if (!card) {
    card = h('section', {
      class: 'card f-popular-misses-card',
      attrs: {'aria-labelledby': 'f-popular-misses-title'},
    })
  }
  if (!card.isConnected) ctx.slots.resultsExtra.append(card)
  const hadFocus =
    document.activeElement instanceof HTMLElement &&
    card.contains(document.activeElement)
      ? document.activeElement.className
      : null
  clear(card)
  const x = data
  const max = x.entries.reduce((m, e) => Math.max(m, e.count), 0)
  const refresh = h('button', {
    class: 'btn btn-ghost f-popular-misses-refresh',
    text: loading ? 'Updating…' : 'Update',
    attrs: {
      type: 'button',
      'aria-label': 'Update the list',
      title: 'Update',
      ...(loading ? {'aria-disabled': 'true'} : {}),
    },
    on: {click: () => void load(ctx, true)},
  })
  card.append(
    h(
      'div',
      {class: 'f-popular-misses-head'},
      h('h3', {
        class: 'card-title',
        text: 'Everyone also guessed',
        attrs: {id: 'f-popular-misses-title'},
      }),
      refresh,
    ),
    h('p', {
      class: 'card-sub f-popular-misses-sub',
      text:
        x.entries.length > 0
          ? 'The most common wrong guesses on this board.'
          : 'No wrong guess has been made by more than one player yet. Check back later.',
    }),
  )
  if (x.entries.length > 0) {
    card.append(
      h(
        'ol',
        {
          class: 'f-popular-misses-list',
          attrs: {'aria-label': 'Most common wrong guesses'},
        },
        ...x.entries.map((e, i) => row(e, i, max, ctx)),
      ),
    )
  }
  if (x.totalMisses > 0) {
    card.append(
      h('p', {
        class: 'muted f-popular-misses-total',
        text: `${x.totalMisses} wrong ${x.totalMisses === 1 ? 'guess' : 'guesses'} so far today.`,
      }),
    )
  }
  animate = false
  if (hadFocus?.includes('f-popular-misses-refresh')) refresh.focus()
}

// ------------------------------------------------------------------ actions

async function load(ctx: FeatureCtx, user: boolean): Promise<void> {
  if (loading) return
  if (ctx.state()?.username === null) {
    if (user) promptLogin(ctx)
    return
  }
  loading = true
  render(ctx)
  const rsp = await ctx.get<PopularMissesExtras>(PopularMissesEndpoint.Top)
  loading = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') {
      if (user) promptLogin(ctx)
    } else if (user) ctx.toast(rsp.error.error)
    render(ctx)
    return
  }
  if (isExtras(rsp.data)) setData(rsp.data)
  render(ctx)
  if (user) announce('Wrong-guess list updated.')
}

async function hideEntry(ctx: FeatureCtx, text: string): Promise<void> {
  if (hiding !== null) return
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  hiding = text
  render(ctx)
  const body: PopularMissesHideReq = {text}
  const rsp = await ctx.post<PopularMissesHideRsp>(
    PopularMissesEndpoint.Hide,
    body,
  )
  hiding = null
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    render(ctx)
    return
  }
  if (isExtras(rsp.data)) setData(rsp.data)
  render(ctx)
  ctx.toast(`Hidden “${text}” from the list.`)
  announce(`Hidden “${text}”.`)
  card?.querySelector<HTMLButtonElement>('.f-popular-misses-refresh')?.focus()
}

registerFeature({
  id: ID,
  mount(ctx) {
    const v = ctx.extras<unknown>(ID)
    setData(isExtras(v) ? v : null)
    render(ctx)
  },
  onState(state, ctx) {
    const v = state.extras?.[ID]
    setData(isExtras(v) ? v : null)
    render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) {
      setData(v)
      render(ctx)
    }
  },
  onFinish(rsp, ctx) {
    // Give-up and other non-guess finishes do not carry this feature's guess extras.
    const v = rsp.extras?.[ID]
    if (isExtras(v)) {
      setData(v)
      render(ctx)
      return
    }
    if (data?.boardDay === rsp.state.boardDay) {
      render(ctx)
      return
    }
    void load(ctx, false)
  },
})

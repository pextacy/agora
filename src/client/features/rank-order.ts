// Feature "rank-order": hub panel ("✦ More" → Rank order). Five answers of a past board come
// shuffled; the player orders them by share (tap one, then tap another to swap; or select one
// and move it with the arrow keys) and submits. Shares come from the server only after submit.
// Practice only. Server: src/server/features/rank-order.ts.
import {
  RankOrderEndpoint,
  type RankOrderMeRsp,
  type RankOrderStartRsp,
  type RankOrderSubmitReq,
  type RankOrderSubmitRsp,
  swapPlaces,
} from '../../shared/features/rank-order.ts'
import {h} from '../dom.ts'
import {
  openPracticePanel,
  type PracticePanel,
  practiceBtn,
  practiceError,
  practiceLogin,
  practiceNote,
} from './higher-lower.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut} from './registry.ts'

const ID = 'rank-order'
const NAME = 'rank order'

type Round = {
  panel: PracticePanel
  start: RankOrderStartRsp
  /** Indexes into start.items, top place first. */
  order: number[]
  /** Place currently picked up for a swap, or null. */
  selected: number | null
  busy: boolean
  list: HTMLOListElement
}

let current: PracticePanel | null = null

function drawList(ctx: FeatureCtx, r: Round, focusPlace?: number): void {
  const n = r.order.length
  r.list.replaceChildren(
    ...r.order.map((item, place) => {
      const label = r.start.items[item] ?? ''
      const picked = r.selected === place
      const b = h(
        'button',
        {
          class: `f-rank-order-item${picked ? ' is-selected' : ''}`,
          attrs: {
            type: 'button',
            'aria-pressed': String(picked),
            'aria-label': `Place ${place + 1} of ${n}: ${label}.${picked ? ' Selected. Pick another place to swap, or use the arrow keys.' : ''}`,
            'data-place': String(place),
          },
          on: {
            click: () => tap(ctx, r, place),
            keydown: ev => {
              if (r.selected !== place) return
              const to =
                ev.key === 'ArrowUp'
                  ? place - 1
                  : ev.key === 'ArrowDown'
                    ? place + 1
                    : null
              if (to === null || to < 0 || to >= n) return
              ev.preventDefault()
              r.order = swapPlaces(r.order, place, to)
              r.selected = to
              drawList(ctx, r, to)
              r.panel.announce(`${label} moved to place ${to + 1}.`)
            },
          },
        },
        h('span', {
          class: 'f-rank-order-place',
          text: String(place + 1),
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {class: 'f-rank-order-label', text: label}),
      )
      return h('li', {}, b)
    }),
  )
  if (focusPlace !== undefined) {
    r.list
      .querySelector<HTMLButtonElement>(`[data-place="${focusPlace}"]`)
      ?.focus()
  }
}

function tap(ctx: FeatureCtx, r: Round, place: number): void {
  if (r.busy) return
  if (r.selected === null) {
    r.selected = place
    drawList(ctx, r, place)
    return
  }
  if (r.selected === place) {
    r.selected = null
    drawList(ctx, r, place)
    return
  }
  const from = r.selected
  r.order = swapPlaces(r.order, from, place)
  r.selected = null
  drawList(ctx, r, place)
  r.panel.announce(`Swapped places ${from + 1} and ${place + 1}.`)
}

function renderResult(
  ctx: FeatureCtx,
  panel: PracticePanel,
  res: RankOrderSubmitRsp,
): void {
  const again = practiceBtn('Another board', 'btn-primary', () => {
    again.disabled = true
    void start(ctx, again)
  })
  const headline =
    res.correct === res.total
      ? 'Perfect order.'
      : `${res.correct} of ${res.total} in the right place.`
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('h3', {class: 'f-rank-order-h', text: headline}),
      h(
        'ol',
        {class: 'f-rank-order-result', attrs: {'aria-label': 'Your order'}},
        ...res.places.map((p, i) =>
          h(
            'li',
            {
              class: `f-rank-order-row ${p.right ? 'is-right' : 'is-wrong'}`,
              attrs: {
                'aria-label': `Place ${i + 1}: ${p.label}, ${p.share}%, ${p.right ? 'right' : `should be ${res.answer[i]?.label ?? ''}`}`,
              },
            },
            h('span', {class: 'f-rank-order-label', text: p.label}),
            h('span', {class: 'f-rank-order-share', text: `${p.share}%`}),
            h('span', {
              class: 'f-rank-order-mark',
              text: p.right ? 'Right' : 'Wrong',
              attrs: {'aria-hidden': 'true'},
            }),
          ),
        ),
      ),
      res.correct < res.total
        ? h(
            'p',
            {class: 'muted f-rank-order-truth'},
            `Right order: ${res.answer.map(a => `${a.label} ${a.share}%`).join(', ')}`,
          )
        : null,
      h('p', {
        class: 'muted',
        text: `Rounds ${res.stats.played} · Perfect ${res.stats.perfect}`,
      }),
      h('div', {class: 'row'}, again),
    ),
  )
  panel.announce(headline)
  again.focus()
}

async function submit(ctx: FeatureCtx, r: Round): Promise<void> {
  if (r.busy) return
  r.busy = true
  const body: RankOrderSubmitReq = {
    sessionId: r.start.sessionId,
    order: r.order,
  }
  const rsp = await ctx.post<RankOrderSubmitRsp>(RankOrderEndpoint.Submit, body)
  if (!r.panel.alive() || current !== r.panel) return
  if (!rsp.ok) {
    r.busy = false
    practiceError(ctx, rsp.error, NAME)
    return
  }
  renderResult(ctx, r.panel, rsp.data)
}

async function start(ctx: FeatureCtx, btn?: HTMLButtonElement): Promise<void> {
  const panel = current
  if (!panel) return
  const rsp = await ctx.post<RankOrderStartRsp>(RankOrderEndpoint.Start, {})
  if (!panel.alive() || current !== panel) return
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    // Let the player try again.
    if (btn) {
      btn.disabled = false
      btn.focus()
    }
    return
  }
  const list = h('ol', {
    class: 'f-rank-order-list',
    attrs: {'aria-label': 'Your order, biggest share first'},
  })
  const r: Round = {
    panel,
    start: rsp.data,
    order: rsp.data.items.map((_, i) => i),
    selected: null,
    busy: false,
    list,
  }
  const go = practiceBtn('Check my order', 'btn-primary', () => {
    void submit(ctx, r)
  })
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('p', {class: 'f-rank-order-prompt', text: rsp.data.prompt}),
      rsp.data.seeded
        ? h('p', {
            class: 'muted f-rank-order-note',
            text: 'This board was built from sample answers.',
          })
        : null,
      h('p', {
        class: 'muted f-rank-order-note',
        text: 'Biggest share at the top. Tap an answer, then tap another to swap them.',
      }),
      list,
      h('div', {class: 'row'}, go),
    ),
  )
  drawList(ctx, r, 0)
}

async function intro(ctx: FeatureCtx, panel: PracticePanel): Promise<void> {
  const go = practiceBtn('Start', 'btn-primary', () => {
    go.disabled = true
    void start(ctx, go)
  })
  const stats = h('p', {class: 'muted', text: ''})
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('p', {
        text: 'Five answers from a past board, shuffled. Put them in order of how many people gave each one.',
      }),
      stats,
      practiceNote(),
      go,
    ),
  )
  go.focus()
  const rsp = await ctx.get<RankOrderMeRsp>(RankOrderEndpoint.Me)
  if (!panel.alive() || !rsp.ok) return
  if (!rsp.data.available) {
    stats.textContent =
      'There are no past boards yet. Check back in a few days.'
    go.disabled = true
    return
  }
  const s = rsp.data.stats
  stats.textContent =
    s.played > 0 ? `Rounds ${s.played} · Perfect ${s.perfect}` : ''
}

export function openRankOrder(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    practiceLogin(ctx, NAME)
    return
  }
  current?.close()
  const panel = openPracticePanel(ctx, 'Rank order', 'f-rank-order', () => {
    if (current === panel) current = null
  })
  current = panel
  void intro(ctx, panel)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Rank order',
  description: 'Sort a past board by share',
  category: 'play',
  open: openRankOrder,
})

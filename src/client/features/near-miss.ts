// Feature "near-miss": "Close." toast when a miss matched an answer ranked just below the
// board, and a "The long tail" card + modal (ranks 9–40 with shares) once the game is over.
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  NearMissEndpoint,
  type NearMissEntry,
  type NearMissGuessExtras,
  type NearMissHit,
  type NearMissListRsp,
  type NearMissRemoveRsp,
  type NearMissState,
  nearMissShareText,
} from '../../shared/features/near-miss.ts'
import {clear, h, prefersReducedMotion, vibrate} from '../dom.ts'
import {getPrefs} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'near-miss'

let data: NearMissState | null = null
let card: HTMLElement | null = null
/** Near misses this view saw, keyed by rank (shown in the card). */
const seen = new Map<number, NearMissHit>()

function isState(v: unknown): v is NearMissState {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o.boardDay === 'number' && typeof o.count === 'number'
}

function reducedMotion(): boolean {
  const motion = getPrefs().motion
  if (motion === 'reduced') return true
  if (motion === 'full') return false
  return prefersReducedMotion()
}

function hapticsOn(): boolean {
  return getPrefs().haptics !== false
}

function gameOver(state: StateRsp | null): boolean {
  const s = state?.guess?.status
  return s === 'won' || s === 'lost'
}

function rankRange(d: NearMissState): string {
  return d.fromRank !== null ? `#${d.fromRank} to #40` : ''
}

// ------------------------------------------------------------------ card

function renderCard(ctx: FeatureCtx): void {
  const state = ctx.state()
  const show =
    !!data &&
    !data.seeded &&
    data.count > 0 &&
    gameOver(state) &&
    state?.guess?.boardDay === data.boardDay
  if (!show || !data) {
    card?.remove()
    card = null
    return
  }
  if (!card) {
    card = h('section', {
      class: 'card f-near-miss-card',
      attrs: {'aria-label': 'Answers that just missed the board'},
    })
  }
  if (!card.isConnected) ctx.slots.resultsExtra.append(card)
  clear(card)
  const n = data.count
  const lines: HTMLElement[] = [
    h('h3', {class: 'card-title', text: 'The long tail'}),
    h('p', {
      class: 'card-sub',
      text: `${n} more ${n === 1 ? 'answer' : 'answers'} just missed the board (${rankRange(data)}).`,
    }),
  ]
  if (seen.size > 0) {
    const best = [...seen.values()].sort((a, b) => a.rank - b.rank)[0]
    if (best) {
      lines.push(
        h('p', {
          class: 'f-near-miss-note',
          text:
            seen.size === 1
              ? `So close: “${best.label}” was #${best.rank}.`
              : `${seen.size} of your misses were in the long tail. Best was “${best.label}” at #${best.rank}.`,
        }),
      )
    }
  }
  lines.push(
    h('button', {
      class: 'btn btn-ghost f-near-miss-open',
      text: 'See ranks just below the board',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {click: () => openTail(ctx)},
    }),
  )
  card.append(...lines)
}

// ------------------------------------------------------------------ modal

function entryRow(
  e: NearMissEntry,
  maxCount: number,
  rsp: NearMissListRsp,
  ctx: FeatureCtx,
  onRemoved: (key: string, rsp: NearMissRemoveRsp) => void,
): HTMLElement {
  const pct =
    maxCount > 0 ? Math.max(3, Math.round((e.count / maxCount) * 100)) : 0
  const share = nearMissShareText(e.share, e.count)
  const bar = h(
    'div',
    {class: 'f-near-miss-track', attrs: {'aria-hidden': 'true'}},
    h('div', {
      class: 'f-near-miss-bar',
      attrs: {style: `width:${pct}%`},
    }),
  )
  const row = h(
    'li',
    {class: `f-near-miss-row${e.guessed ? ' is-guessed' : ''}`},
    h('span', {class: 'f-near-miss-rank', text: `#${e.rank}`}),
    h(
      'div',
      {class: 'f-near-miss-main'},
      h(
        'div',
        {class: 'f-near-miss-line'},
        h('span', {class: 'f-near-miss-label', text: e.label}),
        e.guessed
          ? h('span', {class: 'badge f-near-miss-you', text: 'you guessed'})
          : null,
        h('span', {class: 'f-near-miss-share', text: share}),
      ),
      bar,
      h('span', {
        class: 'visually-hidden',
        text: `${e.count} ${e.count === 1 ? 'answer' : 'answers'}`,
      }),
    ),
  )
  row.setAttribute(
    'aria-label',
    `Rank ${e.rank}: ${e.label}, ${share} of answers (${e.count})${e.guessed ? ', you guessed this' : ''}`,
  )
  if (rsp.isMod) {
    let armed = false
    const btn = h('button', {
      class: 'btn btn-ghost f-near-miss-remove',
      text: 'Remove',
      attrs: {type: 'button', 'aria-label': `Remove “${e.label}” (moderator)`},
    })
    btn.addEventListener('click', async () => {
      if (!armed) {
        armed = true
        btn.textContent = 'Confirm'
        btn.classList.add('is-armed')
        setTimeout(() => {
          if (!btn.isConnected || btn.disabled) return
          armed = false
          btn.textContent = 'Remove'
          btn.classList.remove('is-armed')
        }, 4000)
        return
      }
      btn.disabled = true
      btn.textContent = 'Removing…'
      const out = await ctx.post<NearMissRemoveRsp>(NearMissEndpoint.Remove, {
        key: e.key,
      })
      if (!out.ok) {
        ctx.toast(out.error.error)
        btn.disabled = false
        armed = false
        btn.textContent = 'Remove'
        btn.classList.remove('is-armed')
        return
      }
      row.remove()
      onRemoved(e.key, out.data)
    })
    row.append(btn)
  }
  return row
}

function renderList(
  body: HTMLElement,
  rsp: NearMissListRsp,
  ctx: FeatureCtx,
): void {
  clear(body)
  if (rsp.seeded) {
    body.append(
      h('p', {
        class: 'muted',
        text: 'This board was seeded (not enough real answers), so there is no long tail.',
      }),
    )
    return
  }
  if (rsp.entries.length === 0) {
    body.append(
      h('p', {
        class: 'muted',
        text:
          rsp.removed > 0
            ? 'Nothing to show: the remaining long-tail answers were removed by moderators.'
            : 'Every other answer was a one-off, so nothing else made the list.',
      }),
    )
    return
  }
  const guessed = rsp.entries.filter(e => e.guessed).length
  const maxCount = rsp.entries.reduce((m, e) => Math.max(m, e.count), 0)
  const intro = h(
    'p',
    {class: 'f-near-miss-intro'},
    `“${rsp.prompt}”: the answers ranked just below the board’s ${rsp.boardTiles} tiles, out of ${rsp.total.toLocaleString('en-US')} valid answers.`,
  )
  const summary =
    guessed > 0
      ? h('p', {
          class: 'f-near-miss-note',
          text: `You guessed ${guessed} of these.`,
        })
      : null
  const list = h('ol', {
    class: `f-near-miss-list${reducedMotion() ? '' : ' is-animated'}`,
    attrs: {'aria-label': 'Long-tail answers'},
  })
  const footer = h('p', {
    class: 'muted f-near-miss-foot',
    text: `Only answers given by at least 2 players are listed (down to #40).${rsp.removed > 0 ? ` ${rsp.removed} removed by moderators.` : ''}`,
  })
  const onRemoved = (_key: string, out: NearMissRemoveRsp): void => {
    ctx.toast('Removed from the long tail.')
    footer.textContent = `Only answers given by at least 2 players are listed (down to #40). ${out.removed} removed by moderators.`
    if (data) {
      data = {...data, count: out.count}
      renderCard(ctx)
    }
    if (list.children.length === 0)
      list.replaceWith(
        h('p', {class: 'muted', text: 'No long-tail answers left.'}),
      )
  }
  rsp.entries.forEach((e, i) => {
    const row = entryRow(e, maxCount, rsp, ctx, onRemoved)
    if (!reducedMotion())
      row.style.setProperty('--f-near-miss-delay', `${Math.min(i, 20) * 30}ms`)
    list.append(row)
  })
  body.append(intro, summary ?? '', list, footer)
}

async function openTail(ctx: FeatureCtx): Promise<void> {
  const body = h(
    'div',
    {class: 'f-near-miss-body', attrs: {'aria-busy': 'true'}},
    h(
      'div',
      {class: 'f-near-miss-loading', attrs: {role: 'status'}},
      h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
      h('span', {class: 'muted', text: 'Loading…'}),
    ),
  )
  let open = true
  ctx.openModal('The long tail', body, {
    onClose: () => {
      open = false
    },
  })
  const rsp = await ctx.get<NearMissListRsp>(NearMissEndpoint.List)
  if (!open) return
  body.removeAttribute('aria-busy')
  if (!rsp.ok) {
    clear(body)
    const retry = h('button', {
      class: 'btn btn-ghost',
      text: 'Try again',
      attrs: {type: 'button'},
      on: {click: () => void openTail(ctx)},
    })
    body.append(
      h('p', {
        class: 'error-box',
        attrs: {role: 'alert'},
        text: rsp.error.error,
      }),
      rsp.error.status === 0 || rsp.error.status >= 500 ? retry : '',
    )
    return
  }
  renderList(body, rsp.data, ctx)
}

// ------------------------------------------------------------------ toast

function closeToast(hit: NearMissHit, ctx: FeatureCtx): void {
  ctx.toast(
    `Close. “${hit.label}” was #${hit.rank} with ${nearMissShareText(hit.share, hit.count)}`,
  )
  if (hapticsOn()) vibrate([12, 40, 12])
}

registerFeature({
  id: ID,
  mount(ctx) {
    const v = ctx.extras<unknown>(ID)
    data = isState(v) ? v : null
    renderCard(ctx)
  },
  onState(state, ctx) {
    const v = state.extras?.[ID]
    const next = isState(v) ? v : null
    if (next?.boardDay !== data?.boardDay) seen.clear()
    data = next
    renderCard(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID] as NearMissGuessExtras | undefined
    if (!isState(v)) return
    if (v.boardDay !== data?.boardDay) seen.clear()
    data = {
      boardDay: v.boardDay,
      seeded: v.seeded,
      count: v.count,
      fromRank: v.fromRank,
    }
    if (rsp.result === 'miss' && v.close) {
      seen.set(v.close.rank, v.close)
      closeToast(v.close, ctx)
    }
    renderCard(ctx)
  },
  onFinish(_rsp, ctx) {
    renderCard(ctx)
  },
})

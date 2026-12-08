// Feature "word-cloud": once the game is over, a results card opens a modal with a word cloud of
// the raw answers behind the board (sized spans in a deterministic, centre-out layout; no
// external libraries). A "List" toggle shows the same words ranked, for screen readers and small
// screens; moderators can hide a word. Also reachable from the "✦ More" hub.
// Server: src/server/features/word-cloud.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  type CloudItem,
  layoutCloud,
  WordCloudEndpoint,
  type WordCloudRemoveRsp,
  type WordCloudRsp,
  type WordCloudState,
  wordCloudCountText,
} from '../../shared/features/word-cloud.ts'
import {clear, h, prefersReducedMotion} from '../dom.ts'
import {getPrefs} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'word-cloud'

let data: WordCloudState | null = null
let card: HTMLElement | null = null

export function isWordCloudState(v: unknown): v is WordCloudState {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    typeof o.boardDay === 'number' &&
    typeof o.words === 'number' &&
    typeof o.answers === 'number'
  )
}

function reducedMotion(): boolean {
  const motion = getPrefs().motion
  if (motion === 'reduced') return true
  if (motion === 'full') return false
  return prefersReducedMotion()
}

function gameOver(state: StateRsp | null): boolean {
  const s = state?.guess?.status
  return s === 'won' || s === 'lost'
}

function available(ctx: FeatureCtx): boolean {
  const state = ctx.state()
  return !!data && data.words > 0 && state?.guess?.boardDay === data.boardDay
}

function askLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in and play the board to see the word cloud.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('word-cloud: showLoginPrompt failed', err)
  }
}

// ------------------------------------------------------------------ card

function renderCard(ctx: FeatureCtx): void {
  const show = available(ctx) && gameOver(ctx.state())
  if (!show || !data) {
    card?.remove()
    card = null
    return
  }
  if (!card) {
    card = h('section', {
      class: 'card f-word-cloud-card',
      attrs: {'aria-label': 'Word cloud of the answers'},
    })
  }
  if (!card.isConnected) ctx.slots.resultsExtra.append(card)
  clear(card)
  card.append(
    h('h3', {class: 'card-title', text: 'Word cloud'}),
    h('p', {
      class: 'card-sub',
      text: `The ${data.words} most-used ${data.words === 1 ? 'word' : 'words'} in the ${wordCloudCountText(data.answers)} behind this board.`,
    }),
    h('button', {
      class: 'btn btn-ghost f-word-cloud-open',
      text: '☁️ See the word cloud',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {click: () => void openCloud(ctx)},
    }),
  )
}

// ------------------------------------------------------------------ modal

type View = 'cloud' | 'list'

function wordLabel(it: CloudItem): string {
  return `${it.word}: ${wordCloudCountText(it.count)}, rank ${it.rank}`
}

function cloudView(items: readonly CloudItem[], animate: boolean): HTMLElement {
  const list = h('ul', {
    class: `f-word-cloud-cloud${animate ? ' is-animated' : ''}`,
    attrs: {'aria-label': 'Word cloud, largest words used most'},
  })
  items.forEach((it, i) => {
    const li = h(
      'li',
      {
        class: `f-word-cloud-word f-word-cloud-s${it.size} f-word-cloud-t${it.tone}`,
        attrs: {
          title: wordCloudCountText(it.count),
          'aria-label': wordLabel(it),
        },
      },
      it.word,
    )
    if (animate) {
      li.style.setProperty('--f-word-cloud-delay', `${Math.min(i, 40) * 18}ms`)
    }
    list.append(li)
  })
  return list
}

function listView(items: readonly CloudItem[]): HTMLElement {
  const ranked = [...items].sort((a, b) => a.rank - b.rank)
  const max = ranked[0]?.count ?? 1
  return h(
    'ol',
    {class: 'f-word-cloud-list', attrs: {'aria-label': 'Words by use'}},
    ...ranked.map(it =>
      h(
        'li',
        {class: 'f-word-cloud-row', attrs: {'aria-label': wordLabel(it)}},
        h('span', {class: 'f-word-cloud-rank', text: `#${it.rank}`}),
        h('span', {class: 'f-word-cloud-label', text: it.word}),
        h(
          'span',
          {class: 'f-word-cloud-track', attrs: {'aria-hidden': 'true'}},
          h('span', {
            class: 'f-word-cloud-bar',
            attrs: {
              style: `width:${Math.max(4, Math.round((it.count / max) * 100))}%`,
            },
          }),
        ),
        h('span', {class: 'f-word-cloud-count', text: String(it.count)}),
      ),
    ),
  )
}

function modPanel(
  rsp: WordCloudRsp,
  ctx: FeatureCtx,
  onRemoved: (word: string, out: WordCloudRemoveRsp) => void,
): HTMLElement {
  const panel = h(
    'details',
    {class: 'f-word-cloud-mod'},
    h('summary', {text: 'Moderator: hide a word'}),
  )
  const row = h('div', {class: 'f-word-cloud-mod-row'})
  rsp.words.forEach(w => {
    let armed = false
    const btn = h('button', {
      class: 'btn btn-ghost f-word-cloud-remove',
      text: w.word,
      attrs: {type: 'button', 'aria-label': `Hide “${w.word}” (moderator)`},
    })
    btn.addEventListener('click', async () => {
      if (!armed) {
        armed = true
        btn.textContent = `Hide “${w.word}”?`
        btn.classList.add('is-armed')
        setTimeout(() => {
          if (!btn.isConnected || btn.disabled) return
          armed = false
          btn.textContent = w.word
          btn.classList.remove('is-armed')
        }, 4000)
        return
      }
      btn.disabled = true
      btn.textContent = 'Hiding…'
      const out = await ctx.post<WordCloudRemoveRsp>(WordCloudEndpoint.Remove, {
        word: w.word,
      })
      if (!out.ok) {
        ctx.toast(out.error.error)
        btn.disabled = false
        armed = false
        btn.textContent = w.word
        btn.classList.remove('is-armed')
        return
      }
      btn.remove()
      onRemoved(w.word, out.data)
    })
    row.append(btn)
  })
  panel.append(row)
  return panel
}

function renderCloud(
  body: HTMLElement,
  rsp: WordCloudRsp,
  ctx: FeatureCtx,
): void {
  clear(body)
  if (rsp.words.length === 0) {
    body.append(
      h('p', {
        class: 'muted',
        text:
          rsp.removed > 0
            ? 'Nothing to show: the remaining words were hidden by moderators.'
            : 'Not enough answers to draw a word cloud for this board.',
      }),
    )
    return
  }
  let words = rsp.words
  let view: View = 'cloud'
  const animate = !reducedMotion()
  const intro = h(
    'p',
    {class: 'f-word-cloud-intro'},
    `“${rsp.prompt}”: the words players used most across ${wordCloudCountText(rsp.answers)}.`,
  )
  const stage = h('div', {class: 'f-word-cloud-stage'})
  const live = h('p', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const toggle = h('button', {
    class: 'btn btn-ghost f-word-cloud-toggle',
    attrs: {type: 'button', 'aria-pressed': 'false'},
    text: 'Show as list',
  })
  const draw = (first: boolean) => {
    clear(stage)
    const items = layoutCloud(words)
    stage.append(
      view === 'cloud' ? cloudView(items, animate && first) : listView(items),
    )
    toggle.textContent = view === 'cloud' ? 'Show as list' : 'Show as cloud'
    toggle.setAttribute('aria-pressed', view === 'list' ? 'true' : 'false')
  }
  toggle.addEventListener('click', () => {
    view = view === 'cloud' ? 'list' : 'cloud'
    draw(false)
    live.textContent =
      view === 'list'
        ? 'Showing words as a ranked list.'
        : 'Showing the word cloud.'
  })
  const foot = h('p', {class: 'muted f-word-cloud-foot'})
  const footText = (removed: number) =>
    `Each answer counts a word once; common words like “the” are skipped.${rsp.seeded ? ' The board was seeded, but these are the real answers.' : ''}${removed > 0 ? ` ${removed} hidden by moderators.` : ''}`
  foot.textContent = footText(rsp.removed)
  body.append(
    intro,
    h('div', {class: 'f-word-cloud-tools'}, toggle),
    stage,
    live,
    foot,
  )
  if (rsp.isMod) {
    body.append(
      modPanel(rsp, ctx, (word, out) => {
        words = words.filter(w => w.word !== word)
        foot.textContent = footText(out.removed)
        live.textContent = `“${word}” hidden.`
        ctx.toast('Hidden from the word cloud.')
        if (data) {
          data = {...data, words: out.words}
          renderCard(ctx)
        }
        if (words.length === 0) {
          clear(stage)
          stage.append(h('p', {class: 'muted', text: 'No words left to show.'}))
        } else {
          draw(false)
        }
      }),
    )
  }
  draw(true)
}

async function openCloud(ctx: FeatureCtx): Promise<void> {
  const state = ctx.state()
  if (!state?.username) {
    askLogin(ctx)
    return
  }
  const body = h(
    'div',
    {class: 'f-word-cloud-body', attrs: {'aria-busy': 'true'}},
    h(
      'div',
      {class: 'f-word-cloud-loading', attrs: {role: 'status'}},
      h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
      h('span', {class: 'muted', text: 'Gathering the words…'}),
    ),
  )
  let open = true
  ctx.openModal('Word cloud', body, {
    wide: true,
    onClose: () => {
      open = false
    },
  })
  const rsp = await ctx.get<WordCloudRsp>(WordCloudEndpoint.Cloud)
  if (!open) return
  body.removeAttribute('aria-busy')
  if (!rsp.ok) {
    clear(body)
    if (rsp.error.code === 'login_required') {
      askLogin(ctx)
    }
    const retry = h('button', {
      class: 'btn btn-ghost',
      text: 'Try again',
      attrs: {type: 'button'},
      on: {click: () => void openCloud(ctx)},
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
  renderCloud(body, rsp.data, ctx)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'stats',
  icon: '☁️',
  label: 'Word cloud',
  description: 'The words behind the board',
  visible: ctx => available(ctx),
  open(ctx) {
    if (!ctx.state()?.username) {
      askLogin(ctx)
      return
    }
    if (!gameOver(ctx.state())) {
      ctx.toast(
        'Finish the board first: the word cloud would give answers away.',
      )
      return
    }
    void openCloud(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    const v = ctx.extras<unknown>(ID)
    data = isWordCloudState(v) ? v : null
    renderCard(ctx)
  },
  onState(state, ctx) {
    const v = state.extras?.[ID]
    data = isWordCloudState(v) ? v : null
    renderCard(ctx)
  },
  onFinish(_rsp, ctx) {
    renderCard(ctx)
  },
})

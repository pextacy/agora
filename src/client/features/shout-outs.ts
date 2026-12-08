// Feature "shout-outs": send a preset kudos to a player on today's leaderboard. A small card
// under the results shows what you received today and opens the picker; the same picker is a
// "✦ More" hub item. Server: src/server/features/shout-outs.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  SHOUT_KINDS,
  SHOUT_LABEL,
  SHOUT_OUTS_ID,
  type ShoutBoardRsp,
  type ShoutKind,
  ShoutOutsEndpoint,
  type ShoutOutsExtras,
  type ShoutPlayer,
  type ShoutSendRsp,
  tallyLine,
} from '../../shared/features/shout-outs.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = SHOUT_OUTS_ID

let root: HTMLElement | null = null
let extras: ShoutOutsExtras | null = null
/** Body of the open picker modal, re-rendered after each send. */
let pickerBody: HTMLElement | null = null
let board: ShoutBoardRsp | null = null
let sending = false
/** data-focus of the picker control to restore after a re-render. */
let focusKey: string | null = null

function isExtras(v: unknown): v is ShoutOutsExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as ShoutOutsExtras).loggedIn === 'boolean' &&
    !!(v as ShoutOutsExtras).received
  )
}

function kudosButtons(ctx: FeatureCtx, p: ShoutPlayer): HTMLElement {
  if (p.you) {
    return h('span', {class: 'f-shout-outs-note muted', text: 'You'})
  }
  if (p.sent) {
    return h('span', {
      class: 'f-shout-outs-note',
      text: `Sent ${SHOUT_LABEL[p.sent]}`,
    })
  }
  const out = board ? board.sentToday >= board.limit : false
  return h(
    'div',
    {
      class: 'f-shout-outs-kinds',
      attrs: {role: 'group', 'aria-label': `Shout-outs for u/${p.username}`},
    },
    ...SHOUT_KINDS.map(k => {
      const b = h('button', {
        class: 'btn btn-ghost f-shout-outs-kind',
        text: SHOUT_LABEL[k],
        attrs: {
          type: 'button',
          'aria-label': `Send ${SHOUT_LABEL[k]} to u/${p.username}`,
          'data-focus': `${p.username}:${k}`,
        },
        on: {click: () => void send(ctx, p.username, k)},
      })
      b.disabled = out || sending
      return b
    }),
  )
}

function renderPicker(ctx: FeatureCtx): void {
  if (!pickerBody || !board) return
  const active = document.activeElement
  // Keep the focus target across the "sending" render, where every button is disabled.
  if (
    active instanceof HTMLElement &&
    pickerBody.contains(active) &&
    !(focusKey && active.getAttribute('data-focus') === 'help')
  ) {
    focusKey = active.getAttribute('data-focus') ?? 'help'
  }
  clear(pickerBody)
  const left = Math.max(0, board.limit - board.sentToday)
  const got = tallyLine(board.received)
  pickerBody.append(
    h('p', {
      class: 'muted f-shout-outs-help',
      attrs: {tabindex: '-1', 'data-focus': 'help'},
      text:
        board.players.length === 0
          ? 'Nobody has finished today’s board yet. Check back later.'
          : `${left} of ${board.limit} shout-outs left today. One per player.`,
    }),
    got ? h('p', {class: 'f-shout-outs-got', text: `You got: ${got}`}) : '',
    h(
      'ol',
      {
        class: 'f-shout-outs-list',
        attrs: {'aria-label': 'Today’s leaderboard'},
      },
      ...board.players.map(p =>
        h(
          'li',
          {class: `f-shout-outs-row${p.you ? ' is-you' : ''}`},
          h(
            'span',
            {class: 'f-shout-outs-who'},
            h('span', {class: 'f-shout-outs-rank', text: `#${p.rank}`}),
            h('span', {class: 'f-shout-outs-name', text: `u/${p.username}`}),
            h('span', {class: 'f-shout-outs-score muted', text: `${p.score}`}),
          ),
          kudosButtons(ctx, p),
        ),
      ),
    ),
  )
  if (!focusKey) return
  const el = pickerBody.querySelector<HTMLButtonElement>(
    `[data-focus="${CSS.escape(focusKey)}"]`,
  )
  if (el && !el.disabled) el.focus()
  else pickerBody.querySelector<HTMLElement>('[data-focus="help"]')?.focus()
  // While sending, keep the key so the next render can return to the same button.
  if (!sending) focusKey = null
}

async function send(
  ctx: FeatureCtx,
  to: string,
  kind: ShoutKind,
): Promise<void> {
  if (sending) return
  sending = true
  renderPicker(ctx)
  const rsp = await ctx.post<ShoutSendRsp>(ShoutOutsEndpoint.Send, {to, kind})
  sending = false
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    renderPicker(ctx)
    return
  }
  if (board) {
    board.sentToday = rsp.data.sentToday
    for (const p of board.players) {
      if (p.username.toLowerCase() === rsp.data.to.toLowerCase()) p.sent = kind
    }
  }
  const msg = `${SHOUT_LABEL[kind]} sent to u/${rsp.data.to}.`
  ctx.toast(msg)
  announce(msg)
  renderPicker(ctx)
}

async function openPicker(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s || s.username === null) {
    ctx.toast('Log in to send shout-outs.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('shout-outs: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<ShoutBoardRsp>(ShoutOutsEndpoint.Board)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  board = rsp.data
  pickerBody = h('div', {class: 'stack f-shout-outs-modal'})
  renderPicker(ctx)
  ctx.openModal('Shout-outs', pickerBody, {
    onClose: () => {
      pickerBody = null
      focusKey = null
    },
  })
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  if (!s || !extras?.loggedIn || !s.guess || s.guess.status === 'playing') {
    root.hidden = true
    return
  }
  const got = tallyLine(extras.received)
  root.append(
    h('h2', {class: 'card-title', text: 'Shout-outs'}),
    h('p', {
      class: 'muted f-shout-outs-help',
      text: got
        ? `Today you got ${got}.`
        : 'Cheer on someone from today’s leaderboard.',
    }),
    h(
      'div',
      {class: 'row'},
      h('button', {
        class: 'btn btn-ghost',
        text: 'Send a shout-out',
        attrs: {type: 'button'},
        on: {click: () => void openPicker(ctx)},
      }),
    ),
  )
  root.hidden = false
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Shout-outs',
  category: 'community',
  description: 'Send kudos to today’s players',
  badge: () =>
    extras && extras.received.total > 0 ? String(extras.received.total) : null,
  open: ctx => void openPicker(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-shout-outs',
      attrs: {'aria-label': 'Shout-outs'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    render(ctx)
  },
  onFinish(_rsp, ctx) {
    render(ctx)
  },
})

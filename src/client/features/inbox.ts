// Feature "inbox": a "✦ More" hub item listing shout-outs, freeze gifts, duel challenges and
// crowd-favourite wins, with an unread badge. A one-line header notice appears while there is
// something unread. Opening the list marks everything read.
// Server: src/server/features/inbox.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  ago,
  INBOX_ID,
  InboxEndpoint,
  type InboxEntry,
  type InboxExtras,
  type InboxListRsp,
  type InboxReadAllRsp,
  inboxLine,
} from '../../shared/features/inbox.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = INBOX_ID

let unread = 0
let loggedIn = false
let notice: HTMLElement | null = null
let busy = false
/** "loggedIn:unread" the notice was last drawn for (skips re-announcing an unchanged status). */
let drawnKey = ''
/** True while the inbox modal is open: the notice is redrawn when it closes. */
let modalOpen = false

function isExtras(v: unknown): v is InboxExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as InboxExtras).unread === 'number' &&
    typeof (v as InboxExtras).loggedIn === 'boolean'
  )
}

function row(item: InboxEntry, now: number): HTMLElement {
  const line = inboxLine(item)
  const when = ago(item.at, now)
  return h(
    'li',
    {
      class: `f-inbox-row${item.unread ? ' is-unread' : ''}`,
      attrs: {
        'aria-label': `${item.unread ? 'New. ' : ''}${line} ${when === 'now' ? 'Just now' : `${when} ago`}.`,
      },
    },
    h('span', {
      class: 'f-inbox-text',
      text: line,
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {
      class: 'f-inbox-when muted',
      text: when,
      attrs: {'aria-hidden': 'true'},
    }),
  )
}

function renderNotice(ctx: FeatureCtx): void {
  if (!notice || modalOpen) return
  const key = `${loggedIn}:${unread}`
  if (key === drawnKey) return
  drawnKey = key
  clear(notice)
  if (!loggedIn || unread === 0) {
    notice.hidden = true
    return
  }
  notice.append(
    h('button', {
      class: 'btn btn-ghost f-inbox-notice-btn',
      text: `${unread} new in your inbox`,
      attrs: {type: 'button', 'aria-label': `Open inbox, ${unread} unread`},
      on: {click: () => void openInbox(ctx)},
    }),
  )
  notice.hidden = false
}

async function openInbox(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s || s.username === null) {
    ctx.toast('Log in to see your inbox.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('inbox: showLoginPrompt failed', err)
    }
    return
  }
  if (busy) return
  busy = true
  const rsp = await ctx.get<InboxListRsp>(InboxEndpoint.List)
  busy = false
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  const {items} = rsp.data
  const now = Date.now()
  const body =
    items.length === 0
      ? h(
          'div',
          {class: 'stack f-inbox-modal'},
          h('p', {
            class: 'muted',
            text: 'Nothing yet. Shout-outs, freeze gifts and duel challenges show up here.',
          }),
        )
      : h(
          'div',
          {class: 'stack f-inbox-modal'},
          h(
            'ul',
            {class: 'f-inbox-list', attrs: {'aria-label': 'Inbox'}},
            ...items.map(i => row(i, now)),
          ),
        )
  modalOpen = true
  ctx.openModal('Inbox', body, {
    onClose: () => {
      modalOpen = false
      renderNotice(ctx)
      // The modal returns focus to the opener; the notice button may have been redrawn or removed.
      const active = document.activeElement
      if (active && active !== document.body && active.isConnected) return
      const target =
        notice?.querySelector<HTMLElement>('button') ??
        ctx.slots.toolbar.querySelector<HTMLElement>('button')
      target?.focus()
    },
  })
  const fresh = rsp.data.unread
  if (fresh > 0) {
    announce(`${fresh} new ${fresh === 1 ? 'item' : 'items'} in your inbox.`)
    const done = await ctx.post<InboxReadAllRsp>(InboxEndpoint.ReadAll)
    if (done.ok) {
      unread = 0
      renderNotice(ctx)
    }
  }
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Inbox',
  category: 'community',
  description: 'Shout-outs, gifts and challenges',
  visible: ctx => ctx.state()?.username != null,
  badge: () => (unread > 0 ? String(unread) : null),
  open: ctx => void openInbox(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    notice = h('div', {
      class: 'f-inbox-notice',
      attrs: {role: 'status'},
    })
    notice.hidden = true
    ctx.slots.header.append(notice)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isExtras(v)) {
      loggedIn = v.loggedIn
      unread = Math.max(0, v.unread)
    } else {
      loggedIn = false
      unread = 0
    }
    renderNotice(ctx)
  },
})

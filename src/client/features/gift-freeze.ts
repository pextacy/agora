// Feature "gift-freeze": a "✦ More" hub item to give one of your banked streak freezes to
// another player, once a week. Server: src/server/features/gift-freeze.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  GIFT_FREEZE_ID,
  GiftFreezeEndpoint,
  type GiftFreezeMeRsp,
  type GiftFreezeSendRsp,
  untilText,
} from '../../shared/features/gift-freeze.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = GIFT_FREEZE_ID

let body: HTMLElement | null = null
let me: GiftFreezeMeRsp | null = null
let busy = false
let draft = ''

function statusLine(m: GiftFreezeMeRsp, now: number): string {
  const bank = `You have ${m.freezes} of ${m.max} freezes.`
  if (m.nextGiftAt !== null) {
    const to = m.lastGift ? ` Your last one went to u/${m.lastGift.to}.` : ''
    return `${bank}${to} You can give another ${untilText(m.nextGiftAt, now)}.`
  }
  if (m.freezes < 1) {
    return `${bank} Earn one by keeping a 7 day streak, then give it away here.`
  }
  return `${bank} You can give one freeze a week.`
}

function render(ctx: FeatureCtx): void {
  if (!body || !me) return
  const hadFocus = body.contains(document.activeElement)
  clear(body)
  const m = me
  const blocked = m.nextGiftAt !== null || m.freezes < 1
  const input = h('input', {
    class: 'ask-input f-gift-freeze-input',
    attrs: {
      id: 'f-gift-freeze-name',
      type: 'text',
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      maxlength: '40',
      placeholder: 'u/username',
      'aria-describedby': 'f-gift-freeze-help',
    },
  })
  input.value = draft
  input.disabled = blocked
  input.addEventListener('input', () => {
    draft = input.value
  })
  const btn = h('button', {
    class: 'btn btn-primary',
    text: busy ? 'Sending…' : '🧊 Give a freeze',
    attrs: {type: 'submit'},
  })
  btn.disabled = blocked || busy
  const form = h(
    'form',
    {class: 'stack f-gift-freeze-form', attrs: {'aria-label': 'Give a freeze'}},
    h('label', {
      class: 'f-gift-freeze-label',
      text: 'Player to give it to',
      attrs: {for: 'f-gift-freeze-name'},
    }),
    input,
    h('div', {class: 'row'}, btn),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    void send(ctx, input.value)
  })
  body.append(
    h('p', {
      class: 'muted f-gift-freeze-help',
      text: statusLine(m, Date.now()),
      attrs: {id: 'f-gift-freeze-help', tabindex: '-1'},
    }),
    form,
  )
  if (!blocked) setTimeout(() => input.focus(), 0)
  else if (hadFocus) {
    // The form just locked (gift sent): keep focus on the status line instead of losing it.
    body.querySelector<HTMLElement>('#f-gift-freeze-help')?.focus()
  }
}

async function send(ctx: FeatureCtx, name: string): Promise<void> {
  if (busy) return
  if (name.trim() === '') {
    ctx.toast('Type the username of a player.')
    return
  }
  busy = true
  render(ctx)
  const rsp = await ctx.post<GiftFreezeSendRsp>(GiftFreezeEndpoint.Send, {
    username: name,
  })
  busy = false
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    render(ctx)
    return
  }
  draft = ''
  if (me) {
    me = {
      ...me,
      freezes: rsp.data.freezes,
      nextGiftAt: rsp.data.nextGiftAt,
      lastGift: {to: rsp.data.to, at: Date.now()},
    }
  }
  const msg = `🧊 Freeze sent to u/${rsp.data.to}.`
  ctx.toast(msg)
  announce(msg)
  render(ctx)
  // The streak-freeze bank shown elsewhere changed.
  void ctx.refresh()
}

async function open(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s || s.username === null) {
    ctx.toast('Log in to gift a streak freeze.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('gift-freeze: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<GiftFreezeMeRsp>(GiftFreezeEndpoint.Me)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  me = rsp.data
  body = h('div', {class: 'stack f-gift-freeze-modal'})
  render(ctx)
  ctx.openModal('🧊 Gift a freeze', body, {
    onClose: () => {
      body = null
    },
  })
}

registerHubItem({
  id: ID,
  icon: '🧊',
  label: 'Gift a freeze',
  category: 'community',
  description: 'Give a streak freeze to a friend',
  visible: ctx => ctx.state()?.username != null,
  open: ctx => void open(ctx),
})

registerFeature({id: ID})

// Feature "avatars": a header greeting ("🦉 Hi, u/name") showing the player's avatar emoji, and a
// hub panel (✦ More → Avatar) with a keyboard-navigable radio grid of the curated Greek set.
// Picking saves immediately on the server (POST api/f/avatars/set); the greeting updates in place.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  AVATARS,
  AVATARS_ID,
  type AvatarId,
  type AvatarSetRsp,
  AvatarsEndpoint,
  type AvatarsExtras,
  avatarDef,
  isAvatarId,
} from '../../shared/features/avatars.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = AVATARS_ID
/** Placeholder shown in the greeting before a pick. */
const NO_AVATAR_ICON = '👤'

let ctxRef: FeatureCtx | null = null
let greeting: HTMLButtonElement | null = null
let username: string | null = null
let mine: AvatarId | null = null
/** Re-renders the open picker, if any. */
let rerenderPicker: (() => void) | null = null

function asExtras(v: unknown): AvatarsExtras | null {
  if (!v || typeof v !== 'object' || !('avatar' in v)) return null
  const a = (v as {avatar: unknown}).avatar
  return {avatar: isAvatarId(a) ? a : null}
}

function loggedIn(ctx: FeatureCtx): boolean {
  return ctx.state()?.username != null
}

// ------------------------------------------------------------------ header greeting

function renderGreeting(): void {
  if (!greeting) return
  clear(greeting)
  if (!username) {
    greeting.hidden = true
    return
  }
  greeting.hidden = false
  const def = avatarDef(mine)
  greeting.classList.toggle('f-avatars-greeting-empty', !def)
  greeting.setAttribute(
    'aria-label',
    def
      ? `Hi, u/${username}. Your avatar is ${def.label}. Change avatar`
      : `Hi, u/${username}. Pick an avatar`,
  )
  greeting.title = def ? 'Change your avatar' : 'Pick an avatar'
  greeting.append(
    h('span', {
      class: 'f-avatars-greeting-icon',
      text: def?.emoji ?? NO_AVATAR_ICON,
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'span',
      {class: 'f-avatars-greeting-text', attrs: {'aria-hidden': 'true'}},
      'Hi, ',
      h('span', {class: 'f-avatars-greeting-name', text: `u/${username}`}),
    ),
  )
}

function pop(): void {
  if (!greeting || reduceMotion()) return
  greeting.classList.remove('f-avatars-pop')
  void greeting.offsetWidth
  greeting.classList.add('f-avatars-pop')
}

// ------------------------------------------------------------------ picker

async function save(
  ctx: FeatureCtx,
  next: AvatarId | null,
  status: HTMLElement,
): Promise<boolean> {
  const rsp = await ctx.post<AvatarSetRsp>(AvatarsEndpoint.Set, {
    avatar: next,
  })
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') showLoginPrompt()
    status.textContent = rsp.error.error
    ctx.toast(rsp.error.error)
    return false
  }
  mine = isAvatarId(rsp.data.avatar) ? rsp.data.avatar : null
  const def = avatarDef(mine)
  status.textContent = def ? `Avatar set to ${def.label}.` : 'Avatar removed.'
  renderGreeting()
  pop()
  return true
}

/** Buttons per rendered row (the grid reflows with the width), for Up/Down navigation. */
function columns(buttons: readonly HTMLElement[]): number {
  const top = buttons[0]?.offsetTop ?? 0
  const n = buttons.filter(b => b.offsetTop === top).length
  return n > 0 ? n : 6
}

function openPicker(ctx: FeatureCtx): void {
  if (!loggedIn(ctx)) {
    ctx.toast('Log in to pick an avatar.')
    showLoginPrompt()
    return
  }
  let busy = false
  const status = h('p', {
    class: 'f-avatars-status muted',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const grid = h('div', {
    class: 'f-avatars-grid',
    attrs: {role: 'radiogroup', 'aria-label': 'Avatars'},
  })
  const buttons: HTMLButtonElement[] = AVATARS.map(a =>
    h('button', {
      class: 'f-avatars-choice',
      attrs: {
        type: 'button',
        role: 'radio',
        'aria-label': a.label,
        title: a.label,
        'data-avatar': a.id,
      },
      text: a.emoji,
    }),
  )
  const clearBtn = h('button', {
    class: 'btn f-avatars-clear',
    text: 'No avatar',
    attrs: {type: 'button'},
  })

  const render = (): void => {
    const current = Math.max(
      0,
      buttons.findIndex(b => b.dataset.avatar === mine),
    )
    buttons.forEach((b, i) => {
      const on = b.dataset.avatar === mine
      b.setAttribute('aria-checked', String(on))
      b.classList.toggle('is-selected', on)
      // Roving tabindex: one tab stop for the whole group.
      b.tabIndex = i === current ? 0 : -1
      b.disabled = busy
    })
    clearBtn.disabled = busy || mine === null
    grid.setAttribute('aria-busy', String(busy))
  }

  const choose = async (next: AvatarId | null): Promise<void> => {
    if (busy || next === mine) return
    busy = true
    render()
    await save(ctx, next, status)
    busy = false
    render()
  }

  buttons.forEach((b, i) => {
    b.addEventListener('click', () => {
      const id = b.dataset.avatar
      if (isAvatarId(id)) void choose(id)
    })
    b.addEventListener('keydown', ev => {
      const cols = columns(buttons)
      let next = -1
      if (ev.key === 'ArrowRight') next = (i + 1) % buttons.length
      else if (ev.key === 'ArrowLeft')
        next = (i - 1 + buttons.length) % buttons.length
      else if (ev.key === 'ArrowDown')
        next = Math.min(buttons.length - 1, i + cols)
      else if (ev.key === 'ArrowUp') next = Math.max(0, i - cols)
      else if (ev.key === 'Home') next = 0
      else if (ev.key === 'End') next = buttons.length - 1
      if (next < 0) return
      ev.preventDefault()
      buttons.forEach((x, j) => {
        x.tabIndex = j === next ? 0 : -1
      })
      buttons[next]?.focus()
    })
  })
  clearBtn.addEventListener('click', () => void choose(null))
  grid.append(...buttons)

  const help = h('p', {
    class: 'f-avatars-help muted',
    text: 'Your avatar shows next to your name. Pick one and it saves right away.',
  })

  const body = h(
    'div',
    {class: 'f-avatars-panel stack'},
    help,
    grid,
    h('div', {class: 'f-avatars-actions row'}, clearBtn),
    status,
  )
  rerenderPicker = render
  render()
  ctx.openModal('Your avatar', body, {
    onClose: () => {
      rerenderPicker = null
    },
  })
  const start = buttons.find(b => b.tabIndex === 0)
  start?.focus()
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🦉',
  label: 'Avatar',
  description: 'Pick your Agora emoji',
  open: ctx => openPicker(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    greeting = h('button', {
      class: 'f-avatars-greeting',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {
        click: () => {
          if (ctxRef) openPicker(ctxRef)
        },
      },
    })
    greeting.hidden = true
    greeting.addEventListener('animationend', () =>
      greeting?.classList.remove('f-avatars-pop'),
    )
    ctx.slots.header.prepend(greeting)
  },
  onState(state: StateRsp, ctx) {
    ctxRef = ctx
    username = state.username ?? null
    const x = asExtras(state.extras?.[ID])
    // Keep the last known pick if this response lacks extras (hook timed out).
    if (!username) mine = null
    else if (x) mine = x.avatar
    renderGreeting()
    rerenderPicker?.()
  },
})

// Feature "friends": follow other players by username. A hub panel ("✦ More" → Friends) lists
// who you follow (with their score on this post) and lets you follow / unfollow; after the game
// ends a "Friends today" card under the results ranks you against the friends who finished.
// Server: src/server/features/friends.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  FRIENDS_ID,
  FRIENDS_MAX,
  FriendsEndpoint,
  type FriendsExtras,
  type FriendsFollowReq,
  type FriendsListRsp,
  type FriendsToday,
  type FriendView,
  parseUsername,
} from '../../shared/features/friends.ts'
import {plural} from '../../shared/util.ts'
import {announceIn, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = FRIENDS_ID

let card: HTMLElement | null = null
let extras: FriendsExtras | null = null
/** Post day the cached extras belong to. */
let extrasDay: number | null = null

/** Open panel state (null when the panel is closed). */
type Panel = {
  body: HTMLElement
  list: FriendView[] | null
  busy: boolean
  status: HTMLElement
  /** Username whose row should get focus after the next render. */
  focusAfter: string | null
}
let panel: Panel | null = null

function loggedOut(ctx: FeatureCtx): boolean {
  return !ctx.state()?.username
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to follow players.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('friends: showLoginPrompt failed', err)
  }
}

function announce(text: string): void {
  announceIn(panel?.status ?? document.getElementById('sr-status'), text)
}

export function isFriendsExtras(v: unknown): v is FriendsExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as FriendsExtras
  return (
    typeof x.following === 'number' &&
    typeof x.max === 'number' &&
    (x.today === null ||
      (typeof x.today === 'object' && Array.isArray(x.today.entries)))
  )
}

function setExtras(x: FriendsExtras | null, day: number | null): void {
  extras = x
  extrasDay = x ? day : null
}

// ------------------------------------------------------------------ results card

function todayList(today: FriendsToday): HTMLElement {
  return h(
    'ol',
    {class: 'f-friends-board', attrs: {'aria-label': 'Friends today'}},
    ...today.entries.map(e =>
      h(
        'li',
        {
          class: `f-friends-row${e.isYou ? ' is-you' : ''}`,
          attrs: {
            'aria-label': `${e.isYou ? 'You' : `u/${e.username}`}, rank ${e.rank}, ${plural(e.score, 'point', 'points')}`,
            ...(e.isYou ? {'aria-current': 'true'} : {}),
          },
        },
        h('span', {
          class: 'f-friends-rank',
          text: `#${e.rank}`,
          attrs: {'aria-hidden': 'true'},
        }),
        h(
          'span',
          {class: 'f-friends-name', attrs: {'aria-hidden': 'true'}},
          e.isYou ? 'You' : `u/${e.username}`,
        ),
        h('span', {
          class: 'f-friends-score',
          text: String(e.score),
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    ),
  )
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  clear(card)
  const s: StateRsp | null = ctx.state()
  const x = extras
  const today = x?.today ?? null
  if (!s || !x || !today || extrasDay !== s.day || today.postDay !== s.day) {
    card.hidden = true
    return
  }
  const manage = h('button', {
    class: 'btn btn-ghost f-friends-manage',
    text: x.following === 0 ? 'Follow players' : 'Manage friends',
    attrs: {type: 'button', 'aria-haspopup': 'dialog'},
    on: {click: () => openPanel(ctx)},
  })
  card.append(h('h2', {class: 'card-title', text: 'Friends today'}))
  if (x.following === 0) {
    card.append(
      h('p', {
        class: 'muted f-friends-help',
        text: 'Follow other players by username to see how their score on this board compares with yours.',
      }),
    )
  } else {
    const friendsIn = today.entries.filter(e => !e.isYou).length
    card.append(todayList(today))
    const notes: string[] = []
    if (friendsIn === 0) notes.push('None of your friends has finished yet.')
    if (today.waiting > 0) {
      notes.push(
        `${plural(today.waiting, 'friend', 'friends')} still to play. Check back later.`,
      )
    }
    if (notes.length > 0) {
      card.append(
        h('p', {class: 'muted f-friends-help', text: notes.join(' ')}),
      )
    }
  }
  card.append(h('div', {class: 'row f-friends-actions'}, manage))
  card.hidden = false
}

// ------------------------------------------------------------------ hub panel

function friendRow(ctx: FeatureCtx, f: FriendView): HTMLElement {
  const score =
    f.score === null
      ? h('span', {class: 'f-friends-pending muted', text: 'not played'})
      : h('span', {
          class: 'badge f-friends-badge',
          text: plural(f.score, 'pt', 'pts'),
        })
  const status =
    f.score === null
      ? 'has not finished this board'
      : `scored ${plural(f.score, 'point', 'points')} on this board`
  return h(
    'li',
    {class: 'f-friends-item'},
    h(
      'span',
      {class: 'f-friends-who'},
      h('span', {class: 'f-friends-name', text: `u/${f.username}`}),
      h('span', {class: 'visually-hidden', text: `, ${status}`}),
    ),
    score,
    h('button', {
      class: 'btn btn-ghost f-friends-unfollow',
      text: 'Unfollow',
      attrs: {
        type: 'button',
        'aria-label': `Unfollow u/${f.username}`,
        'data-user': f.username.toLowerCase(),
        ...(panel?.busy ? {'aria-disabled': 'true'} : {}),
      },
      on: {click: () => void change(ctx, 'unfollow', f.username)},
    }),
  )
}

function renderPanel(ctx: FeatureCtx): void {
  const p = panel
  if (!p) return
  const active = document.activeElement
  const hadInputFocus =
    active instanceof HTMLInputElement && p.body.contains(active)
  const typed =
    p.body.querySelector<HTMLInputElement>('.f-friends-input')?.value ?? ''
  clear(p.body)
  const count = p.list?.length ?? extras?.following ?? 0
  const full = count >= FRIENDS_MAX

  const input = h('input', {
    class: 'guess-input f-friends-input',
    attrs: {
      id: 'f-friends-input',
      type: 'text',
      inputmode: 'text',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      maxlength: '40',
      placeholder: 'username',
      'aria-describedby': 'f-friends-count',
    },
  })
  input.value = typed
  input.disabled = full
  const submit = h('button', {
    class: 'btn btn-primary f-friends-follow',
    text: p.busy ? 'Following…' : 'Follow',
    attrs: {type: 'submit', ...(p.busy ? {'aria-disabled': 'true'} : {})},
  })
  submit.disabled = full
  const form = h(
    'form',
    {
      class: 'f-friends-form',
      attrs: {novalidate: '', 'aria-label': 'Follow a player'},
      on: {
        submit: ev => {
          ev.preventDefault()
          void follow(ctx, input)
        },
      },
    },
    h('label', {
      class: 'visually-hidden',
      text: 'Reddit username to follow',
      attrs: {for: 'f-friends-input'},
    }),
    h('span', {
      class: 'f-friends-prefix',
      text: 'u/',
      attrs: {'aria-hidden': 'true'},
    }),
    input,
    submit,
  )

  p.body.append(
    h('p', {
      class: 'muted f-friends-help',
      text: 'Follow players by their Reddit username. After you finish a board, you’ll see how your friends scored on it.',
    }),
    form,
    h('p', {
      class: `f-friends-count${full ? ' is-full' : ''}`,
      text: full
        ? `Following ${count} of ${FRIENDS_MAX}. Unfollow someone to add more.`
        : `Following ${count} of ${FRIENDS_MAX}`,
      attrs: {id: 'f-friends-count'},
    }),
  )

  if (p.list === null) {
    p.body.append(
      h(
        'div',
        {class: 'f-friends-loading', attrs: {role: 'status'}},
        h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
        h('span', {class: 'muted', text: 'Loading your friends…'}),
      ),
    )
  } else if (p.list.length === 0) {
    p.body.append(
      h('p', {
        class: 'muted f-friends-empty',
        text: 'You aren’t following anyone yet.',
      }),
    )
  } else {
    p.body.append(
      h(
        'ul',
        {class: 'f-friends-list', attrs: {'aria-label': 'Players you follow'}},
        ...p.list.map(f => friendRow(ctx, f)),
      ),
    )
  }
  p.body.append(p.status)

  // Keep keyboard focus where the user was.
  if (p.focusAfter !== null) {
    const target =
      p.body.querySelector<HTMLButtonElement>(
        `.f-friends-unfollow[data-user="${CSS.escape(p.focusAfter)}"]`,
      ) ?? (input.disabled ? null : input)
    p.focusAfter = null
    target?.focus()
  } else if (hadInputFocus && !input.disabled) {
    input.focus()
  }
}

function applyList(ctx: FeatureCtx, data: FriendsListRsp): void {
  if (panel) panel.list = data.following
  if (isFriendsExtras(data.extras)) {
    setExtras(data.extras, ctx.state()?.day ?? null)
    renderCard(ctx)
  }
}

function errorText(code: string | undefined, fallback: string): string {
  if (code === 'rate_limited') return 'Slow down a little, then try again.'
  return fallback
}

async function follow(ctx: FeatureCtx, input: HTMLInputElement): Promise<void> {
  const p = panel
  if (!p || p.busy) return
  const raw = input.value
  if (!raw.trim()) {
    announce('Type a username first.')
    input.focus()
    return
  }
  const name = parseUsername(raw)
  if (!name) {
    announce('That is not a Reddit username (3 to 20 letters, digits, _ or -).')
    input.setAttribute('aria-invalid', 'true')
    input.focus()
    return
  }
  input.removeAttribute('aria-invalid')
  await change(ctx, 'follow', name)
}

async function change(
  ctx: FeatureCtx,
  kind: 'follow' | 'unfollow',
  username: string,
): Promise<void> {
  const p = panel
  if (!p || p.busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const lower = username.toLowerCase()
  const at = p.list?.findIndex(f => f.username.toLowerCase() === lower) ?? -1
  p.busy = true
  renderPanel(ctx)
  const body: FriendsFollowReq = {username}
  const rsp = await ctx.post<FriendsListRsp>(
    kind === 'follow' ? FriendsEndpoint.Follow : FriendsEndpoint.Unfollow,
    body,
  )
  if (panel !== p) return
  p.busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    renderPanel(ctx)
    announce(errorText(rsp.error.code, rsp.error.error))
    return
  }
  const changed = rsp.data.changed ?? username
  applyList(ctx, rsp.data)
  if (kind === 'follow') {
    const input = p.body.querySelector<HTMLInputElement>('.f-friends-input')
    if (input) input.value = ''
    p.focusAfter = changed.toLowerCase()
  } else {
    // Focus moves to the row that took its place (or the input when the list is now empty).
    const list = p.list ?? []
    const next = list[Math.min(Math.max(at, 0), list.length - 1)]
    p.focusAfter = next ? next.username.toLowerCase() : ''
  }
  renderPanel(ctx)
  const msg =
    kind === 'follow'
      ? `Now following u/${changed}.`
      : `Unfollowed u/${changed}.`
  announce(msg)
  ctx.toast(msg)
}

async function load(ctx: FeatureCtx): Promise<void> {
  const p = panel
  if (!p) return
  const rsp = await ctx.get<FriendsListRsp>(FriendsEndpoint.List)
  if (panel !== p) return
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') {
      promptLogin(ctx)
      return
    }
    clear(p.body)
    p.body.append(
      h('p', {
        attrs: {role: 'alert'},
        text: errorText(rsp.error.code, 'Couldn’t load your friends.'),
      }),
      h('button', {
        class: 'btn btn-primary',
        text: 'Try again',
        attrs: {type: 'button'},
        on: {
          click: () => {
            renderPanel(ctx)
            void load(ctx)
          },
        },
      }),
    )
    return
  }
  applyList(ctx, rsp.data)
  renderPanel(ctx)
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const body = h('div', {
    class: 'stack f-friends-panel',
  })
  const status = h('p', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const p: Panel = {body, list: null, busy: false, status, focusAfter: null}
  panel = p
  renderPanel(ctx)
  ctx.openModal('Friends', body, {
    onClose: () => {
      if (panel === p) panel = null
    },
  })
  body.querySelector<HTMLInputElement>('.f-friends-input')?.focus()
  void load(ctx)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'community',
  icon: '👥',
  label: 'Friends',
  description: 'Follow players, compare scores',
  badge: () => {
    const n = extras?.today?.entries.filter(e => !e.isYou).length ?? 0
    return n > 0 ? String(n) : null
  },
  open(ctx) {
    openPanel(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: 'card stack f-friends-card',
      attrs: {'aria-label': 'Friends today'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    setExtras(isFriendsExtras(v) ? v : null, state.day)
    renderCard(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isFriendsExtras(v)) {
      setExtras(v, ctx.state()?.day ?? null)
      renderCard(ctx)
    }
  },
  onFinish(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isFriendsExtras(v)) setExtras(v, ctx.state()?.day ?? null)
    renderCard(ctx)
  },
})

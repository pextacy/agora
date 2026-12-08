// Feature "profile-card": a hub panel ("✦ More" → Profile) with your profile card (games, wins,
// best/average score, streaks, perfect boards, member since), a switch to hide your card from
// other players and a username lookup to view another player's public card.
// Server: src/server/features/profile-card.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  PROFILE_LOOKUP_MAX_INPUT,
  ProfileCardEndpoint,
  type ProfileCardView,
  type ProfileLookupRsp,
  type ProfileMeRsp,
  type ProfileVisibilityReq,
  type ProfileVisibilityRsp,
  parseProfileUsername,
} from '../../shared/features/profile-card.ts'
import {plural} from '../../shared/util.ts'
import {announceIn, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'profile-card'

/** Open panel state (null when the panel is closed). */
type Panel = {
  mine: HTMLElement
  privacy: HTMLElement
  result: HTMLElement
  status: HTMLElement
  input: HTMLInputElement
  me: ProfileMeRsp | null
  toggling: boolean
  looking: boolean
}
let panel: Panel | null = null
/** Last loaded own card; dropped when a game finishes so the next open re-fetches. */
let cachedMe: ProfileMeRsp | null = null

function loggedOut(ctx: FeatureCtx): boolean {
  return !ctx.state()?.username
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see player profiles.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('profile-card: showLoginPrompt failed', err)
  }
}

function announce(text: string): void {
  announceIn(panel?.status ?? document.getElementById('sr-status'), text)
}

function fmtScore(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}

type Stat = {label: string; value: string; sub?: string; accent?: boolean}

function statsOf(c: ProfileCardView): Stat[] {
  return [
    {label: 'Played', value: String(c.played)},
    {label: 'Wins', value: String(c.wins), sub: `${c.winRate}% win rate`},
    {
      label: 'Best score',
      value: c.bestScore === null ? 'None' : String(c.bestScore),
      sub: c.bestScoreDay === null ? undefined : `Day ${c.bestScoreDay}`,
      accent: true,
    },
    {label: 'Average', value: fmtScore(c.averageScore), sub: 'points'},
    {
      label: 'Streak',
      value: String(c.currentStreak),
      sub: plural(c.currentStreak, 'day', 'days'),
      accent: c.currentStreak > 0,
    },
    {label: 'Best streak', value: String(c.bestStreak)},
    {
      label: 'Perfect',
      value: String(c.perfect),
      sub: 'no-strike wins',
    },
  ]
}

/** Spoken one-line summary of a card. */
export function cardSpeech(c: ProfileCardView): string {
  if (c.played === 0) return `u/${c.username} has not finished a game yet.`
  const best = c.bestScore === null ? '' : ` Best score ${c.bestScore}.`
  return `u/${c.username}: ${plural(c.played, 'game', 'games')}, ${plural(c.wins, 'win', 'wins')}.${best} Average ${fmtScore(c.averageScore)}. Streak ${c.currentStreak}, best ${c.bestStreak}. ${plural(c.perfect, 'perfect board', 'perfect boards')}.`
}

function cardEl(
  c: ProfileCardView,
  opts: {mine: boolean; titleId: string},
): HTMLElement {
  const since =
    c.memberSinceDay === null
      ? 'New player'
      : `Member since Day ${c.memberSinceDay}`
  // The server falls back to "You" when it has no username; show that once, not "u/You" + chip.
  const anon = opts.mine && (!c.username || c.username.toLowerCase() === 'you')
  const head = h(
    'div',
    {class: 'f-profile-card-head'},
    h('span', {
      class: 'f-profile-card-avatar',
      text: (c.username[0] ?? '?').toUpperCase(),
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'div',
      {class: 'f-profile-card-id'},
      h('h3', {
        class: 'f-profile-card-name',
        text: anon ? 'You' : `u/${c.username}`,
        attrs: {id: opts.titleId},
      }),
      h('p', {class: 'f-profile-card-since muted', text: since}),
    ),
    opts.mine && !anon
      ? h('span', {class: 'badge f-profile-card-you', text: 'You'})
      : null,
  )
  if (c.played === 0) {
    return h(
      'article',
      {
        class: 'f-profile-card-card',
        attrs: {'aria-labelledby': opts.titleId},
      },
      head,
      h('p', {
        class: 'muted f-profile-card-empty',
        text: opts.mine ? 'Finish a game to start your card.' : 'No games yet.',
      }),
    )
  }
  const grid = h(
    'dl',
    {class: 'f-profile-card-grid', attrs: {'aria-label': cardSpeech(c)}},
    ...statsOf(c).map(s =>
      h(
        'div',
        {class: `f-profile-card-stat${s.accent ? ' is-accent' : ''}`},
        h('dt', {class: 'f-profile-card-label', text: s.label}),
        h('dd', {class: 'f-profile-card-value', text: s.value}),
        s.sub
          ? h('dd', {class: 'f-profile-card-sub muted', text: s.sub})
          : null,
      ),
    ),
  )
  return h(
    'article',
    {class: 'f-profile-card-card', attrs: {'aria-labelledby': opts.titleId}},
    head,
    grid,
  )
}

function renderMine(): void {
  if (!panel) return
  clear(panel.mine)
  clear(panel.privacy)
  const me = panel.me
  if (!me) {
    panel.mine.append(
      h('p', {
        class: 'muted f-profile-card-loading',
        text: 'Loading your card…',
      }),
    )
    return
  }
  panel.mine.append(
    cardEl(me.card, {mine: true, titleId: 'f-profile-card-mine'}),
  )
  renderPrivacy()
}

function privacyLine(me: ProfileMeRsp): string {
  if (me.hidden) return 'Your card is hidden. Other players cannot look you up.'
  if (me.listed) return 'Other players can look up your card by username.'
  return 'Other players can see your card once you finish a game.'
}

function renderPrivacy(): void {
  const p = panel
  if (!p?.me) return
  clear(p.privacy)
  const shown = !p.me.hidden
  const sw = h(
    'button',
    {
      class: 'btn f-profile-card-switch',
      attrs: {
        type: 'button',
        role: 'switch',
        'aria-checked': String(shown),
        'aria-describedby': 'f-profile-card-privacy-help',
        ...(p.toggling ? {'aria-disabled': 'true'} : {}),
      },
      on: {click: () => void toggle()},
    },
    h('span', {class: 'f-profile-card-knob', attrs: {'aria-hidden': 'true'}}),
    h('span', {text: 'Show my card to other players'}),
  )
  p.privacy.append(
    sw,
    h('p', {
      class: 'muted f-profile-card-help',
      text: privacyLine(p.me),
      attrs: {id: 'f-profile-card-privacy-help'},
    }),
  )
}

let ctxRef: FeatureCtx | null = null

async function loadMe(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<ProfileMeRsp>(ProfileCardEndpoint.Me)
  if (!panel) return
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    clear(panel.mine)
    panel.mine.append(
      h('p', {class: 'muted', text: rsp.error.error}),
      h('button', {
        class: 'btn btn-ghost',
        text: 'Try again',
        attrs: {type: 'button'},
        on: {
          click: () => {
            renderMine()
            void loadMe(ctx)
          },
        },
      }),
    )
    return
  }
  cachedMe = rsp.data
  panel.me = rsp.data
  renderMine()
}

async function toggle(): Promise<void> {
  const ctx = ctxRef
  const p = panel
  if (!ctx || !p?.me || p.toggling) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const hidden = !p.me.hidden
  p.toggling = true
  renderPrivacy()
  focusSwitch()
  const body: ProfileVisibilityReq = {hidden}
  const rsp = await ctx.post<ProfileVisibilityRsp>(
    ProfileCardEndpoint.Visibility,
    body,
  )
  if (!panel) return
  p.toggling = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    renderPrivacy()
    focusSwitch()
    return
  }
  p.me = {...p.me, hidden: rsp.data.hidden, listed: rsp.data.listed}
  cachedMe = p.me
  renderPrivacy()
  focusSwitch()
  const msg = rsp.data.hidden
    ? 'Your card is now hidden from other players.'
    : 'Your card is visible to other players.'
  ctx.toast(msg)
  announce(msg)
}

function focusSwitch(): void {
  panel?.privacy
    .querySelector<HTMLButtonElement>('.f-profile-card-switch')
    ?.focus()
}

async function lookup(ctx: FeatureCtx): Promise<void> {
  const p = panel
  if (!p || p.looking) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const typed = p.input.value
  const name = parseProfileUsername(typed)
  clear(p.result)
  if (!name) {
    const msg = typed.trim()
      ? 'That is not a Reddit username (3 to 20 letters, digits, _ or -).'
      : 'Type a username first.'
    p.result.append(h('p', {class: 'f-profile-card-error', text: msg}))
    p.input.setAttribute('aria-invalid', 'true')
    p.input.focus()
    return
  }
  p.input.removeAttribute('aria-invalid')
  p.looking = true
  p.result.setAttribute('aria-busy', 'true')
  p.result.append(h('p', {class: 'muted', text: `Looking up u/${name}…`}))
  const rsp = await ctx.get<ProfileLookupRsp>(
    `${ProfileCardEndpoint.Lookup}?username=${encodeURIComponent(name)}`,
  )
  if (panel !== p) return
  p.looking = false
  p.result.removeAttribute('aria-busy')
  clear(p.result)
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') {
      promptLogin(ctx)
      return
    }
    p.result.append(
      h('p', {class: 'f-profile-card-error', text: rsp.error.error}),
    )
    announce(rsp.error.error)
    return
  }
  p.result.append(
    cardEl(rsp.data.card, {
      mine: rsp.data.isYou,
      titleId: 'f-profile-card-other',
    }),
  )
  announce(cardSpeech(rsp.data.card))
}

function lookupForm(ctx: FeatureCtx, input: HTMLInputElement): HTMLElement {
  return h(
    'form',
    {
      class: 'f-profile-card-form',
      attrs: {novalidate: '', role: 'search', 'aria-label': 'Look up a player'},
      on: {
        submit: ev => {
          ev.preventDefault()
          void lookup(ctx)
        },
      },
    },
    h('label', {
      class: 'f-profile-card-form-label',
      text: 'Look up a player',
      attrs: {for: 'f-profile-card-input'},
    }),
    h(
      'div',
      {class: 'row f-profile-card-form-row'},
      input,
      h('button', {
        class: 'btn btn-primary f-profile-card-go',
        text: 'View card',
        attrs: {type: 'submit'},
      }),
    ),
  )
}

function openPanel(ctx: FeatureCtx): void {
  ctxRef = ctx
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const input = h('input', {
    class: 'guess-input f-profile-card-input',
    attrs: {
      id: 'f-profile-card-input',
      type: 'text',
      inputmode: 'text',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      maxlength: String(PROFILE_LOOKUP_MAX_INPUT),
      placeholder: 'u/username',
      'aria-describedby': 'f-profile-card-lookup-help',
    },
  })
  const mine = h('div', {class: 'f-profile-card-mine'})
  const privacy = h('div', {
    class: 'f-profile-card-privacy',
    attrs: {role: 'group', 'aria-label': 'Card privacy'},
  })
  const result = h('div', {
    class: 'f-profile-card-result',
    attrs: {'aria-live': 'polite'},
  })
  const status = h('p', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const body = h(
    'div',
    {class: 'stack f-profile-card-panel'},
    h(
      'section',
      {
        class: 'stack f-profile-card-section',
        attrs: {'aria-label': 'Your card'},
      },
      mine,
      privacy,
    ),
    h(
      'section',
      {
        class: 'stack f-profile-card-section f-profile-card-lookup',
        attrs: {'aria-label': 'Player lookup'},
      },
      lookupForm(ctx, input),
      h('p', {
        class: 'muted f-profile-card-help',
        text: 'Only players who have finished a game and keep their card public can be found.',
        attrs: {id: 'f-profile-card-lookup-help'},
      }),
      result,
    ),
    status,
  )
  panel = {
    mine,
    privacy,
    result,
    status,
    input,
    me: cachedMe,
    toggling: false,
    looking: false,
  }
  const opened = panel
  renderMine()
  ctx.openModal('Profile', body, {
    wide: true,
    onClose: () => {
      if (panel === opened) panel = null
    },
  })
  void loadMe(ctx)
}

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🪪',
  label: 'Profile',
  description: 'Your card, look up players',
  open(ctx) {
    openPanel(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
  },
  onFinish() {
    cachedMe = null
  },
  onState(state) {
    // Another account (or logged out) on this view: forget the cached card.
    if (cachedMe && cachedMe.card.username !== state.username) cachedMe = null
  },
})

// Feature "referrals": a hub panel ("✦ More" → Invite) with your invite code, comment-ready
// invite text, the "Citizens you brought" count and, for newcomers before their 3rd game, a form
// to enter a friend's code. A toast tells a newcomer when their inviter got credit, and tells a
// referrer when someone they brought finished a game. Server: src/server/features/referrals.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  normaliseReferralCode,
  REFERRAL_CODE_LENGTH,
  REFERRALS_ID,
  ReferralsEndpoint,
  type ReferralsExtras,
  type ReferralsFinishExtras,
  type ReferralsMeRsp,
  type ReferralsRedeemReq,
  type ReferralsRedeemRsp,
} from '../../shared/features/referrals.ts'
import {plural} from '../../shared/util.ts'
import {announceIn, clear, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {copyText} from '../results.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = REFERRALS_ID
/** localStorage key (prefixed agora:) of the brought count the player last saw. */
const SEEN_KEY = 'referrals:seen'

let extras: ReferralsExtras | null = null

type Panel = {
  body: HTMLElement
  status: HTMLElement
  me: ReferralsMeRsp | null
  error: string | null
  busy: boolean
  /** Input error shown under the code field. */
  formError: string | null
  /** True once a successful redeem was just shown (celebration class). */
  fresh: boolean
}
let panel: Panel | null = null

function loggedOut(ctx: FeatureCtx): boolean {
  return !ctx.state()?.username
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to get your invite code.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('referrals: showLoginPrompt failed', err)
  }
}

function announce(text: string): void {
  announceIn(panel?.status ?? document.getElementById('sr-status'), text)
}

function seen(): number {
  const n = loadLocal<unknown>(SEEN_KEY, 0)
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

function markSeen(n: number): void {
  saveLocal(SEEN_KEY, n)
}

function isExtras(v: unknown): v is ReferralsExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as ReferralsExtras).brought === 'number' &&
    typeof (v as ReferralsExtras).canRedeem === 'boolean'
  )
}

function isFinishExtras(v: unknown): v is ReferralsFinishExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as ReferralsFinishExtras).credited === 'string'
  )
}

const userLabel = (name: string) =>
  name === 'a fellow citizen' ? name : `u/${name}`

// ------------------------------------------------------------------ panel

async function copy(ctx: FeatureCtx, text: string, what: string) {
  const ok = await copyText(text)
  const msg = ok ? `${what} copied.` : `Couldn’t copy. Select the text instead.`
  announce(msg)
  ctx.toast(ok ? `📋 ${msg}` : msg)
}

function codeSection(ctx: FeatureCtx, me: ReferralsMeRsp): HTMLElement {
  const spaced = `${me.code.slice(0, 3)} ${me.code.slice(3)}`
  return h(
    'section',
    {
      class: 'stack f-referrals-section',
      attrs: {'aria-labelledby': 'f-referrals-code-h'},
    },
    h('h3', {
      class: 'f-referrals-h',
      text: 'Your invite code',
      attrs: {id: 'f-referrals-code-h'},
    }),
    h(
      'div',
      {class: 'f-referrals-code-row'},
      h('output', {
        class: 'f-referrals-code',
        text: spaced,
        attrs: {
          'aria-label': `Your invite code: ${me.code.split('').join(' ')}`,
        },
      }),
      h('button', {
        class: 'btn btn-ghost f-referrals-copy',
        text: 'Copy code',
        attrs: {type: 'button'},
        on: {click: () => void copy(ctx, me.code, 'Code')},
      }),
    ),
    h('label', {
      class: 'muted f-referrals-label',
      text: 'Invite text, ready for a comment or chat:',
      attrs: {for: 'f-referrals-share'},
    }),
    (() => {
      const ta = h('textarea', {
        class: 'f-referrals-share',
        attrs: {id: 'f-referrals-share', rows: '3', readonly: ''},
      })
      ta.value = me.shareText
      ta.addEventListener('focus', () => ta.select())
      return ta
    })(),
    h('button', {
      class: 'btn btn-primary f-referrals-copy-text',
      text: '📋 Copy invite text',
      attrs: {type: 'button'},
      on: {click: () => void copy(ctx, me.shareText, 'Invite text')},
    }),
  )
}

function broughtSection(me: ReferralsMeRsp): HTMLElement {
  const sec = h(
    'section',
    {
      class: 'stack f-referrals-section',
      attrs: {'aria-labelledby': 'f-referrals-brought-h'},
    },
    h('h3', {
      class: 'f-referrals-h',
      text: 'Citizens you brought',
      attrs: {id: 'f-referrals-brought-h'},
    }),
    h(
      'p',
      {class: 'f-referrals-count'},
      h('span', {class: 'f-referrals-num', text: String(me.brought)}),
      h('span', {
        class: 'muted',
        text:
          me.brought === 0
            ? ' so far. A newcomer counts once they finish their first game.'
            : ` ${me.brought === 1 ? 'citizen has' : 'citizens have'} joined with your code.`,
      }),
    ),
  )
  if (me.pending > 0) {
    sec.append(
      h('p', {
        class: 'muted f-referrals-pending',
        text: `${plural(me.pending, 'player', 'players')} entered your code and will count after their first game.`,
      }),
    )
  }
  if (me.recent.length > 0) {
    sec.append(
      h(
        'ul',
        {
          class: 'f-referrals-recent',
          attrs: {'aria-label': 'Latest citizens you brought'},
        },
        ...me.recent.map(n => h('li', {text: `u/${n}`})),
      ),
    )
  }
  return sec
}

function redeemSection(ctx: FeatureCtx, p: Panel, me: ReferralsMeRsp) {
  const sec = h(
    'section',
    {
      class: `stack f-referrals-section${p.fresh && !reduceMotion() ? ' f-referrals-fresh' : ''}`,
      attrs: {'aria-labelledby': 'f-referrals-redeem-h'},
    },
    h('h3', {
      class: 'f-referrals-h',
      text: 'Invited by a friend?',
      attrs: {id: 'f-referrals-redeem-h'},
    }),
  )
  if (me.referredBy !== null) {
    sec.append(
      h('p', {
        class: 'f-referrals-done',
        attrs: {tabindex: '-1'},
        text: me.credited
          ? `✓ ${userLabel(me.referredBy)} brought you here and got the credit. Welcome.`
          : `✓ ${userLabel(me.referredBy)} brought you here. They get the credit when you finish your first game.`,
      }),
    )
    return sec
  }
  if (!me.canRedeem) {
    sec.append(
      h('p', {
        class: 'muted',
        text: `Invite codes can be entered before your ${me.redeemBeforeGames}rd game, so this one’s for newcomers. Share yours instead.`,
      }),
    )
    return sec
  }
  const input = h('input', {
    class: 'guess-input f-referrals-input',
    attrs: {
      id: 'f-referrals-input',
      type: 'text',
      inputmode: 'text',
      autocomplete: 'off',
      autocapitalize: 'characters',
      spellcheck: 'false',
      maxlength: '20',
      placeholder: 'e.g. BK7Q2M',
      'aria-describedby': 'f-referrals-redeem-help f-referrals-form-err',
      ...(p.formError ? {'aria-invalid': 'true'} : {}),
    },
  })
  const submit = h('button', {
    class: 'btn btn-primary f-referrals-submit',
    text: p.busy ? 'Checking…' : 'Use code',
    attrs: {type: 'submit', ...(p.busy ? {'aria-disabled': 'true'} : {})},
  })
  const form = h(
    'form',
    {
      class: 'f-referrals-form',
      attrs: {novalidate: '', 'aria-label': 'Enter an invite code'},
      on: {
        submit: ev => {
          ev.preventDefault()
          void redeem(ctx, input)
        },
      },
    },
    h('label', {
      class: 'visually-hidden',
      text: 'Invite code',
      attrs: {for: 'f-referrals-input'},
    }),
    input,
    submit,
  )
  const gamesLeft = Math.max(0, me.redeemBeforeGames - me.gamesPlayed)
  sec.append(
    h('p', {
      class: 'muted f-referrals-help',
      attrs: {id: 'f-referrals-redeem-help'},
      text: `Enter their ${REFERRAL_CODE_LENGTH}-character code once, ${gamesLeft === me.redeemBeforeGames ? 'before you play' : `within your first ${me.redeemBeforeGames} games`}. They’re credited when you finish your first game.`,
    }),
    form,
    h('p', {
      class: 'f-referrals-error',
      attrs: {id: 'f-referrals-form-err', role: 'alert'},
      text: p.formError ?? '',
    }),
  )
  return sec
}

function renderPanel(ctx: FeatureCtx): void {
  const p = panel
  if (!p) return
  const active = document.activeElement
  const hadInputFocus =
    active instanceof HTMLInputElement && p.body.contains(active)
  const typed =
    p.body.querySelector<HTMLInputElement>('.f-referrals-input')?.value ?? ''
  clear(p.body)
  if (p.error !== null) {
    p.body.append(
      h('p', {attrs: {role: 'alert'}, text: p.error}),
      h('button', {
        class: 'btn btn-primary',
        text: 'Try again',
        attrs: {type: 'button'},
        on: {
          click: () => {
            p.error = null
            renderPanel(ctx)
            void load(ctx)
          },
        },
      }),
      p.status,
    )
    return
  }
  if (!p.me) {
    p.body.append(
      h(
        'div',
        {class: 'f-referrals-loading', attrs: {role: 'status'}},
        h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
        h('span', {class: 'muted', text: 'Loading your invite code…'}),
      ),
      p.status,
    )
    return
  }
  const me = p.me
  p.body.append(
    h('p', {
      class: 'muted f-referrals-intro',
      text: 'Bring friends to the agora. Share your code; when a newcomer enters it and finishes their first game, they count as a citizen you brought.',
    }),
    codeSection(ctx, me),
    broughtSection(me),
    redeemSection(ctx, p, me),
    p.status,
  )
  const input = p.body.querySelector<HTMLInputElement>('.f-referrals-input')
  if (input) {
    input.value = typed
    if (hadInputFocus) input.focus()
  }
}

function applyMe(me: ReferralsMeRsp): void {
  if (panel) panel.me = me
  extras = {brought: me.brought, canRedeem: me.canRedeem}
  markSeen(me.brought)
}

async function load(ctx: FeatureCtx): Promise<void> {
  const p = panel
  if (!p) return
  const rsp = await ctx.get<ReferralsMeRsp>(ReferralsEndpoint.Me)
  if (panel !== p) return
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') {
      promptLogin(ctx)
      return
    }
    p.error = rsp.error.error || 'Couldn’t load your invite code.'
    renderPanel(ctx)
    return
  }
  applyMe(rsp.data)
  renderPanel(ctx)
}

async function redeem(ctx: FeatureCtx, input: HTMLInputElement) {
  const p = panel
  if (!p || p.busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const raw = input.value
  if (!raw.trim()) {
    p.formError = 'Type an invite code first.'
    renderPanel(ctx)
    p.body.querySelector<HTMLInputElement>('.f-referrals-input')?.focus()
    return
  }
  const code = normaliseReferralCode(raw)
  if (!code) {
    p.formError = `Invite codes are ${REFERRAL_CODE_LENGTH} letters and digits, like BK7Q2M.`
    renderPanel(ctx)
    p.body.querySelector<HTMLInputElement>('.f-referrals-input')?.focus()
    return
  }
  p.busy = true
  p.formError = null
  renderPanel(ctx)
  const body: ReferralsRedeemReq = {code}
  const rsp = await ctx.post<ReferralsRedeemRsp>(ReferralsEndpoint.Redeem, body)
  if (panel !== p) return
  p.busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') {
      promptLogin(ctx)
      renderPanel(ctx)
      return
    }
    p.formError = rsp.error.error || 'Couldn’t check that code.'
    if (rsp.error.code === 'already_answered' || rsp.error.code === 'closed') {
      // The panel is out of date: reload it so the form goes away.
      void load(ctx)
    }
    renderPanel(ctx)
    p.body.querySelector<HTMLInputElement>('.f-referrals-input')?.focus()
    return
  }
  applyMe(rsp.data.me)
  p.fresh = true
  renderPanel(ctx)
  p.fresh = false
  const who = userLabel(rsp.data.referrer)
  const msg = rsp.data.creditedNow
    ? `Code accepted. ${who} got credit for bringing you. Welcome.`
    : `Code accepted. ${who} gets credit when you finish your first game.`
  announce(msg)
  ctx.toast(`🤝 ${msg}`)
  p.body.querySelector<HTMLElement>('.f-referrals-done')?.focus()
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const body = h('div', {class: 'stack f-referrals-panel'})
  const status = h('p', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const p: Panel = {
    body,
    status,
    me: null,
    error: null,
    busy: false,
    formError: null,
    fresh: false,
  }
  panel = p
  renderPanel(ctx)
  ctx.openModal('Invite citizens', body, {
    onClose: () => {
      if (panel === p) panel = null
    },
  })
  void load(ctx)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'community',
  icon: '🤝',
  label: 'Invite',
  description: 'Your invite code · citizens you brought',
  visible: ctx => !loggedOut(ctx),
  badge: () => {
    if (!extras) return null
    const fresh = extras.brought - seen()
    if (fresh > 0) return `+${fresh}`
    return extras.canRedeem ? 'Code?' : null
  },
  open(ctx) {
    openPanel(ctx)
  },
})

registerFeature({
  id: ID,
  onState(_state: StateRsp, ctx) {
    const v = ctx.extras<unknown>(ID)
    const next = isExtras(v) ? v : null
    // Tell a referrer once (per device) when their count went up since they last looked.
    if (
      next &&
      extras &&
      next.brought > extras.brought &&
      next.brought > seen()
    ) {
      const n = next.brought - Math.max(seen(), extras.brought)
      ctx.toast(
        `🤝 ${plural(n, 'citizen', 'citizens')} you invited just finished their first game.`,
      )
    }
    extras = next
  },
  onFinish(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (!isFinishExtras(v)) return
    const msg = `${userLabel(v.credited)} got credit for bringing you to the agora.`
    announce(msg)
    ctx.toast(`🤝 ${msg}`)
  },
})

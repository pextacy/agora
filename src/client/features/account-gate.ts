// Feature "account-gate": minimum account age / karma to submit answers (subreddit settings).
// - Ask slot: players who do not meet the gate see a short, friendly note before typing, so a
//   refused answer never comes as a surprise (the server re-checks on submit regardless).
// - Hub "✦ More" (mods only): a panel with the current gate values, today's refused players and
//   where to change the settings.
import {showLoginPrompt} from '@devvit/web/client'
import {
  ACCOUNT_GATE_ID,
  AccountGateEndpoint,
  type AccountGateExtras,
  type AccountGateStatusRsp,
  describeGate,
  isAccountGateExtras,
  isAccountGateStatusRsp,
} from '../../shared/features/account-gate.ts'
import {clear, h, prefersReducedMotion} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = ACCOUNT_GATE_ID
const C = 'f-account-gate'

let note: HTMLElement | null = null
let noteText: HTMLElement | null = null

function readExtras(ctx: FeatureCtx): AccountGateExtras | null {
  const raw = ctx.extras<unknown>(ID)
  return isAccountGateExtras(raw) ? raw : null
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in as a moderator to see the account gate.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error(`${ID}: showLoginPrompt failed`, err)
  }
}

const fmt = (n: number) => n.toLocaleString('en-US')

function row(label: string, value: string, hint: string): HTMLElement {
  return h(
    'div',
    {class: `${C}-row`},
    h('dt', {class: `${C}-label`, text: label}),
    h('dd', {class: `${C}-value`, text: value}),
    h('dd', {class: `${C}-hint muted`, text: hint}),
  )
}

function renderStatus(rsp: AccountGateStatusRsp): HTMLElement {
  const {minAgeDays, minKarma} = rsp.config
  const hours = Math.round(rsp.cacheSeconds / 3600)
  return h(
    'div',
    {class: `${C}-status`},
    h('p', {
      class: `${C}-badge ${rsp.enabled ? `${C}-on` : `${C}-off`}`,
      text: describeGate(rsp.config),
    }),
    h(
      'dl',
      {class: `${C}-list`},
      row(
        'Minimum account age',
        minAgeDays > 0
          ? `${fmt(minAgeDays)} ${minAgeDays === 1 ? 'day' : 'days'}`
          : 'Off',
        'Younger Reddit accounts can play the board but not answer.',
      ),
      row(
        'Minimum karma',
        minKarma > 0 ? fmt(minKarma) : 'Off',
        'Link + comment karma combined.',
      ),
      row(
        'Refused today',
        rsp.blockedToday === 1
          ? '1 player'
          : `${fmt(rsp.blockedToday)} players`,
        `Distinct players whose answer was refused on day ${rsp.day}.`,
      ),
    ),
    h('p', {
      class: `${C}-help muted`,
      text: `Change these in your subreddit’s Mod Tools → Installed Apps → Agora → Settings. Moderators are never gated. Account details are cached for up to ${hours === 1 ? 'an hour' : `${hours} hours`}, so new karma can take that long to count.`,
    }),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const live = h('div', {
    class: `${C}-panel`,
    attrs: {'aria-live': 'polite', 'aria-busy': 'true'},
  })
  live.append(h('p', {class: 'muted', text: 'Loading…'}))
  ctx.openModal('Account gate', live)
  const rsp = await ctx.get<unknown>(AccountGateEndpoint.Status)
  clear(live)
  live.setAttribute('aria-busy', 'false')
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    live.append(
      h('p', {
        class: `${C}-error`,
        text: rsp.error.error,
        attrs: {role: 'alert'},
      }),
    )
    return
  }
  if (!isAccountGateStatusRsp(rsp.data)) {
    live.append(
      h('p', {
        class: `${C}-error`,
        text: 'Couldn’t read the account gate. Try again.',
        attrs: {role: 'alert'},
      }),
    )
    return
  }
  const body = renderStatus(rsp.data)
  if (!prefersReducedMotion()) body.classList.add(`${C}-enter`)
  live.append(body)
}

function ensureNote(ctx: FeatureCtx): void {
  if (note) return
  noteText = h('p', {class: `${C}-note-text`})
  note = h(
    'section',
    {
      class: `card ${C}-note`,
      attrs: {role: 'status', 'aria-label': 'Who can answer here'},
    },
    noteText,
  )
  note.hidden = true
  ctx.slots.askExtra.append(note)
}

function renderNote(ctx: FeatureCtx): void {
  ensureNote(ctx)
  if (!note || !noteText) return
  const x = readExtras(ctx)
  const ask = ctx.state()?.ask
  const canAnswer = !!ask && ask.open && ask.myAnswer === null
  const show = !!x && !x.isMod && !x.eligible && !!x.message && canAnswer
  note.hidden = !show
  if (show && x && !x.isMod && x.message && noteText.textContent !== x.message)
    noteText.textContent = x.message
}

registerHubItem({
  id: ID,
  category: 'mod',
  icon: '🛡️',
  label: 'Account gate',
  description: 'Mods: who can submit answers',
  visible: ctx => readExtras(ctx)?.isMod === true,
  badge: ctx => {
    const x = readExtras(ctx)
    return x?.isMod && x.enabled ? 'on' : null
  },
  open: ctx => {
    void openPanel(ctx).catch(err => {
      console.error(`${ID}: panel failed`, err)
      ctx.toast('Couldn’t open the account gate.')
    })
  },
})

registerFeature({
  id: ID,
  mount: ctx => renderNote(ctx),
  onState: (_s, ctx) => renderNote(ctx),
  onAnswer: () => {
    if (note) note.hidden = true
  },
})

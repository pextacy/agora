// Feature "mod-welcome": a one-time welcome card (header slot) for first-time players, written by
// the moderators. Dismissal is remembered on the device and, when logged in, on the server.
// Moderators edit it from the "✦ More" hub with a live preview. Server:
// src/server/features/mod-welcome.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  cleanWelcomeText,
  isModWelcomeExtras,
  type ModWelcomeClearRsp,
  ModWelcomeEndpoint,
  type ModWelcomeExtras,
  type ModWelcomeSaveReq,
  type ModWelcomeSaveRsp,
  type ModWelcomeView,
  WELCOME_TEXT_MAX,
  welcomeShapeError,
} from '../../shared/features/mod-welcome.ts'
import {announce, clear, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'mod-welcome'
const C = 'f-mod-welcome'
const SEEN_KEY = 'f-mod-welcome:seen'

let card: HTMLElement | null = null
let extras: ModWelcomeExtras | null = null
/** Dismissed during this session (covers a failed localStorage write). */
let dismissedNow = false
/** The state payload last adopted (identity). */
let lastRaw: unknown

function readExtras(ctx: FeatureCtx): ModWelcomeExtras | null {
  const raw = ctx.extras<unknown>(ID)
  return isModWelcomeExtras(raw) ? raw : null
}

/** The card body shared by the real card and the moderator preview. */
function cardBody(subreddit: string, text: string): HTMLElement[] {
  return [
    h('span', {
      class: `${C}-kicker`,
      text: subreddit ? `Welcome to r/${subreddit}` : 'Welcome',
    }),
    ...text.split('\n').map(p => h('p', {class: `${C}-text`, text: p})),
  ]
}

function dismiss(ctx: FeatureCtx): void {
  dismissedNow = true
  saveLocal(SEEN_KEY, true)
  if (ctx.state()?.username) {
    void ctx.post(ModWelcomeEndpoint.Seen, {}).then(rsp => {
      if (!rsp.ok) console.error('mod-welcome: seen failed', rsp.error)
    })
  }
  const el = card
  if (!el) return
  const hadFocus = el.contains(document.activeElement)
  const finish = () => {
    el.hidden = true
    el.classList.remove('is-leaving')
    clear(el)
  }
  if (reduceMotion()) finish()
  else {
    el.classList.add('is-leaving')
    setTimeout(finish, 180)
  }
  if (hadFocus) {
    // The header itself is not focusable: land on the first tool button, else make it focusable.
    const top = document.getElementById('top')
    const target =
      ctx.slots.toolbar.querySelector<HTMLElement>('button:not(:disabled)') ??
      top
    if (target === top) top?.setAttribute('tabindex', '-1')
    target?.focus()
  }
  announce('Welcome message closed.')
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  const w = extras?.welcome ?? null
  if (!w || dismissedNow || loadLocal<boolean>(SEEN_KEY, false) === true) {
    card.hidden = true
    clear(card)
    return
  }
  if (!card.hidden && card.dataset.id === w.id) return
  card.dataset.id = w.id
  clear(card)
  card.hidden = false
  card.append(
    h(
      'div',
      {class: `${C}-body`},
      ...cardBody(ctx.state()?.subreddit ?? '', w.text),
    ),
    h('button', {
      class: `btn btn-primary ${C}-ok`,
      text: 'Got it',
      attrs: {type: 'button', 'aria-label': 'Close the welcome message'},
      on: {click: () => dismiss(ctx)},
    }),
  )
}

// ------------------------------------------------------------------ mod panel

function openPanel(ctx: FeatureCtx): void {
  if (!ctx.state()?.username) {
    ctx.toast('Log in to edit the welcome.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('mod-welcome: showLoginPrompt failed', err)
    }
    return
  }
  const current: ModWelcomeView | null = extras?.current ?? null
  const sub = ctx.state()?.subreddit ?? ''
  const errId = `${C}-err`
  const countId = `${C}-count`
  const input = h('textarea', {
    class: `ask-input ${C}-input`,
    attrs: {
      id: `${C}-input`,
      rows: '4',
      maxlength: String(WELCOME_TEXT_MAX + 40),
      placeholder:
        'New here? Answer today’s question, then come back tomorrow to guess the top answers.',
      'aria-describedby': `${countId} ${C}-help ${errId}`,
    },
  })
  input.value = current?.text ?? ''
  const count = h('span', {
    class: `muted ${C}-count`,
    attrs: {id: countId, 'aria-live': 'off'},
  })
  const preview = h('div', {
    class: `${C}-preview`,
    attrs: {'aria-label': 'Preview', role: 'group'},
  })
  const error = h('p', {
    class: `${C}-err`,
    attrs: {id: errId, role: 'alert', 'aria-live': 'assertive'},
  })
  const update = () => {
    const clean = cleanWelcomeText(input.value)
    const n = [...clean].length
    const near = n >= WELCOME_TEXT_MAX - 20
    count.textContent = `${n} / ${WELCOME_TEXT_MAX}`
    count.classList.toggle('is-near', near)
    count.classList.toggle('is-over', n > WELCOME_TEXT_MAX)
    count.setAttribute('aria-live', near ? 'polite' : 'off')
    clear(preview)
    preview.append(
      clean
        ? h('div', {class: `${C}-body`}, ...cardBody(sub, clean))
        : h('p', {class: 'muted', text: 'The preview shows here as you type.'}),
    )
  }
  input.addEventListener('input', update)
  update()

  let busy = false
  const save = h('button', {
    class: 'btn btn-primary',
    text: 'Save welcome',
    attrs: {type: 'submit'},
  })
  const remove = h('button', {
    class: `btn btn-ghost ${C}-danger`,
    text: 'Remove',
    attrs: {type: 'button'},
  })
  remove.hidden = !current
  let close: () => void = () => {}

  const form = h(
    'form',
    {class: `stack ${C}-panel`, attrs: {novalidate: ''}},
    h(
      'p',
      {class: `muted ${C}-small`, attrs: {id: `${C}-help`}},
      'Shown once to players who have not played here before. Plain text only: no links or usernames.',
    ),
    h(
      'div',
      {class: `${C}-label-row`},
      h('label', {
        class: `${C}-label`,
        text: 'Welcome message',
        attrs: {for: `${C}-input`},
      }),
      count,
    ),
    input,
    h('span', {class: `${C}-label`, text: 'Preview'}),
    preview,
    error,
    h('div', {class: `row ${C}-actions`}, save, remove),
  )

  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (busy) return
    const clean = cleanWelcomeText(input.value)
    const shape = welcomeShapeError(clean)
    if (shape) {
      error.textContent = shape
      input.focus()
      return
    }
    error.textContent = ''
    busy = true
    save.disabled = true
    save.textContent = 'Saving…'
    const body: ModWelcomeSaveReq = {text: clean}
    void ctx
      .post<ModWelcomeSaveRsp>(ModWelcomeEndpoint.Save, body)
      .then(rsp => {
        busy = false
        save.disabled = false
        save.textContent = 'Save welcome'
        if (!rsp.ok) {
          error.textContent = rsp.error.error
          return
        }
        extras = {
          isMod: true,
          welcome: extras?.welcome ?? null,
          current: rsp.data.welcome,
        }
        ctx.toast('Welcome saved.')
        announce('Welcome saved.')
        close()
      })
  })
  remove.addEventListener('click', () => {
    if (busy) return
    busy = true
    remove.disabled = true
    void ctx
      .post<ModWelcomeClearRsp>(ModWelcomeEndpoint.Clear, {})
      .then(rsp => {
        busy = false
        remove.disabled = false
        if (!rsp.ok) {
          error.textContent = rsp.error.error
          return
        }
        extras = {isMod: true, welcome: null, current: null}
        ctx.toast('Welcome removed.')
        announce('Welcome removed.')
        close()
      })
  })
  close = ctx.openModal('Welcome message', form)
  setTimeout(() => input.focus(), 0)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  icon: '',
  label: 'Welcome',
  category: 'mod',
  description: 'Message for new players',
  visible: ctx => (extras ?? readExtras(ctx))?.isMod === true,
  badge: ctx => ((extras ?? readExtras(ctx))?.current ? 'on' : null),
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: C,
      attrs: {role: 'region', 'aria-label': 'Welcome from the moderators'},
    })
    card.hidden = true
    ctx.slots.header.append(card)
    lastRaw = ctx.extras<unknown>(ID)
    extras = readExtras(ctx)
    renderCard(ctx)
  },
  onState(_state, ctx) {
    // Same payload object = a local re-emit (e.g. after withdrawing an answer): keep any
    // message a moderator saved since.
    const raw = ctx.extras<unknown>(ID)
    if (raw !== lastRaw) {
      lastRaw = raw
      const next = readExtras(ctx)
      if (next) extras = next
    }
    renderCard(ctx)
  },
})

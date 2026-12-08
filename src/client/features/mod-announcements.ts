// Feature "mod-announcements": a dismissible banner in the header slot showing the current
// moderator announcement (text + optional reddit.com link). Dismissals are remembered on this
// device by announcement id, so a new announcement shows again. Moderators post and clear
// announcements from the "✦ More" hub panel. Server: src/server/features/mod-announcements.ts.
import {navigateTo, showLoginPrompt} from '@devvit/web/client'
import {
  ANNOUNCEMENT_DAYS_DEFAULT,
  ANNOUNCEMENT_DAYS_MAX,
  ANNOUNCEMENT_DAYS_MIN,
  ANNOUNCEMENT_LINK_MAX,
  ANNOUNCEMENT_TEXT_MAX,
  ANNOUNCEMENT_TEXT_MIN,
  addDismissed,
  isModAnnouncementsExtras,
  type ModAnnouncementClearReq,
  type ModAnnouncementClearRsp,
  type ModAnnouncementPostReq,
  type ModAnnouncementPostRsp,
  ModAnnouncementsEndpoint,
  type ModAnnouncementsExtras,
  type ModAnnouncementView,
  normaliseRedditLink,
} from '../../shared/features/mod-announcements.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'mod-announcements'
const C = 'f-mod-announcements'
const DISMISSED_KEY = 'f-mod-announcements:dismissed'

let banner: HTMLElement | null = null
let extras: ModAnnouncementsExtras | null = null
/** Id of the announcement the banner currently shows (to avoid re-rendering on every state). */
let shownId: string | null = null

function promptLogin(ctx: FeatureCtx, what: string): void {
  ctx.toast(`Log in to ${what}.`)
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('mod-announcements: showLoginPrompt failed', err)
  }
}

function readExtras(ctx: FeatureCtx): ModAnnouncementsExtras | null {
  const raw = ctx.extras<unknown>(ID)
  return isModAnnouncementsExtras(raw) ? raw : null
}

function dismissedIds(): string[] {
  const v = loadLocal<unknown>(DISMISSED_KEY, [])
  return Array.isArray(v)
    ? v.filter((x): x is string => typeof x === 'string')
    : []
}

function isDismissed(id: string): boolean {
  return dismissedIds().includes(id)
}

function expiresText(a: ModAnnouncementView): string {
  const ms = a.expiresAt - Date.now()
  if (ms <= 0) return 'Expired'
  const hours = Math.ceil(ms / 3_600_000)
  if (hours < 24) return `Expires in ${plural(hours, 'hour', 'hours')}`
  return `Expires in ${plural(Math.ceil(hours / 24), 'day', 'days')}`
}

function openLink(url: string): void {
  // Re-check on the client too: only reddit.com links are ever followed.
  if (normaliseRedditLink(url) !== url) return
  try {
    navigateTo(url)
  } catch (err) {
    console.error('mod-announcements: navigateTo failed', err)
  }
}

// ------------------------------------------------------------------ banner

function dismiss(a: ModAnnouncementView): void {
  saveLocal(DISMISSED_KEY, addDismissed(dismissedIds(), a.id))
  const el = banner
  if (!el) return
  const hadFocus = el.contains(document.activeElement)
  const finish = () => {
    el.hidden = true
    el.classList.remove('is-leaving')
    clear(el)
    shownId = null
  }
  if (reduceMotion()) finish()
  else {
    el.classList.add('is-leaving')
    setTimeout(finish, 180)
  }
  if (hadFocus) document.getElementById('top')?.focus?.()
  announce('Announcement dismissed.')
}

function renderBanner(): void {
  if (!banner) return
  const a = extras?.announcement ?? null
  if (!a || a.expiresAt <= Date.now() || isDismissed(a.id)) {
    banner.hidden = true
    clear(banner)
    shownId = null
    return
  }
  if (shownId === a.id && !banner.hidden) return
  shownId = a.id
  clear(banner)
  banner.hidden = false
  const textId = `${C}-text`
  banner.setAttribute('aria-describedby', textId)
  banner.append(
    h(
      'div',
      {class: `${C}-body`},
      h('span', {class: `${C}-kicker`, text: 'From the moderators'}),
      h('p', {class: `${C}-text`, text: a.text, attrs: {id: textId}}),
      a.link
        ? h('a', {
            class: `${C}-link`,
            text: 'Read more',
            attrs: {
              href: a.link,
              rel: 'noopener noreferrer',
              'aria-label': 'Read more on Reddit (opens Reddit)',
            },
            on: {
              click: ev => {
                ev.preventDefault()
                if (a.link) openLink(a.link)
              },
            },
          })
        : null,
    ),
    h('button', {
      class: `${C}-dismiss`,
      text: '✕',
      attrs: {
        type: 'button',
        'aria-label': 'Dismiss announcement',
        title: 'Dismiss',
      },
      on: {click: () => dismiss(a)},
    }),
  )
}

/** Re-reads only this feature's data (cheaper than a full state refresh). */
async function refreshCurrent(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<unknown>(ModAnnouncementsEndpoint.Current)
  if (rsp.ok && isModAnnouncementsExtras(rsp.data)) extras = rsp.data
  shownId = null
  renderBanner()
}

// ------------------------------------------------------------------ mod panel

function currentBlock(
  ctx: FeatureCtx,
  a: ModAnnouncementView,
  after: () => void,
): HTMLElement {
  const status = h('p', {
    class: `${C}-form-err`,
    attrs: {role: 'alert', 'aria-live': 'assertive'},
  })
  let sending = false
  const clearBtn = h('button', {
    class: `btn btn-ghost ${C}-danger`,
    text: 'Clear announcement',
    attrs: {type: 'button'},
  })
  clearBtn.addEventListener('click', () => {
    if (sending) return
    sending = true
    clearBtn.disabled = true
    clearBtn.textContent = 'Clearing…'
    const body: ModAnnouncementClearReq = {id: a.id}
    void ctx
      .post<ModAnnouncementClearRsp>(ModAnnouncementsEndpoint.Clear, body)
      .then(async rsp => {
        sending = false
        clearBtn.disabled = false
        clearBtn.textContent = 'Clear announcement'
        if (!rsp.ok) {
          if (rsp.error.code === 'login_required') {
            promptLogin(ctx, 'manage announcements')
            return
          }
          status.textContent = rsp.error.error
          if (rsp.error.code === 'closed') await refreshCurrent(ctx)
          return
        }
        ctx.toast('Announcement cleared.')
        announce('Announcement cleared.')
        if (extras) extras = {...extras, announcement: null}
        renderBanner()
        after()
      })
  })
  return h(
    'div',
    {class: `${C}-current`},
    h('span', {class: `${C}-kicker`, text: 'Showing now'}),
    h('p', {class: `${C}-text`, text: a.text}),
    a.link ? h('p', {class: `muted ${C}-small`, text: a.link}) : null,
    h('p', {class: `muted ${C}-small`, text: expiresText(a)}),
    status,
    h('div', {class: `row ${C}-form-actions`}, clearBtn),
  )
}

function postForm(ctx: FeatureCtx, done: () => void): HTMLElement {
  const errId = `${C}-form-err`
  const countId = `${C}-count`
  const text = h('textarea', {
    class: `ask-input ${C}-input ${C}-textarea`,
    attrs: {
      id: `${C}-input-text`,
      maxlength: String(ANNOUNCEMENT_TEXT_MAX),
      rows: '3',
      placeholder: 'New theme week starts Monday.',
      required: '',
      'aria-describedby': `${countId} ${errId}`,
    },
  })
  const count = h('span', {
    class: `muted ${C}-count`,
    text: `0 / ${ANNOUNCEMENT_TEXT_MAX}`,
    attrs: {id: countId, 'aria-live': 'off'},
  })
  text.addEventListener('input', () => {
    const n = [...text.value].length
    // Screen readers only hear the counter once the limit is close.
    const near = n >= ANNOUNCEMENT_TEXT_MAX - 20
    count.setAttribute('aria-live', near ? 'polite' : 'off')
    count.textContent = `${n} / ${ANNOUNCEMENT_TEXT_MAX}`
    count.classList.toggle('is-near', near)
  })
  const link = h('input', {
    class: `ask-input ${C}-input`,
    attrs: {
      id: `${C}-input-link`,
      type: 'url',
      inputmode: 'url',
      maxlength: String(ANNOUNCEMENT_LINK_MAX),
      placeholder: 'https://www.reddit.com/r/…',
      autocomplete: 'off',
      'aria-describedby': `${C}-link-help ${errId}`,
    },
  })
  const days = h(
    'select',
    {
      class: `ask-input ${C}-input ${C}-select`,
      attrs: {id: `${C}-input-days`, 'aria-describedby': errId},
    },
    ...Array.from(
      {length: ANNOUNCEMENT_DAYS_MAX - ANNOUNCEMENT_DAYS_MIN + 1},
      (_, i) => {
        const d = ANNOUNCEMENT_DAYS_MIN + i
        const o = h('option', {
          text: plural(d, 'day', 'days'),
          attrs: {value: String(d)},
        })
        if (d === ANNOUNCEMENT_DAYS_DEFAULT) o.selected = true
        return o
      },
    ),
  )
  const error = h('p', {
    class: `${C}-form-err`,
    attrs: {id: errId, role: 'alert', 'aria-live': 'assertive'},
  })
  const submit = h('button', {
    class: 'btn btn-primary',
    text: 'Post announcement',
    attrs: {type: 'submit'},
  })
  const label = (forId: string, t: string) =>
    h('label', {class: `${C}-form-label`, text: t, attrs: {for: forId}})

  let sending = false
  const form = h(
    'form',
    {class: `stack ${C}-form`, attrs: {novalidate: ''}},
    h(
      'div',
      {class: `${C}-label-row`},
      label(`${C}-input-text`, 'Announcement'),
      count,
    ),
    text,
    label(`${C}-input-link`, 'Link (optional)'),
    link,
    h('p', {
      class: `muted ${C}-small`,
      text: 'Only reddit.com links are allowed.',
      attrs: {id: `${C}-link-help`},
    }),
    label(`${C}-input-days`, 'Show for'),
    days,
    error,
    h('div', {class: `row ${C}-form-actions`}, submit),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (sending) return
    const t = text.value.trim()
    if ([...t].length < ANNOUNCEMENT_TEXT_MIN) {
      error.textContent = `The announcement needs at least ${ANNOUNCEMENT_TEXT_MIN} characters.`
      text.focus()
      return
    }
    if ([...t].length > ANNOUNCEMENT_TEXT_MAX) {
      error.textContent = `Keep it to ${ANNOUNCEMENT_TEXT_MAX} characters or fewer.`
      text.focus()
      return
    }
    const l = normaliseRedditLink(link.value)
    if (l === 'invalid') {
      error.textContent = 'Links must point to reddit.com.'
      link.focus()
      return
    }
    error.textContent = ''
    sending = true
    submit.disabled = true
    submit.textContent = 'Posting…'
    const body: ModAnnouncementPostReq = {
      text: t,
      days: Number(days.value),
      ...(l ? {link: l} : {}),
    }
    void ctx
      .post<ModAnnouncementPostRsp>(ModAnnouncementsEndpoint.Post, body)
      .then(rsp => {
        sending = false
        submit.disabled = false
        submit.textContent = 'Post announcement'
        if (!rsp.ok) {
          if (rsp.error.code === 'login_required') {
            promptLogin(ctx, 'manage announcements')
            return
          }
          error.textContent = rsp.error.error
          return
        }
        ctx.toast('Announcement posted')
        announce('Announcement posted.')
        extras = {
          isMod: extras?.isMod ?? true,
          announcement: rsp.data.announcement,
        }
        shownId = null
        renderBanner()
        done()
      })
  })
  setTimeout(() => text.focus(), 0)
  return form
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'manage announcements')
    return
  }
  let close: () => void = () => {}
  const body = h('div', {class: `stack ${C}-panel`})
  const a = extras?.announcement ?? null
  if (a) {
    body.append(
      currentBlock(ctx, a, () => {
        close()
        openPanel(ctx)
      }),
      h('p', {
        class: `muted ${C}-small`,
        text: 'Posting a new announcement replaces the current one.',
      }),
    )
  }
  body.append(postForm(ctx, () => close()))
  close = ctx.openModal('Announcement', body)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'mod',
  icon: '',
  label: 'Announce',
  description: 'Post a banner for everyone',
  visible: ctx => readExtras(ctx)?.isMod === true,
  badge: ctx => (readExtras(ctx)?.announcement ? 'live' : null),
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    banner = h('section', {
      class: C,
      attrs: {role: 'region', 'aria-label': 'Moderator announcement'},
    })
    banner.hidden = true
    ctx.slots.header.append(banner)
    extras = readExtras(ctx)
    renderBanner()
  },
  onState(_state, ctx) {
    const next = readExtras(ctx)
    if (next) extras = next
    renderBanner()
  },
})

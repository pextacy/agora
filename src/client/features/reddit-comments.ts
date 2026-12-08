// Feature "reddit-comments" (client): "Post my result" card in the results-extra slot.
// The player explicitly chooses to comment their result on this post from their own account.
// Score-only comments become a reply to the pinned results comment; adding a personal message
// posts it top level. When mods turned it off or Reddit refuses, the card offers copy / share
// sheet instead. The server builds the comment text from the stored game; the preview shown here
// is exactly that text.
import {navigateTo, showLoginPrompt, showShareSheet} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  isRedditCommentsPayload,
  REDDIT_COMMENTS_ID,
  REDDIT_COMMENTS_MESSAGE_MAX,
  RedditCommentsEndpoint,
  type RedditCommentsPayload,
  type RedditCommentsShareReq,
  type RedditCommentsShareRsp,
  redditCommentsColorblind,
} from '../../shared/features/reddit-comments.ts'
import {clear, h} from '../dom.ts'
import {getPrefs, onPrefsChange} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = REDDIT_COMMENTS_ID
const P = 'f-reddit-comments'

let root: HTMLElement | null = null
let payload: RedditCommentsPayload | null = null
let renderedKey = ''
let draft = ''
let posting = false
/** Set after a failed post so the copy / share fallback is emphasised. */
let failed = false

const charCount = (s: string): number => [...s].length

function previewText(): string {
  const text = payload?.preview ?? ''
  return getPrefs().colorblind ? redditCommentsColorblind(text) : text
}

function relTime(at: number): string {
  const min = Math.round((Date.now() - at) / 60_000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min} min ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr} h ago`
  return new Date(at).toLocaleDateString('en-US')
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Clipboard API blocked in the iframe; fall through.
  }
  const area = h('textarea', {attrs: {readonly: '', 'aria-hidden': 'true'}})
  area.value = text
  area.className = `${P}-offscreen`
  document.body.append(area)
  area.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  area.remove()
  return ok
}

function fallbackButtons(ctx: FeatureCtx, primary: boolean): HTMLElement {
  const text = previewText()
  return h(
    'div',
    {class: `${P}-actions`},
    h('button', {
      class: `btn ${primary ? 'btn-primary' : 'btn-ghost'}`,
      text: 'Copy result',
      attrs: {type: 'button'},
      on: {
        click: () => {
          void copyText(text).then(ok =>
            ctx.toast(
              ok
                ? 'Copied. Paste it in the comments.'
                : 'Couldn’t copy. Select the text above instead.',
            ),
          )
        },
      },
    }),
    h('button', {
      class: 'btn btn-ghost',
      text: 'Share…',
      attrs: {type: 'button'},
      on: {
        click: () => {
          showShareSheet({
            title: 'My Agora result',
            text: text.slice(0, 1000),
          }).catch(err => {
            console.error('reddit-comments: share sheet failed', err)
            void copyText(text).then(ok =>
              ctx.toast(ok ? 'Copied to clipboard.' : 'Couldn’t share.'),
            )
          })
        },
      },
    }),
  )
}

function card(...children: (HTMLElement | null)[]): HTMLElement {
  return h(
    'section',
    {class: `card stack ${P}-card`, attrs: {'aria-labelledby': `${P}-title`}},
    h('h2', {
      class: 'card-sub',
      text: 'Share in the comments',
      attrs: {id: `${P}-title`},
    }),
    ...children,
  )
}

function previewBlock(): HTMLElement {
  return h('pre', {
    class: `share-grid ${P}-preview`,
    text: previewText(),
    attrs: {'aria-label': 'Comment preview'},
  })
}

async function submit(
  ctx: FeatureCtx,
  button: HTMLButtonElement,
  status: HTMLElement,
): Promise<void> {
  if (posting || !payload) return
  posting = true
  button.disabled = true
  button.textContent = 'Posting…'
  status.textContent = ''
  const req: RedditCommentsShareReq = {
    colorblind: getPrefs().colorblind,
  }
  const msg = draft.trim()
  if (msg) req.message = msg
  const rsp = await ctx.post<RedditCommentsShareRsp>(
    RedditCommentsEndpoint.Share,
    req,
  )
  posting = false
  if (rsp.ok) {
    payload = {
      ...payload,
      shared: rsp.data.shared,
      pinned: payload.pinned || rsp.data.shared.asReply,
    }
    draft = ''
    failed = false
    ctx.toast(
      rsp.data.already
        ? 'You already posted your result here.'
        : 'Posted. Your result is in the comments.',
    )
    render(ctx, true)
    return
  }
  const err = rsp.error
  if (err.code === 'login_required') {
    showLoginPrompt()
  } else if (err.code === 'closed') {
    payload = {...payload, enabled: false}
  } else if (err.code !== 'blocked' && err.code !== 'too_long') {
    failed = true
  }
  ctx.toast(err.error)
  render(ctx, true)
  // Keep the explanation next to the form for blocked / too long messages.
  const s = root?.querySelector<HTMLElement>(`.${P}-status`)
  if (s) s.textContent = err.error
}

function postForm(ctx: FeatureCtx, username: string): HTMLElement {
  const counter = h('span', {
    class: `${P}-count muted`,
    attrs: {'aria-live': 'polite'},
  })
  const area = h('textarea', {
    class: `${P}-message`,
    attrs: {
      id: `${P}-message`,
      rows: '2',
      maxlength: String(REDDIT_COMMENTS_MESSAGE_MAX + 20),
      placeholder: 'Add a message (optional)',
      'aria-describedby': `${P}-hint ${P}-count`,
    },
  })
  area.value = draft
  const status = h('p', {
    class: `${P}-status`,
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const button = h('button', {
    class: 'btn btn-primary',
    text: 'Post my result',
    attrs: {type: 'button'},
  })
  const hint = h('p', {
    class: `${P}-hint muted`,
    attrs: {id: `${P}-hint`},
  })
  const updateHint = (): void => {
    const n = charCount(draft.trim())
    const over = n > REDDIT_COMMENTS_MESSAGE_MAX
    counter.textContent = `${n}/${REDDIT_COMMENTS_MESSAGE_MAX}`
    counter.classList.toggle(`${P}-over`, over)
    button.disabled = posting || over
    hint.textContent =
      n > 0
        ? `Posts as u/${username}: a new comment on this post with your message.`
        : payload?.threaded === false
          ? `Posts as u/${username}: a new comment on this post.`
          : `Posts as u/${username}: a reply in the pinned results thread.`
  }
  area.addEventListener('input', () => {
    draft = area.value
    status.textContent = ''
    updateHint()
  })
  button.addEventListener('click', () => {
    void submit(ctx, button, status)
  })
  updateHint()
  return h(
    'div',
    {class: 'stack'},
    h('label', {
      class: 'visually-hidden',
      text: 'Optional message for your comment',
      attrs: {for: `${P}-message`},
    }),
    area,
    h('div', {class: `${P}-meta`}, hint, counter),
    status,
    h('div', {class: `${P}-actions`}, button),
  )
}

function render(ctx: FeatureCtx, force = false): void {
  if (!root) return
  const state = ctx.state()
  const over = Boolean(state?.guess && state.guess.status !== 'playing')
  const key = JSON.stringify([
    over,
    state?.username ?? null,
    payload,
    failed,
    getPrefs().colorblind,
  ])
  if (!force && key === renderedKey) return
  renderedKey = key
  clear(root)
  if (!state || !over || !payload) {
    root.hidden = true
    return
  }
  root.hidden = false

  if (state.username === null) {
    root.append(
      card(
        h('p', {
          class: 'muted',
          text: 'Log in to post your result as a comment on this post.',
        }),
        h(
          'div',
          {class: `${P}-actions`},
          h('button', {
            class: 'btn btn-primary',
            text: 'Log in',
            attrs: {type: 'button'},
            on: {click: () => showLoginPrompt()},
          }),
        ),
      ),
    )
    return
  }

  if (payload.shared) {
    const shared = payload.shared
    root.append(
      card(
        h(
          'p',
          {class: `${P}-done`},
          `Your result is in the comments (${relTime(shared.at)}${shared.asReply ? ', in the results thread' : ''}).`,
        ),
        shared.url
          ? h(
              'div',
              {class: `${P}-actions`},
              h('button', {
                class: 'btn btn-ghost',
                text: 'View comment',
                attrs: {type: 'button'},
                on: {
                  click: () => {
                    if (shared.url) navigateTo(shared.url)
                  },
                },
              }),
            )
          : null,
      ),
    )
    return
  }

  if (!payload.preview) {
    root.hidden = true
    return
  }

  if (!payload.enabled) {
    // The results card already offers Share / Copy (results-polish): avoid duplicates.
    root.hidden = true
    return
  }

  root.append(
    card(
      h('p', {
        class: `${P}-lead`,
        text: 'Post your result to this thread? Nothing is posted unless you tap the button.',
      }),
      previewBlock(),
      postForm(ctx, state.username),
      failed
        ? h('p', {
            class: 'muted',
            text: 'Couldn’t post? Copy or share it instead:',
          })
        : null,
      failed ? fallbackButtons(ctx, true) : null,
    ),
  )
}

function accept(v: unknown, ctx: FeatureCtx): void {
  if (!isRedditCommentsPayload(v)) return
  // Keep a locally known "posted" record if the server payload is older than our post.
  payload =
    payload?.shared && !v.shared && payload.postDay === v.postDay
      ? {...v, shared: payload.shared}
      : v
  render(ctx)
}

async function fetchStatus(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<RedditCommentsPayload>(
    RedditCommentsEndpoint.Status,
  )
  if (rsp.ok) accept(rsp.data, ctx)
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('div', {class: `${P} stack`})
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
    onPrefsChange(() => render(ctx))
  },
  onState(state: StateRsp, ctx) {
    if (payload && payload.postDay !== state.day) {
      payload = null
      draft = ''
      failed = false
    }
    const v = state.extras?.[ID]
    if (isRedditCommentsPayload(v)) accept(v, ctx)
    else render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    if (rsp.state.status === 'playing') return
    const v = rsp.extras?.[ID]
    if (isRedditCommentsPayload(v)) accept(v, ctx)
    else if (!payload?.preview) void fetchStatus(ctx)
    else render(ctx)
  },
})

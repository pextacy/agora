// Feature "bookmarks": a "Bookmark this board" card under the results, and a hub panel listing
// bookmarked boards (prompt, your score that day, open post, remove). Server:
// src/server/features/bookmarks.ts.
import {navigateTo, showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  BOOKMARKS_MAX,
  type BookmarkAddRsp,
  type BookmarkRemoveRsp,
  type BookmarkReq,
  BookmarksEndpoint,
  type BookmarksExtras,
  type BookmarksListRsp,
  type BookmarkView,
} from '../../shared/features/bookmarks.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'bookmarks'

let ctxRef: FeatureCtx | null = null
let card: HTMLElement | null = null
let extras: BookmarksExtras | null = null
let toggling = false
/** Set when the card just changed state, for a one-off pop animation. */
let popped = false

/** Hub panel state; `session` guards against stale responses after the panel closes. */
let panel: HTMLElement | null = null
let session = 0
let list: {
  loading: boolean
  error: string | null
  items: BookmarkView[]
  /** Days with a remove request in flight. */
  removing: Set<number>
} = {loading: false, error: null, items: [], removing: new Set()}

// ------------------------------------------------------------------ helpers

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to keep bookmarks.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('bookmarks: showLoginPrompt failed', err)
  }
}

function open(url: string): void {
  try {
    navigateTo(url)
  } catch (err) {
    console.error('bookmarks: navigateTo failed', err)
  }
}

/** "Bookmarked 3 Dec" style date, or '' for unknown. */
export function savedOn(at: number): string {
  if (!at) return ''
  try {
    return new Date(at).toLocaleDateString('en-US', {
      day: 'numeric',
      month: 'short',
    })
  } catch {
    return ''
  }
}

export function scoreText(score: number | null): string {
  return score === null ? 'Score not recorded' : `You scored ${score}`
}

function isExtras(v: unknown): v is BookmarksExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as BookmarksExtras).day === 'number' &&
    typeof (v as BookmarksExtras).bookmarked === 'boolean' &&
    typeof (v as BookmarksExtras).count === 'number'
  )
}

// ------------------------------------------------------------------ results card

async function toggle(ctx: FeatureCtx): Promise<void> {
  if (toggling) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const s = ctx.state()
  if (!s) return
  const day = s.day
  const wasOn = extras?.day === day && extras.bookmarked
  toggling = true
  renderCard(ctx)
  const body: BookmarkReq = {day}
  const rsp = wasOn
    ? await ctx.post<BookmarkRemoveRsp>(BookmarksEndpoint.Remove, body)
    : await ctx.post<BookmarkAddRsp>(BookmarksEndpoint.Add, body)
  toggling = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    renderCard(ctx)
    return
  }
  extras = {
    day,
    bookmarked: !wasOn,
    count: rsp.data.count,
    max: rsp.data.max,
  }
  popped = !wasOn
  renderCard(ctx)
  popped = false
  const msg = wasOn
    ? 'Bookmark removed.'
    : `Bookmarked Day ${day}. Find it under More → Bookmarks.`
  announce(msg)
  ctx.toast(wasOn ? 'Bookmark removed' : '★ Bookmarked')
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  const hadFocus = card.contains(document.activeElement)
  clear(card)
  const s: StateRsp | null = ctx.state()
  const view = s?.guess ?? null
  if (!s || !view || view.tiles.length === 0 || view.status === 'playing') {
    card.hidden = true
    return
  }
  const x = extras && extras.day === s.day ? extras : null
  const on = x?.bookmarked === true
  const full = !on && x !== null && x.count >= x.max
  const label = toggling
    ? on
      ? 'Removing…'
      : 'Saving…'
    : on
      ? '★ Bookmarked'
      : '☆ Bookmark this board'
  const btn = h('button', {
    class: `btn ${on ? 'btn-primary' : 'btn-ghost'} f-bookmarks-toggle${popped && !reduceMotion() ? ' f-bookmarks-pop' : ''}`,
    text: label,
    attrs: {
      type: 'button',
      'aria-pressed': on ? 'true' : 'false',
      'aria-label': on
        ? `Bookmarked: Day ${s.day}. Press to remove the bookmark.`
        : `Bookmark the Day ${s.day} board`,
      ...(toggling ? {'aria-disabled': 'true'} : {}),
    },
    on: {click: () => void toggle(ctx)},
  })
  btn.disabled = full && !toggling
  if (full) btn.title = `You have ${x?.max ?? BOOKMARKS_MAX} bookmarks.`
  const note = x
    ? full
      ? `All ${x.max} bookmark slots used. Remove one under More → Bookmarks.`
      : `${x.count} of ${x.max} saved · see them under More → Bookmarks.`
    : 'Save boards you liked and revisit them later.'
  card.append(
    h(
      'div',
      {class: 'f-bookmarks-row'},
      h(
        'div',
        {class: 'f-bookmarks-copy'},
        h('h2', {class: 'card-title', text: 'Liked this one?'}),
        h('p', {class: 'muted f-bookmarks-note', text: note}),
      ),
      btn,
    ),
  )
  card.hidden = false
  if (hadFocus) btn.focus()
}

// ------------------------------------------------------------------ hub panel

async function loadList(): Promise<void> {
  const ctx = ctxRef
  if (!ctx) return
  const mine = session
  const rsp = await ctx.get<BookmarksListRsp>(BookmarksEndpoint.List)
  if (mine !== session) return
  list.loading = false
  if (!rsp.ok) {
    list.error = rsp.error.error
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    renderPanel()
    return
  }
  list.error = null
  list.items = rsp.data.bookmarks
  renderPanel()
}

async function removeOne(item: BookmarkView): Promise<void> {
  const ctx = ctxRef
  if (!ctx || list.removing.has(item.day)) return
  const mine = session
  list.removing.add(item.day)
  renderPanel()
  const body: BookmarkReq = {day: item.day}
  const rsp = await ctx.post<BookmarkRemoveRsp>(BookmarksEndpoint.Remove, body)
  list.removing.delete(item.day)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    if (mine === session) renderPanel()
    return
  }
  if (extras && extras.day === item.day) {
    extras = {...extras, bookmarked: false, count: rsp.data.count}
  } else if (extras) {
    extras = {...extras, count: rsp.data.count}
  }
  renderCard(ctx)
  if (mine !== session) return
  const idx = list.items.findIndex(b => b.day === item.day)
  list.items = list.items.filter(b => b.day !== item.day)
  renderPanel()
  announce(`Removed the Day ${item.day} bookmark.`)
  // Keep keyboard focus in the list: the next row's remove button, else the previous, else heading.
  const buttons = panel?.querySelectorAll<HTMLButtonElement>(
    '.f-bookmarks-remove',
  )
  const target =
    buttons && buttons.length > 0
      ? buttons[Math.min(Math.max(idx, 0), buttons.length - 1)]
      : panel?.querySelector<HTMLElement>('.f-bookmarks-summary')
  target?.focus()
}

function bookmarkRow(
  item: BookmarkView,
  currentDay: number | null,
): HTMLElement {
  const removing = list.removing.has(item.day)
  const date = savedOn(item.at)
  const here = currentDay === item.day
  const openBtn =
    item.postUrl && !here
      ? h('button', {
          class: 'btn btn-ghost f-bookmarks-open',
          text: 'Open post',
          attrs: {
            type: 'button',
            'aria-label': `Open the Day ${item.day} post`,
          },
          on: {click: () => item.postUrl && open(item.postUrl)},
        })
      : null
  const remove = h('button', {
    class: 'btn btn-ghost f-bookmarks-remove',
    text: removing ? 'Removing…' : 'Remove',
    attrs: {
      type: 'button',
      'aria-label': `Remove bookmark: Day ${item.day}, ${item.prompt}`,
      ...(removing ? {'aria-disabled': 'true'} : {}),
    },
    on: {click: () => void removeOne(item)},
  })
  return h(
    'li',
    {class: 'f-bookmarks-item'},
    h(
      'div',
      {class: 'f-bookmarks-meta'},
      h('span', {class: 'badge badge-day', text: `Day ${item.day}`}),
      here
        ? h('span', {class: 'badge f-bookmarks-here', text: 'This post'})
        : null,
      item.seeded
        ? h('span', {
            class: 'badge badge-seeded',
            text: 'Seeded',
            attrs: {title: 'Built from pre-written example answers.'},
          })
        : null,
    ),
    h('p', {class: 'f-bookmarks-prompt', text: item.prompt}),
    h(
      'p',
      {class: 'muted f-bookmarks-score'},
      h('span', {
        class: item.score === null ? '' : 'f-bookmarks-pts',
        text: scoreText(item.score),
      }),
      date ? ` · saved ${date}` : '',
    ),
    h('div', {class: 'f-bookmarks-actions'}, openBtn, remove),
  )
}

function renderPanel(): void {
  if (!panel) return
  const hadFocus = panel.contains(document.activeElement)
  clear(panel)
  if (list.loading) {
    panel.append(
      h('p', {
        class: 'muted',
        text: 'Loading bookmarks…',
        attrs: {role: 'status'},
      }),
    )
    return
  }
  if (list.error) {
    panel.append(
      h('p', {
        class: 'f-bookmarks-error',
        text: list.error,
        attrs: {role: 'alert'},
      }),
      h('button', {
        class: 'btn btn-ghost',
        text: 'Try again',
        attrs: {type: 'button'},
        on: {
          click: () => {
            list.loading = true
            list.error = null
            renderPanel()
            void loadList()
          },
        },
      }),
    )
    return
  }
  const n = list.items.length
  panel.append(
    h('p', {
      class: 'muted f-bookmarks-summary',
      text:
        n === 0
          ? 'No bookmarks yet. Finish a board and tap “Bookmark this board” to save it here.'
          : `${n} of ${BOOKMARKS_MAX} saved. Bookmarks are kept for 30 days after your last change.`,
      attrs: {tabindex: '-1'},
    }),
  )
  if (n > 0) {
    const currentDay = ctxRef?.state()?.day ?? null
    panel.append(
      h(
        'ul',
        {class: 'f-bookmarks-list', attrs: {'aria-label': 'Bookmarked boards'}},
        ...list.items.map(item => bookmarkRow(item, currentDay)),
      ),
    )
  }
  if (hadFocus && !panel.contains(document.activeElement)) {
    panel.querySelector<HTMLElement>('.f-bookmarks-summary')?.focus()
  }
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  session++
  list = {loading: true, error: null, items: [], removing: new Set()}
  panel = h('div', {class: 'f-bookmarks-panel stack'})
  renderPanel()
  ctx.openModal('Bookmarks', panel, {
    onClose: () => {
      session++
      panel = null
    },
  })
  void loadList()
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'stats',
  icon: '★',
  label: 'Bookmarks',
  description: 'Boards you saved',
  badge: ctx => {
    const v = ctx.extras<unknown>(ID)
    const x = extras ?? (isExtras(v) ? v : null)
    return x && x.count > 0 ? String(x.count) : null
  },
  open: openPanel,
})

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    card = h('section', {
      class: 'card f-bookmarks-card',
      attrs: {'aria-label': 'Bookmark this board'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(state, ctx) {
    ctxRef = ctx
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) && v.day === state.day ? v : null
    renderCard(ctx)
  },
  onGuess(_rsp, ctx) {
    renderCard(ctx)
  },
  onFinish(_rsp, ctx) {
    renderCard(ctx)
  },
})

// Feature "community-prompts": a "Suggest tomorrow's question" card in the footer slot
// (submit one idea per day, upvote others, Top / New lists, recently approved ideas;
// moderators get Approve → queue and Remove), plus a credit line on the ask card
// ("Today's question by u/x") and on the guess board for community-written questions.
// Server: src/server/features/community-prompts.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  CommunityPromptsEndpoint,
  type CommunityPromptsExtras,
  PROMPT_SUGGESTION_MAX,
  type PromptApproveRsp,
  type PromptCredit,
  type PromptListRsp,
  type PromptRemoveRsp,
  type PromptSort,
  type PromptSubmitRsp,
  type PromptSuggestionView,
  type PromptViewerInfo,
  type PromptVoteRsp,
  type PromptWithdrawRsp,
  promptShapeError,
} from '../../shared/features/community-prompts.ts'
import {pluralLocale} from '../../shared/util.ts'
import {clear, formatCountdown, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'community-prompts'
const C = `f-${ID}`

type ListState = {
  sort: PromptSort
  items: PromptSuggestionView[]
  approved: PromptSuggestionView[]
  nextOffset: number | null
  total: number
  me: PromptViewerInfo | null
  status: 'idle' | 'loading' | 'ready' | 'error'
  error: string | null
  loadingMore: boolean
}

let ctx: FeatureCtx | null = null
let card: HTMLElement | null = null
let askCredit: HTMLElement | null = null
let boardCredit: HTMLElement | null = null
let extras: CommunityPromptsExtras | null = null
let listState: ListState = {
  sort: 'top',
  items: [],
  approved: [],
  nextOffset: null,
  total: 0,
  me: null,
  status: 'idle',
  error: null,
  loadingMore: false,
}
/** Request generation: responses from an older list load are dropped. */
let gen = 0
let draft = ''
let submitting = false
let formError: string | null = null
/** Ids with a vote / mod action in flight. */
const busy = new Set<string>()
/** Id whose Remove button is waiting for a confirming second tap. */
let confirmRemove: string | null = null
let confirmTimer: ReturnType<typeof setTimeout> | undefined
/** Focus to restore after a re-render (element data-focus key). */
let focusKey: string | null = null

// ------------------------------------------------------------------ helpers

function isExtras(v: unknown): v is CommunityPromptsExtras {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as CommunityPromptsExtras).open === 'number'
  )
}

const num = (n: number): string => n.toLocaleString('en-US')
function ago(at: number): string {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const hrs = Math.floor(m / 60)
  if (hrs < 24) return `${hrs}h ago`
  const d = Math.floor(hrs / 24)
  return `${d}d ago`
}

function toast(msg: string): void {
  ctx?.toast(msg)
}

function loginNeeded(): void {
  toast('Log in to suggest and vote on questions.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('showLoginPrompt failed', err)
  }
}

function loggedIn(): boolean {
  return listState.me?.loggedIn ?? Boolean(ctx?.state()?.username)
}

function isMod(): boolean {
  return listState.me?.isMod ?? extras?.isMod ?? false
}

/** Replaces one item in the lists (by id) and re-renders. */
function patchItem(id: string, patch: Partial<PromptSuggestionView>): void {
  listState.items = listState.items.map(x =>
    x.id === id ? {...x, ...patch} : x,
  )
  const me = listState.me
  if (me?.todays?.id === id) me.todays = {...me.todays, ...patch}
  render()
}

function dropItem(id: string): void {
  const before = listState.items.length
  listState.items = listState.items.filter(x => x.id !== id)
  if (listState.items.length < before)
    listState.total = Math.max(0, listState.total - 1)
  listState.approved = listState.approved.filter(x => x.id !== id)
}

// ------------------------------------------------------------------ data

async function load(sort: PromptSort = listState.sort): Promise<void> {
  if (!ctx) return
  const my = ++gen
  listState = {...listState, sort, status: 'loading', error: null}
  render()
  const rsp = await ctx.get<PromptListRsp>(
    `${CommunityPromptsEndpoint.List}?sort=${sort}&offset=0`,
  )
  if (my !== gen) return
  if (!rsp.ok) {
    listState = {...listState, status: 'error', error: rsp.error.error}
  } else {
    listState = {
      ...listState,
      sort: rsp.data.sort,
      items: rsp.data.items,
      approved: rsp.data.approved,
      nextOffset: rsp.data.nextOffset,
      total: rsp.data.total,
      me: rsp.data.me,
      status: 'ready',
      error: null,
      loadingMore: false,
    }
  }
  render()
}

async function loadMore(): Promise<void> {
  if (!ctx || listState.nextOffset === null || listState.loadingMore) return
  const my = gen
  listState.loadingMore = true
  render()
  const rsp = await ctx.get<PromptListRsp>(
    `${CommunityPromptsEndpoint.List}?sort=${listState.sort}&offset=${listState.nextOffset}`,
  )
  if (my !== gen) return
  listState.loadingMore = false
  if (!rsp.ok) {
    toast(rsp.error.error)
  } else {
    const seen = new Set(listState.items.map(x => x.id))
    listState.items = [
      ...listState.items,
      ...rsp.data.items.filter(x => !seen.has(x.id)),
    ]
    listState.nextOffset = rsp.data.nextOffset
    listState.total = rsp.data.total
    listState.me = rsp.data.me
  }
  focusKey = 'more'
  render()
}

async function submit(): Promise<void> {
  if (!ctx || submitting) return
  if (!loggedIn()) return loginNeeded()
  const text = draft.trim()
  const shape = promptShapeError(text)
  if (shape) {
    formError = shape
    focusKey = 'input'
    render()
    return
  }
  submitting = true
  formError = null
  render()
  const rsp = await ctx.post<PromptSubmitRsp>(CommunityPromptsEndpoint.Submit, {
    text,
  })
  submitting = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') {
      render()
      return loginNeeded()
    }
    formError = rsp.error.error
    focusKey = 'input'
    render()
    return
  }
  draft = ''
  toast('Thanks. Your question is up for votes.')
  listState.sort = 'new'
  focusKey = 'mine'
  await load('new')
}

async function toggleVote(item: PromptSuggestionView): Promise<void> {
  if (!ctx || busy.has(item.id)) return
  if (!loggedIn()) return loginNeeded()
  if (item.mine) {
    toast('You can’t vote for your own suggestion.')
    return
  }
  busy.add(item.id)
  const prev = {votes: item.votes, voted: item.voted}
  // Optimistic: flip now, reconcile with the server's count.
  focusKey = `vote:${item.id}`
  patchItem(item.id, {
    voted: !item.voted,
    votes: Math.max(0, item.votes + (item.voted ? -1 : 1)),
  })
  const rsp = await ctx.post<PromptVoteRsp>(CommunityPromptsEndpoint.Vote, {
    id: item.id,
  })
  busy.delete(item.id)
  focusKey = `vote:${item.id}`
  if (rsp.ok) {
    patchItem(item.id, {votes: rsp.data.votes, voted: rsp.data.voted})
    return
  }
  if (rsp.error.code === 'login_required') {
    patchItem(item.id, prev)
    return loginNeeded()
  }
  toast(rsp.error.error)
  if (rsp.error.code === 'not_found' || rsp.error.code === 'closed') {
    await load()
    return
  }
  patchItem(item.id, prev)
}

async function withdraw(item: PromptSuggestionView): Promise<void> {
  if (!ctx || busy.has(item.id)) return
  busy.add(item.id)
  render()
  const rsp = await ctx.post<PromptWithdrawRsp>(
    CommunityPromptsEndpoint.Withdraw,
    {id: item.id},
  )
  busy.delete(item.id)
  if (!rsp.ok) {
    toast(rsp.error.error)
    render()
    return
  }
  toast(
    item.votes > 0
      ? 'Suggestion withdrawn.'
      : 'Suggestion withdrawn. You can suggest another one today.',
  )
  if (item.votes <= 0 && !draft) draft = item.text
  focusKey = 'input'
  await load()
}

async function approve(item: PromptSuggestionView): Promise<void> {
  if (!ctx || busy.has(item.id)) return
  busy.add(item.id)
  render()
  const rsp = await ctx.post<PromptApproveRsp>(
    CommunityPromptsEndpoint.Approve,
    {id: item.id},
  )
  busy.delete(item.id)
  if (!rsp.ok) {
    toast(rsp.error.error)
    render()
    return
  }
  toast(`Approved: queued at position ${rsp.data.position}.`)
  await load()
}

async function remove(item: PromptSuggestionView): Promise<void> {
  if (!ctx || busy.has(item.id)) return
  if (confirmRemove !== item.id) {
    confirmRemove = item.id
    if (confirmTimer !== undefined) clearTimeout(confirmTimer)
    confirmTimer = setTimeout(() => {
      confirmRemove = null
      render()
    }, 5000)
    focusKey = `remove:${item.id}`
    render()
    return
  }
  confirmRemove = null
  busy.add(item.id)
  render()
  const rsp = await ctx.post<PromptRemoveRsp>(CommunityPromptsEndpoint.Remove, {
    id: item.id,
  })
  busy.delete(item.id)
  if (!rsp.ok) {
    toast(rsp.error.error)
    render()
    return
  }
  toast(
    rsp.data.unqueued
      ? 'Removed and taken out of the prompt queue.'
      : 'Suggestion removed.',
  )
  dropItem(item.id)
  render()
}

// ------------------------------------------------------------------ render

function creditLine(credit: PromptCredit, text: string): HTMLElement {
  return h(
    'p',
    {class: `${C}-credit`},
    h(
      'span',
      {},
      `${text} `,
      h('strong', {text: `u/${credit.author}`}),
      ' · suggested by the community',
    ),
  )
}

function renderCredits(state: StateRsp | null): void {
  if (askCredit) {
    clear(askCredit)
    const c = extras?.ask ?? null
    askCredit.hidden = c === null
    if (c) {
      const label =
        state?.isCurrentDay && state.day === c.day
          ? 'Today’s question by'
          : `Day ${c.day}’s question by`
      askCredit.append(creditLine(c, label))
    }
  }
  if (boardCredit) {
    clear(boardCredit)
    const c = extras?.board ?? null
    boardCredit.hidden = c === null || !state?.guess
    if (c) boardCredit.append(creditLine(c, 'This board’s question was by'))
  }
}

function statusText(item: PromptSuggestionView): string {
  if (item.status !== 'approved') return ''
  if (item.askedDay !== null) return `Asked on Day ${item.askedDay}`
  return item.queued ? 'In the queue' : 'Not queued any more'
}

function itemView(
  item: PromptSuggestionView,
  opts: {approved?: boolean} = {},
): HTMLElement {
  const isBusy = busy.has(item.id)
  const meta = h(
    'span',
    {class: `${C}-meta muted`},
    `u/${item.author} · ${ago(item.createdAt)}`,
  )
  const badges: HTMLElement[] = []
  if (item.mine)
    badges.push(h('span', {class: `badge ${C}-mine`, text: 'Yours'}))
  if (item.status === 'approved')
    badges.push(
      h('span', {
        class: `badge ${C}-status${item.askedDay !== null ? ` ${C}-asked` : ''}`,
        text: statusText(item),
      }),
    )

  let voteEl: HTMLElement
  if (opts.approved || item.status === 'approved') {
    voteEl = h(
      'span',
      {
        class: `${C}-vote ${C}-vote-static`,
        attrs: {'aria-label': pluralLocale(item.votes, 'vote')},
      },
      h('span', {
        class: `${C}-arrow`,
        text: '▲',
        attrs: {'aria-hidden': 'true'},
      }),
      h('span', {class: `${C}-count`, text: num(item.votes)}),
    )
  } else {
    const label = item.mine
      ? `Your suggestion has ${pluralLocale(item.votes, 'vote')}`
      : `${item.voted ? 'Remove upvote from' : 'Upvote'} “${item.text}” (${pluralLocale(item.votes, 'vote')})`
    voteEl = h(
      'button',
      {
        class: `${C}-vote${item.voted ? ` ${C}-voted` : ''}`,
        attrs: {
          type: 'button',
          'aria-pressed': item.voted ? 'true' : 'false',
          'aria-label': label,
          title: item.mine ? 'You can’t vote for your own suggestion' : label,
          'data-focus': `vote:${item.id}`,
        },
        on: {click: () => void toggleVote(item)},
      },
      h('span', {
        class: `${C}-arrow`,
        text: '▲',
        attrs: {'aria-hidden': 'true'},
      }),
      h('span', {class: `${C}-count`, text: num(item.votes)}),
    )
    if (item.mine) voteEl.setAttribute('aria-disabled', 'true')
    if (isBusy) voteEl.setAttribute('aria-busy', 'true')
  }

  const actions: HTMLElement[] = []
  if (isMod()) {
    if (item.status === 'open')
      actions.push(
        h('button', {
          class: `btn btn-primary ${C}-act`,
          text: 'Approve and queue',
          attrs: {
            type: 'button',
            'aria-label': `Approve “${item.text}” into the prompt queue`,
          },
          on: {click: () => void approve(item)},
        }),
      )
    const confirming = confirmRemove === item.id
    actions.push(
      h('button', {
        class: `btn btn-ghost ${C}-act${confirming ? ` ${C}-danger` : ''}`,
        text: confirming ? 'Tap again to remove' : 'Remove',
        attrs: {
          type: 'button',
          'aria-label': confirming
            ? `Confirm removing “${item.text}”`
            : `Remove “${item.text}”`,
          'data-focus': `remove:${item.id}`,
        },
        on: {click: () => void remove(item)},
      }),
    )
  }
  for (const b of actions) if (isBusy) (b as HTMLButtonElement).disabled = true

  return h(
    'li',
    {class: `${C}-item${item.mine ? ` ${C}-item-mine` : ''}`},
    voteEl,
    h(
      'div',
      {class: `${C}-body`},
      h('p', {class: `${C}-text`, text: item.text}),
      h('div', {class: `${C}-line`}, meta, ...badges),
      actions.length > 0 ? h('div', {class: `${C}-actions`}, ...actions) : null,
    ),
  )
}

function formView(): HTMLElement {
  const me = listState.me
  if (!loggedIn()) {
    return h(
      'div',
      {class: `${C}-form`},
      h('button', {
        class: 'btn btn-primary',
        text: 'Log in to suggest a question',
        attrs: {type: 'button'},
        on: {click: loginNeeded},
      }),
    )
  }
  if (me && !me.canSubmit) {
    const mine = me.todays
    const next =
      me.nextAt !== null && me.nextAt > Date.now()
        ? `You can suggest another in ${formatCountdown(me.nextAt - Date.now())}.`
        : 'You can suggest another after the next rollover.'
    return h(
      'div',
      {class: `${C}-done`, attrs: {'data-focus': 'mine', tabindex: '-1'}},
      h('p', {class: `${C}-done-title`, text: 'Your idea today'}),
      mine ? h('p', {class: `${C}-text`, text: `“${mine.text}”`}) : null,
      mine
        ? h(
            'p',
            {class: 'muted'},
            mine.status === 'approved'
              ? `Approved by the moderators · ${statusText(mine)}`
              : `${pluralLocale(mine.votes, 'vote')} so far. ${next}`,
          )
        : h('p', {class: 'muted', text: next}),
      mine && mine.status === 'open'
        ? h('button', {
            class: `btn btn-ghost ${C}-act`,
            text: mine.votes > 0 ? 'Withdraw' : 'Withdraw to edit',
            attrs: {type: 'button'},
            on: {click: () => void withdraw(mine)},
          })
        : null,
    )
  }

  const hintId = `${C}-hint`
  const input = h('input', {
    class: `ask-input ${C}-input`,
    attrs: {
      type: 'text',
      maxlength: String(PROMPT_SUGGESTION_MAX),
      placeholder: 'Name something you always forget at home',
      'aria-label': 'Suggest a question for a future day',
      'aria-describedby': hintId,
      autocomplete: 'off',
      enterkeyhint: 'send',
      'data-focus': 'input',
    },
  })
  input.value = draft
  if (submitting) input.disabled = true
  const counter = h('span', {
    class: `${C}-counter muted`,
    attrs: {'aria-hidden': 'true'},
  })
  const hint = h('p', {
    class: `${C}-hint`,
    attrs: {id: hintId, 'aria-live': 'polite'},
  })
  const btn = h('button', {
    class: 'btn btn-primary',
    text: submitting ? 'Sending…' : 'Suggest',
    attrs: {type: 'submit'},
  })
  if (submitting) btn.disabled = true

  const update = (): void => {
    const len = [...input.value].length
    counter.textContent = `${len}/${PROMPT_SUGGESTION_MAX}`
    counter.classList.toggle(`${C}-counter-over`, len > PROMPT_SUGGESTION_MAX)
    const trimmed = input.value.trim()
    const shape = trimmed.length >= 6 ? promptShapeError(trimmed) : null
    const msg = formError ?? shape
    hint.textContent =
      msg ?? 'End with “?” or start with “Name…”. One idea per day.'
    hint.classList.toggle(`${C}-hint-error`, Boolean(msg))
    input.setAttribute('aria-invalid', formError ? 'true' : 'false')
  }
  input.addEventListener('input', () => {
    draft = input.value
    formError = null
    update()
  })
  update()

  return h(
    'form',
    {
      class: `${C}-form`,
      attrs: {novalidate: ''},
      on: {
        submit: ev => {
          ev.preventDefault()
          void submit()
        },
      },
    },
    h('div', {class: `ask-form ${C}-row`}, input, btn),
    h('div', {class: `${C}-under`}, hint, counter),
  )
}

function tabsView(): HTMLElement {
  const tab = (sort: PromptSort, label: string): HTMLElement => {
    const selected = listState.sort === sort
    return h('button', {
      class: `${C}-tab${selected ? ` ${C}-tab-on` : ''}`,
      text: label,
      attrs: {
        type: 'button',
        role: 'tab',
        'aria-selected': selected ? 'true' : 'false',
        tabindex: selected ? '0' : '-1',
        'aria-controls': `${C}-list`,
        'data-focus': `tab:${sort}`,
      },
      on: {
        click: () => {
          if (listState.sort === sort && listState.status === 'ready') return
          focusKey = `tab:${sort}`
          void load(sort)
        },
        keydown: ev => {
          if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return
          ev.preventDefault()
          const other: PromptSort = sort === 'top' ? 'new' : 'top'
          focusKey = `tab:${other}`
          void load(other)
        },
      },
    })
  }
  return h(
    'div',
    {
      class: `${C}-tabs`,
      attrs: {role: 'tablist', 'aria-label': 'Sort suggestions'},
    },
    tab('top', 'Top'),
    tab('new', 'New'),
  )
}

function listView(): HTMLElement {
  const wrap = h('div', {
    class: `${C}-listwrap`,
    attrs: {
      id: `${C}-list`,
      role: 'tabpanel',
      'aria-busy': listState.status === 'loading' ? 'true' : 'false',
    },
  })
  if (listState.status === 'loading' || listState.status === 'idle') {
    wrap.append(
      h(
        'ul',
        {class: `${C}-list`, attrs: {'aria-hidden': 'true'}},
        ...[0, 1, 2].map(() =>
          h('li', {
            class: `${C}-item ${C}-skeleton${reduceMotion() ? '' : ` ${C}-shimmer`}`,
          }),
        ),
      ),
      h('span', {class: 'visually-hidden', text: 'Loading suggestions…'}),
    )
    return wrap
  }
  if (listState.status === 'error') {
    wrap.append(
      h(
        'div',
        {class: `${C}-error`, attrs: {role: 'alert'}},
        h('p', {text: listState.error ?? 'Couldn’t load suggestions.'}),
        h('button', {
          class: 'btn btn-ghost',
          text: 'Try again',
          attrs: {type: 'button'},
          on: {click: () => void load()},
        }),
      ),
    )
    return wrap
  }
  if (listState.items.length === 0) {
    wrap.append(
      h('p', {
        class: `${C}-empty muted`,
        text: loggedIn()
          ? 'No suggestions yet. Be the first to propose a question.'
          : 'No suggestions yet. Log in to propose the first question.',
      }),
    )
  } else {
    wrap.append(
      h(
        'ol',
        {
          class: `${C}-list`,
          attrs: {
            'aria-label':
              listState.sort === 'top'
                ? 'Most voted suggestions'
                : 'Newest suggestions',
          },
        },
        ...listState.items.map(item => itemView(item)),
      ),
    )
  }
  if (listState.nextOffset !== null) {
    const more = h('button', {
      class: `btn btn-ghost ${C}-more`,
      text: listState.loadingMore ? 'Loading…' : 'Show more',
      attrs: {type: 'button', 'data-focus': 'more'},
      on: {click: () => void loadMore()},
    })
    if (listState.loadingMore) more.disabled = true
    wrap.append(more)
  }
  return wrap
}

function approvedView(): HTMLElement | null {
  if (listState.status !== 'ready' || listState.approved.length === 0)
    return null
  return h(
    'details',
    {class: `${C}-approved`},
    h(
      'summary',
      {class: `${C}-approved-sum`},
      `Approved by the mods (${listState.approved.length})`,
    ),
    h(
      'ul',
      {class: `${C}-list`},
      ...listState.approved.map(item => itemView(item, {approved: true})),
    ),
  )
}

function render(): void {
  if (!card) return
  const hadFocus = card.contains(document.activeElement)
  const active = document.activeElement as HTMLElement | null
  const activeKey = hadFocus
    ? (active?.getAttribute('data-focus') ?? null)
    : null
  const approvedOpen =
    card.querySelector<HTMLDetailsElement>(`.${C}-approved`)?.open ?? false

  clear(card)
  const count =
    listState.status === 'ready' ? listState.total : (extras?.open ?? 0)
  card.append(
    h(
      'div',
      {class: `${C}-head`},
      count > 0
        ? h('span', {
            class: `badge ${C}-count-badge`,
            text: pluralLocale(count, 'idea'),
          })
        : null,
    ),
    h('h2', {
      class: `card-title ${C}-title`,
      text: 'Suggest tomorrow’s question',
    }),
    h('p', {
      class: `${C}-lede muted`,
      text: 'Propose a question for a future day and upvote the best ideas. Moderators pick from the top of the list.',
    }),
    formView(),
    tabsView(),
    listView(),
  )
  const approved = approvedView()
  if (approved) {
    if (approvedOpen) (approved as HTMLDetailsElement).open = true
    card.append(approved)
  }
  if (isMod())
    card.append(
      h('p', {
        class: `${C}-modnote muted`,
        text: 'Moderator view: approving adds the question to the prompt queue and credits its author on the day it is asked.',
      }),
    )

  const want = focusKey ?? activeKey
  focusKey = null
  if (want) {
    const el = card.querySelector<HTMLElement>(
      `[data-focus="${CSS.escape(want)}"]`,
    )
    if (el && !(el as HTMLButtonElement).disabled) {
      el.focus({preventScroll: true})
      if (el instanceof HTMLInputElement) {
        const end = el.value.length
        el.setSelectionRange(end, end)
      }
    }
  }
}

// ------------------------------------------------------------------ lifecycle

function lazyLoad(): void {
  if (!card) return
  if (typeof IntersectionObserver !== 'function') {
    void load()
    return
  }
  const io = new IntersectionObserver(
    entries => {
      if (entries.some(e => e.isIntersecting)) {
        io.disconnect()
        if (listState.status === 'idle') void load()
      }
    },
    {rootMargin: '300px'},
  )
  io.observe(card)
}

registerFeature({
  id: ID,
  mount(c) {
    ctx = c
    askCredit = h('div', {class: `${C}-credit-wrap`})
    askCredit.hidden = true
    boardCredit = h('div', {class: `${C}-credit-wrap`})
    boardCredit.hidden = true
    c.slots.askExtra.append(askCredit)
    c.slots.guessExtra.append(boardCredit)
    card = h('section', {
      class: `card ${C}`,
      attrs: {'aria-label': 'Suggest tomorrow’s question'},
    })
    c.slots.footer.append(card)
    const raw = c.extras<unknown>(ID)
    extras = isExtras(raw) ? raw : null
    renderCredits(c.state())
    render()
    lazyLoad()
  },
  onState(state, c) {
    const raw = c.extras<unknown>(ID)
    const next = isExtras(raw) ? raw : null
    const modChanged = (next?.isMod ?? false) !== (extras?.isMod ?? false)
    extras = next
    renderCredits(state)
    // Login state or mod rights changed (e.g. after a refresh): reload the viewer info.
    const loggedNow = Boolean(state.username)
    if (
      listState.status === 'ready' &&
      (modChanged || (listState.me?.loggedIn ?? false) !== loggedNow)
    ) {
      void load()
      return
    }
    // Don't clobber the input while the player is typing.
    if (!card?.contains(document.activeElement)) render()
  },
})

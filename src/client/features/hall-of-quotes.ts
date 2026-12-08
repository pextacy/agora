// Feature "hall-of-quotes": a header card showing (anonymously) the standout answers moderators
// featured from the day whose board this post plays, plus a hub panel with the archive of past
// quotes and, for moderators, a "Curate" tab listing the closed day's rare answers to feature
// (up to 3). Server: src/server/features/hall-of-quotes.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  HALL_OF_QUOTES_ID,
  type HallActionRsp,
  type HallArchiveRsp,
  type HallCandidatesRsp,
  type HallCandidateView,
  type HallDayView,
  type HallFeatureReq,
  HallOfQuotesEndpoint,
  type HallOfQuotesExtras,
  type HallQuoteView,
  isHallDay,
  isHallOfQuotesExtras,
} from '../../shared/features/hall-of-quotes.ts'
import {pluralLocale} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = HALL_OF_QUOTES_ID
/** loadLocal key: answers day whose card the player hid on this device. */
const HIDDEN_KEY = 'f:hall-of-quotes:hidden'

let root: HTMLElement | null = null
let extras: HallOfQuotesExtras | null = null
/** Answers day the visible card belongs to; used to animate only a new set of quotes. */
let shownDay: number | null = null

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in as a moderator to curate the Hall of Quotes.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('hall-of-quotes: showLoginPrompt failed', err)
  }
}

function hiddenDay(): number | null {
  const v = loadLocal<unknown>(HIDDEN_KEY, null)
  return typeof v === 'number' && Number.isInteger(v) ? v : null
}

function quoteList(
  quotes: readonly HallQuoteView[],
  label: string,
): HTMLElement {
  return h(
    'ul',
    {class: 'f-hall-of-quotes-list', attrs: {'aria-label': label}},
    ...quotes.map(q =>
      h(
        'li',
        {class: 'f-hall-of-quotes-item'},
        h(
          'blockquote',
          {class: 'f-hall-of-quotes-quote'},
          h('p', {text: q.text}),
        ),
      ),
    ),
  )
}

function promptLine(prompt: string): string {
  return prompt ? `“${prompt}”` : 'the closed day’s prompt'
}

// ------------------------------------------------------------------ header card

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const x = extras
  const show =
    !!x && (x.quotes.length > 0 || x.canCurate) && hiddenDay() !== x.day
  if (!x || !show) {
    root.hidden = true
    shownDay = null
    return
  }
  const fresh = shownDay !== x.day && x.quotes.length > 0 && !reduceMotion()
  shownDay = x.day
  root.classList.toggle('f-hall-of-quotes-fresh', fresh)
  const hide = h('button', {
    class: 'btn btn-ghost f-hall-of-quotes-hide',
    text: '✕',
    attrs: {
      type: 'button',
      'aria-label': 'Hide the Hall of Quotes until tomorrow',
      title: 'Hide until tomorrow',
    },
    on: {
      click: () => {
        saveLocal(HIDDEN_KEY, x.day)
        renderCard(ctx)
        ctx.toast('Hall of Quotes hidden. Find it any time in the menu.')
      },
    },
  })
  root.append(
    h(
      'div',
      {class: 'f-hall-of-quotes-head'},
      h('h2', {
        class: 'card-title',
        text: 'Hall of Quotes',
        attrs: {id: 'f-hall-of-quotes-title'},
      }),
      hide,
    ),
  )
  if (x.quotes.length > 0) {
    root.append(
      h('p', {
        class: 'muted f-hall-of-quotes-sub',
        text: `Standout answers to ${promptLine(x.prompt)}, picked by the mods.`,
      }),
      quoteList(x.quotes, 'Featured answers'),
    )
  } else {
    root.append(
      h('p', {
        class: 'muted f-hall-of-quotes-sub',
        text: 'Mods only: no answers featured from the closed day yet. Pick up to 3 standout ones.',
      }),
    )
  }
  const actions = h('div', {class: 'row f-hall-of-quotes-actions'})
  if (x.canCurate) {
    actions.append(
      h('button', {
        class: `btn ${x.quotes.length > 0 ? 'btn-ghost' : 'btn-primary'}`,
        text: 'Curate',
        attrs: {type: 'button'},
        on: {click: () => openPanel(ctx, 'curate')},
      }),
    )
  }
  actions.append(
    h('button', {
      class: 'btn btn-ghost',
      text: 'Past quotes',
      attrs: {type: 'button'},
      on: {click: () => openPanel(ctx, 'archive')},
    }),
  )
  root.append(actions)
  root.hidden = false
}

/** Applies a moderator action's result to the header card when it is the same day. */
function applyFeatured(
  ctx: FeatureCtx,
  day: number,
  featured: HallQuoteView[],
): void {
  if (!extras || extras.day !== day) return
  extras = {...extras, quotes: featured}
  renderCard(ctx)
}

// ------------------------------------------------------------------ panel

type Tab = 'archive' | 'curate'

function announcer(): {el: HTMLElement; say(text: string): void} {
  const el = h('p', {
    class: 'f-hall-of-quotes-sr',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  return {
    el,
    say(text) {
      el.textContent = ''
      setTimeout(() => {
        el.textContent = text
      }, 60)
    },
  }
}

function dayBlock(d: HallDayView): HTMLElement {
  return h(
    'article',
    {class: 'f-hall-of-quotes-day'},
    h(
      'h3',
      {class: 'f-hall-of-quotes-day-title'},
      h('span', {class: 'f-hall-of-quotes-day-num', text: `Day ${d.day}`}),
      d.prompt
        ? h('span', {class: 'f-hall-of-quotes-day-prompt', text: d.prompt})
        : null,
    ),
    quoteList(d.quotes, `Featured answers of day ${d.day}`),
  )
}

function archiveView(ctx: FeatureCtx, say: (t: string) => void): HTMLElement {
  const wrap = h('div', {class: 'stack f-hall-of-quotes-archive'})
  const list = h('div', {class: 'stack f-hall-of-quotes-days'})
  const status = h('p', {class: 'muted', text: 'Loading past quotes…'})
  const more = h('button', {
    class: 'btn btn-ghost f-hall-of-quotes-more',
    text: 'Load older quotes',
    attrs: {type: 'button'},
  })
  more.hidden = true
  wrap.append(status, list, more)
  let offset = 0
  let loading = false
  const load = async () => {
    if (loading) return
    loading = true
    more.setAttribute('aria-disabled', 'true')
    more.textContent = 'Loading…'
    const rsp = await ctx.get<HallArchiveRsp>(
      `${HallOfQuotesEndpoint.Archive}?offset=${offset}`,
    )
    loading = false
    more.removeAttribute('aria-disabled')
    more.textContent = 'Load older quotes'
    if (!rsp.ok) {
      status.textContent = 'Couldn’t load the archive. Try again later.'
      status.hidden = false
      return
    }
    const days = Array.isArray(rsp.data.days)
      ? rsp.data.days.filter(isHallDay)
      : []
    for (const d of days) list.append(dayBlock(d))
    const firstPage = offset === 0
    offset = rsp.data.nextOffset ?? offset
    more.hidden = rsp.data.nextOffset === null
    if (firstPage && days.length === 0) {
      status.textContent =
        'No quotes yet. Each day the mods can feature a few standout answers from the day before.'
      status.hidden = false
    } else {
      status.hidden = true
      if (!firstPage)
        say(
          `Loaded ${pluralLocale(days.length, 'more day', 'more days', 'en-US')}.`,
        )
    }
  }
  more.addEventListener('click', () => void load())
  void load()
  return wrap
}

function curateView(ctx: FeatureCtx, say: (t: string) => void): HTMLElement {
  const wrap = h('div', {class: 'stack f-hall-of-quotes-curate'})
  const status = h('p', {
    class: 'muted',
    text: 'Loading the closed day’s answers…',
  })
  wrap.append(status)
  let data: HallCandidatesRsp | null = null
  let busy = false
  let filter = ''

  const featuredBox = h('div', {class: 'stack f-hall-of-quotes-featured'})
  const filterInput = h('input', {
    class: 'f-hall-of-quotes-filter',
    attrs: {
      type: 'search',
      id: 'f-hall-of-quotes-filter',
      placeholder: 'Filter answers',
      autocomplete: 'off',
      maxlength: '30',
    },
  })
  const filterRow = h(
    'div',
    {class: 'f-hall-of-quotes-filter-row'},
    h('label', {
      class: 'f-hall-of-quotes-sr',
      text: 'Filter rare answers',
      attrs: {for: 'f-hall-of-quotes-filter'},
    }),
    filterInput,
  )
  const candBox = h('ul', {
    class: 'f-hall-of-quotes-cands',
    attrs: {'aria-label': 'Rare answers you can feature'},
  })

  const act = async (
    c: {id: string; text: string},
    add: boolean,
    focusKey: string,
  ) => {
    if (busy || !data) return
    if (loggedOut(ctx)) {
      promptLogin(ctx)
      return
    }
    busy = true
    wrap.setAttribute('aria-busy', 'true')
    const body: HallFeatureReq = {day: data.day, id: c.id}
    const rsp = await ctx.post<HallActionRsp>(
      add ? HallOfQuotesEndpoint.Feature : HallOfQuotesEndpoint.Unfeature,
      body,
    )
    busy = false
    wrap.removeAttribute('aria-busy')
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      else ctx.toast(rsp.error.error)
      say(rsp.error.error)
      return
    }
    const ids = new Set(rsp.data.featured.map(q => q.id))
    data = {
      ...data,
      featured: rsp.data.featured,
      candidates: data.candidates.map(x => ({...x, featured: ids.has(x.id)})),
    }
    applyFeatured(ctx, rsp.data.day, rsp.data.featured)
    const msg = add
      ? `Featured “${c.text}”. ${rsp.data.featured.length} of ${rsp.data.max} picked.`
      : `Removed “${c.text}” from the Hall of Quotes.`
    say(msg)
    ctx.toast(add ? `Featured “${c.text}”` : `Removed “${c.text}”`)
    paint()
    wrap
      .querySelector<HTMLElement>(`[data-focus="${CSS.escape(focusKey)}"]`)
      ?.focus()
  }

  const candRow = (c: HallCandidateView, full: boolean): HTMLElement => {
    const btn = h('button', {
      class: `btn ${c.featured ? 'btn-primary' : 'btn-ghost'} f-hall-of-quotes-toggle`,
      text: c.featured ? '★ Featured' : '☆ Feature',
      attrs: {
        type: 'button',
        'aria-pressed': String(c.featured),
        'aria-label': c.featured
          ? `Unfeature “${c.text}”`
          : `Feature “${c.text}”`,
        'data-focus': `c:${c.id}`,
      },
      on: {click: () => void act(c, !c.featured, `c:${c.id}`)},
    })
    if (!c.featured && full) {
      btn.disabled = true
      btn.title = `Already ${data?.max ?? 3} featured. Unfeature one first.`
    }
    return h(
      'li',
      {class: `f-hall-of-quotes-cand${c.featured ? ' is-featured' : ''}`},
      h('span', {class: 'f-hall-of-quotes-cand-text', text: c.text}),
      h('span', {
        class: 'f-hall-of-quotes-cand-count muted',
        text: c.count === 1 ? 'unique' : `×${c.count}`,
        attrs: {title: pluralLocale(c.count, 'player', 'players', 'en-US')},
      }),
      btn,
    )
  }

  const paint = () => {
    if (!data) return
    clear(featuredBox)
    clear(candBox)
    const full = data.featured.length >= data.max
    featuredBox.append(
      h('h3', {
        class: 'f-hall-of-quotes-h3',
        text: `Featured · ${data.featured.length}/${data.max}`,
      }),
      data.featured.length === 0
        ? h('p', {class: 'muted', text: 'None yet. Pick up to 3 below.'})
        : h(
            'ul',
            {
              class: 'f-hall-of-quotes-picked',
              attrs: {'aria-label': 'Featured answers'},
            },
            ...data.featured.map(q =>
              h(
                'li',
                {class: 'f-hall-of-quotes-cand is-featured'},
                h('span', {class: 'f-hall-of-quotes-cand-text', text: q.text}),
                h('button', {
                  class: 'btn btn-ghost f-hall-of-quotes-toggle',
                  text: 'Remove',
                  attrs: {
                    type: 'button',
                    'aria-label': `Unfeature “${q.text}”`,
                    'data-focus': `f:${q.id}`,
                  },
                  on: {click: () => void act(q, false, 'filter')},
                }),
              ),
            ),
          ),
    )
    const needle = filter.trim().toLocaleLowerCase()
    const shown = needle
      ? data.candidates.filter(c => c.text.toLocaleLowerCase().includes(needle))
      : data.candidates
    if (shown.length === 0) {
      candBox.append(
        h('li', {
          class: 'muted f-hall-of-quotes-empty',
          text:
            data.candidates.length === 0
              ? 'No rare answers to feature for this day.'
              : 'No answers match the filter.',
        }),
      )
    } else {
      candBox.append(...shown.map(c => candRow(c, full)))
    }
  }

  filterInput.dataset.focus = 'filter'
  filterInput.addEventListener('input', () => {
    filter = filterInput.value
    paint()
  })

  void (async () => {
    const rsp = await ctx.get<HallCandidatesRsp>(
      HallOfQuotesEndpoint.Candidates,
    )
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      status.textContent = rsp.error.error
      return
    }
    data = {
      ...rsp.data,
      candidates: Array.isArray(rsp.data.candidates) ? rsp.data.candidates : [],
      featured: Array.isArray(rsp.data.featured) ? rsp.data.featured : [],
    }
    const more =
      data.more > 0 ? ` Showing the rarest ${data.candidates.length}.` : ''
    status.textContent = `Day ${data.day}: ${promptLine(data.prompt)} · ${pluralLocale(data.totalAnswers, 'answer', 'answers', 'en-US')}. Rare answers (1 or 2 players) that passed moderation and missed the board.${more}`
    wrap.append(featuredBox, filterRow, candBox)
    paint()
  })()
  return wrap
}

function openPanel(ctx: FeatureCtx, tab: Tab): void {
  const isMod = extras?.isMod === true
  const live = announcer()
  const body = h('div', {class: 'stack f-hall-of-quotes-panel'})
  const intro = h('p', {
    class: 'muted f-hall-of-quotes-sub',
    text: 'Standout one-of-a-kind answers, picked by the mods and shown without names.',
  })
  const pane = h('div', {
    class: 'f-hall-of-quotes-pane',
    attrs: {role: isMod ? 'tabpanel' : 'region', id: 'f-hall-of-quotes-pane'},
  })
  let current: Tab = isMod ? tab : 'archive'
  const tabs: Record<Tab, HTMLButtonElement> = {
    archive: h('button', {
      class: 'btn btn-ghost f-hall-of-quotes-tab',
      text: 'Archive',
      attrs: {type: 'button', role: 'tab', id: 'f-hall-of-quotes-tab-archive'},
    }),
    curate: h('button', {
      class: 'btn btn-ghost f-hall-of-quotes-tab',
      text: 'Curate',
      attrs: {type: 'button', role: 'tab', id: 'f-hall-of-quotes-tab-curate'},
    }),
  }
  const show = (t: Tab, focus = false) => {
    current = t
    for (const k of ['archive', 'curate'] as const) {
      const sel = k === t
      tabs[k].setAttribute('aria-selected', String(sel))
      tabs[k].tabIndex = sel ? 0 : -1
      tabs[k].classList.toggle('is-active', sel)
    }
    pane.setAttribute('aria-labelledby', `f-hall-of-quotes-tab-${t}`)
    clear(pane)
    pane.append(
      t === 'archive' ? archiveView(ctx, live.say) : curateView(ctx, live.say),
    )
    if (focus) tabs[t].focus()
  }
  if (isMod) {
    const list = h(
      'div',
      {
        class: 'f-hall-of-quotes-tabs',
        attrs: {role: 'tablist', 'aria-label': 'Hall of Quotes'},
      },
      tabs.archive,
      tabs.curate,
    )
    for (const k of ['archive', 'curate'] as const) {
      tabs[k].setAttribute('aria-controls', 'f-hall-of-quotes-pane')
      tabs[k].addEventListener('click', () => {
        if (current !== k) show(k)
      })
    }
    list.addEventListener('keydown', ev => {
      if (
        ev.key !== 'ArrowLeft' &&
        ev.key !== 'ArrowRight' &&
        ev.key !== 'Home' &&
        ev.key !== 'End'
      )
        return
      ev.preventDefault()
      const next: Tab =
        ev.key === 'Home'
          ? 'archive'
          : ev.key === 'End'
            ? 'curate'
            : current === 'archive'
              ? 'curate'
              : 'archive'
      show(next, true)
    })
    body.append(intro, list, pane, live.el)
    show(current)
  } else {
    body.append(intro, pane, live.el)
    pane.append(archiveView(ctx, live.say))
  }
  ctx.openModal('Hall of Quotes', body, {wide: true})
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'community',
  icon: '🏛️',
  label: 'Hall of Quotes',
  description: 'Standout answers picked by mods',
  badge: () =>
    extras?.isMod && extras.canCurate && extras.quotes.length === 0
      ? '!'
      : null,
  open(ctx) {
    openPanel(ctx, extras?.canCurate ? 'curate' : 'archive')
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-hall-of-quotes-card',
      attrs: {'aria-labelledby': 'f-hall-of-quotes-title'},
    })
    root.hidden = true
    ctx.slots.header.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isHallOfQuotesExtras(v) ? v : null
    renderCard(ctx)
  },
})

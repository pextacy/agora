// Feature "board-rating": a card under the results ("How was this board?") with a 1-5 star
// radio group (changeable) and the community average + count, plus a mod-only hub panel with
// per-day averages for the last 14 days. Server: src/server/features/board-rating.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  type BoardRatingDay,
  BoardRatingEndpoint,
  type BoardRatingExtras,
  type BoardRatingRateReq,
  type BoardRatingRateRsp,
  type BoardRatingSummaryRsp,
  RATING_MAX,
  RATING_MIN,
  RATING_SUMMARY_DAYS,
  type RatingAggregate,
} from '../../shared/features/board-rating.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'board-rating'
const STAR_WORDS = ['', 'Poor', 'Meh', 'Okay', 'Good', 'Great'] as const

let root: HTMLElement | null = null
let extras: BoardRatingExtras | null = null
/** Mod flag from the latest state (finish/rate responses do not carry it). */
let knownMod = false
let busy = false
/** Star value just chosen: it pops once on the next render. */
let fresh: number | null = null
/** Star the pointer hovers (preview), or null. */
let hover: number | null = null

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to rate the board.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('board-rating: showLoginPrompt failed', err)
  }
}

function averageText(a: RatingAggregate): string {
  if (a.count === 0 || a.average === null) return 'No ratings yet'
  return `${a.average.toFixed(1)} out of 5 · ${plural(a.count, 'rating', 'ratings')}`
}

function isExtras(v: unknown): v is BoardRatingExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as BoardRatingExtras
  return (
    typeof x.day === 'number' &&
    typeof x.count === 'number' &&
    Array.isArray(x.distribution) &&
    x.distribution.length === 5 &&
    (x.mine === null || typeof x.mine === 'number') &&
    typeof x.canRate === 'boolean'
  )
}

// ------------------------------------------------------------------ rating

async function rate(ctx: FeatureCtx, stars: number): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  if (!extras?.canRate) {
    ctx.toast('Ratings for this board are closed.')
    return
  }
  if (extras.mine === stars) return
  const prev = extras
  busy = true
  // Optimistic: show the chosen stars straight away; the server answer replaces it.
  extras = {...extras, mine: stars}
  fresh = stars
  render(ctx)
  const body: BoardRatingRateReq = {stars}
  const rsp = await ctx.post<BoardRatingRateRsp>(BoardRatingEndpoint.Rate, body)
  busy = false
  if (!rsp.ok) {
    extras = prev
    fresh = null
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    render(ctx)
    return
  }
  extras = {...rsp.data.extras, isMod: knownMod}
  render(ctx)
  fresh = null
  const changed = prev.mine !== null
  announce(
    `${changed ? 'Rating changed to' : 'You rated this board'} ${plural(stars, 'star', 'stars')}. Community average ${averageText(extras)}.`,
  )
  ctx.toast(changed ? 'Rating updated.' : 'Thanks for rating.')
}

function starButton(
  ctx: FeatureCtx,
  x: BoardRatingExtras,
  n: number,
  shown: number,
): HTMLButtonElement {
  const checked = x.mine === n
  // Roving tabindex: the checked star (or the first) is the only tab stop.
  const tabStop = x.mine === null ? n === RATING_MIN : checked
  const b = h('button', {
    class: `f-board-rating-star${n <= shown ? ' is-on' : ''}${n === fresh && !reduceMotion() ? ' f-board-rating-pop' : ''}`,
    text: n <= shown ? '★' : '☆',
    attrs: {
      type: 'button',
      role: 'radio',
      'aria-checked': String(checked),
      'aria-label': `${plural(n, 'star', 'stars')}, ${STAR_WORDS[n] ?? ''}`,
      tabindex: tabStop ? '0' : '-1',
      'data-star': String(n),
      ...(busy || !x.canRate ? {'aria-disabled': 'true'} : {}),
    },
    on: {
      click: () => void rate(ctx, n),
      mouseenter: () => {
        if (!x.canRate || busy) return
        hover = n
        paintPreview()
      },
      mouseleave: () => {
        hover = null
        paintPreview()
      },
    },
  })
  return b
}

/** Repaints the star glyphs for the hover preview without rebuilding (keeps focus/hover). */
function paintPreview(): void {
  if (!root || !extras) return
  const shown = hover ?? extras.mine ?? 0
  for (const b of root.querySelectorAll<HTMLButtonElement>(
    '.f-board-rating-star',
  )) {
    const n = Number(b.dataset.star)
    const on = n <= shown
    b.classList.toggle('is-on', on)
    b.textContent = on ? '★' : '☆'
  }
  const word = root.querySelector('.f-board-rating-word')
  if (word) word.textContent = STAR_WORDS[shown] ?? ''
}

function starGroup(ctx: FeatureCtx, x: BoardRatingExtras): HTMLElement {
  const shown = x.mine ?? 0
  const group = h(
    'div',
    {
      class: 'f-board-rating-stars',
      attrs: {
        role: 'radiogroup',
        'aria-labelledby': 'f-board-rating-q',
        ...(x.canRate ? {} : {'aria-disabled': 'true'}),
      },
    },
    ...Array.from({length: RATING_MAX - RATING_MIN + 1}, (_, i) =>
      starButton(ctx, x, i + RATING_MIN, shown),
    ),
  )
  group.addEventListener('keydown', ev => {
    const target = ev.target
    if (!(target instanceof HTMLButtonElement)) return
    const cur = Number(target.dataset.star)
    if (/^[1-5]$/.test(ev.key)) {
      // Digit shortcut: rate straight away.
      ev.preventDefault()
      const n = Number(ev.key)
      void rate(ctx, n).then(() => focusStar(n))
      return
    }
    let next: number | null = null
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') next = cur + 1
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') next = cur - 1
    else if (ev.key === 'Home') next = RATING_MIN
    else if (ev.key === 'End') next = RATING_MAX
    if (next === null) return
    ev.preventDefault()
    if (next > RATING_MAX) next = RATING_MIN
    if (next < RATING_MIN) next = RATING_MAX
    // Arrows only move focus (and preview); Enter/Space or a tap saves, so browsing the
    // stars does not send a request per key press.
    focusStar(next)
    if (x.canRate && !busy) {
      hover = next
      paintPreview()
    }
  })
  group.addEventListener('focusout', ev => {
    if (ev.relatedTarget instanceof Node && group.contains(ev.relatedTarget))
      return
    hover = null
    paintPreview()
  })
  return group
}

function focusStar(n: number): void {
  if (!root) return
  for (const b of root.querySelectorAll<HTMLButtonElement>(
    '.f-board-rating-star',
  )) {
    b.tabIndex = Number(b.dataset.star) === n ? 0 : -1
  }
  root
    .querySelector<HTMLButtonElement>(`.f-board-rating-star[data-star="${n}"]`)
    ?.focus()
}

function distributionBars(a: RatingAggregate): HTMLElement | null {
  if (a.count === 0) return null
  const max = Math.max(...a.distribution, 1)
  return h(
    'ol',
    {
      class: 'f-board-rating-dist',
      attrs: {'aria-label': 'Ratings by stars'},
    },
    ...[...a.distribution]
      .map((n, i) => ({n, stars: i + 1}))
      .reverse()
      .map(({n, stars}) =>
        h(
          'li',
          {
            class: 'f-board-rating-dist-row',
            attrs: {
              'aria-label': `${plural(stars, 'star', 'stars')}: ${plural(n, 'rating', 'ratings')}`,
            },
          },
          h('span', {
            class: 'f-board-rating-dist-label muted',
            text: `${stars}★`,
            attrs: {'aria-hidden': 'true'},
          }),
          h(
            'span',
            {
              class: 'f-board-rating-dist-track',
              attrs: {'aria-hidden': 'true'},
            },
            h('span', {
              class: 'f-board-rating-dist-fill',
              attrs: {style: `width:${Math.round((n / max) * 100)}%`},
            }),
          ),
          h('span', {
            class: 'f-board-rating-dist-n muted',
            text: String(n),
            attrs: {'aria-hidden': 'true'},
          }),
        ),
      ),
  )
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const focused =
    active instanceof HTMLElement && root.contains(active)
      ? (active.dataset.star ?? null)
      : null
  clear(root)
  const s = ctx.state()
  const x = extras
  const over = !!s?.guess && s.guess.status !== 'playing'
  if (!s || !x || !over || x.day !== s.day) {
    root.hidden = true
    return
  }
  hover = null
  const mine = x.mine
  const help = !x.canRate
    ? mine === null
      ? 'Ratings for this board are closed.'
      : 'Ratings for this board are closed; your rating is kept.'
    : mine === null
      ? 'Was it fair? Was it fun? Tap a star.'
      : 'Thanks. Tap another star to change your rating.'
  root.append(
    h(
      'div',
      {class: 'f-board-rating-head'},
      h('h2', {
        class: 'card-title',
        text: 'How was this board?',
        attrs: {id: 'f-board-rating-q'},
      }),
      h('span', {
        class: 'badge f-board-rating-avg',
        text: averageText(x),
        attrs: {'aria-live': 'polite'},
      }),
    ),
    h(
      'div',
      {class: 'f-board-rating-row'},
      starGroup(ctx, x),
      h('span', {
        class: 'f-board-rating-word muted',
        text: mine === null ? '' : (STAR_WORDS[mine] ?? ''),
        attrs: {'aria-hidden': 'true'},
      }),
    ),
    h('p', {class: 'muted f-board-rating-help', text: help}),
    distributionBars(x) ?? '',
  )
  root.hidden = false
  if (focused !== null) focusStar(Number(focused))
}

// ------------------------------------------------------------------ mod panel

function dayRow(d: BoardRatingDay, current: number): HTMLElement {
  const when =
    d.day === current
      ? 'Today'
      : d.day === current - 1
        ? 'Yesterday'
        : `Day ${d.day}`
  const pct =
    d.average === null
      ? 0
      : Math.round(((d.average - RATING_MIN) / (RATING_MAX - RATING_MIN)) * 100)
  return h(
    'li',
    {
      class: 'f-board-rating-mod-row',
      attrs: {
        'aria-label': `${when}: ${d.prompt || 'unknown prompt'}. ${averageText(d)}`,
      },
    },
    h(
      'div',
      {class: 'f-board-rating-mod-top', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-board-rating-mod-day', text: when}),
      h('span', {
        class: 'f-board-rating-mod-avg',
        text:
          d.average === null
            ? 'No ratings'
            : `${d.average.toFixed(2)} out of 5`,
      }),
      h('span', {
        class: 'f-board-rating-mod-n muted',
        text: plural(d.count, 'rating', 'ratings'),
      }),
    ),
    h(
      'div',
      {
        class: 'f-board-rating-mod-prompt muted',
        attrs: {'aria-hidden': 'true'},
      },
      d.prompt || '(no prompt)',
      d.seeded
        ? h('span', {class: 'badge badge-seeded', text: 'seeded'})
        : null,
    ),
    h(
      'span',
      {class: 'f-board-rating-dist-track', attrs: {'aria-hidden': 'true'}},
      h('span', {
        class: 'f-board-rating-dist-fill',
        attrs: {style: `width:${pct}%`},
      }),
    ),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const body = h(
    'div',
    {class: 'stack f-board-rating-mod', attrs: {'aria-busy': 'true'}},
    h('p', {class: 'muted', text: 'Loading ratings…', attrs: {role: 'status'}}),
  )
  ctx.openModal('Board ratings', body, {wide: true})
  const rsp = await ctx.get<BoardRatingSummaryRsp>(BoardRatingEndpoint.Summary)
  clear(body)
  body.setAttribute('aria-busy', 'false')
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    body.append(
      h('p', {class: 'muted', text: rsp.error.error, attrs: {role: 'alert'}}),
    )
    return
  }
  const data = rsp.data
  body.append(
    h('p', {
      class: 'muted',
      text: `How players rated each board (1 to 5 stars) over the last ${RATING_SUMMARY_DAYS} days. Only moderators see this.`,
    }),
    h(
      'p',
      {class: 'f-board-rating-mod-overall'},
      h('strong', {text: 'Overall: '}),
      averageText(data.overall),
    ),
  )
  if (data.days.length === 0) {
    body.append(h('p', {class: 'muted', text: 'No boards yet.'}))
    return
  }
  body.append(
    h(
      'ol',
      {
        class: 'f-board-rating-mod-list',
        attrs: {'aria-label': 'Ratings per day, newest first'},
      },
      ...data.days.map(d => dayRow(d, data.currentDay)),
    ),
  )
}

registerHubItem({
  id: ID,
  category: 'community',
  icon: '',
  label: 'Board ratings',
  description: 'Mods: how fair/fun boards felt',
  visible: ctx => {
    const x = ctx.extras<unknown>(ID)
    return knownMod || (isExtras(x) && x.isMod === true)
  },
  open: ctx => void openPanel(ctx),
})

// ------------------------------------------------------------------ lifecycle

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-board-rating',
      attrs: {'aria-label': 'Rate this board'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    knownMod = extras?.isMod === true
    if (!busy) render(ctx)
  },
  onFinish(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) extras = {...v, isMod: knownMod}
    render(ctx)
  },
})

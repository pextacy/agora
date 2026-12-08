// Feature "first-finders": a "First to find" card under the results (who found each answer
// first and how long after the board opened), a toast when you are the first to find a tile,
// and a "✦ More" hub entry opening the same list in a modal (refreshed from the server).
// Server: src/server/features/first-finders.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  type FirstFindersCard,
  type FirstFindersCardRsp,
  FirstFindersEndpoint,
  type FirstFindersExtras,
  type FirstFinderTile,
  formatElapsed,
  speakElapsed,
} from '../../shared/features/first-finders.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'first-finders'

let root: HTMLElement | null = null
let card: FirstFindersCard | null = null
/** Post day the cached card belongs to. */
let cardDay: number | null = null
let loading = false
/** Rank just claimed by this player, highlighted once in the next render. */
let freshRank: number | null = null

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see who found each answer first.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('first-finders: showLoginPrompt failed', err)
  }
}

function rowSpeech(t: FirstFinderTile): string {
  const who = !t.found
    ? 'nobody has found it yet'
    : t.you
      ? `you found it first, ${speakElapsed(t.elapsedMs)} after the board opened`
      : `first found by ${t.finder ? `u/${t.finder}` : 'a player'}, ${speakElapsed(t.elapsedMs)} after the board opened`
  return `#${t.rank} ${t.label}: ${who}.`
}

function row(t: FirstFinderTile): HTMLElement {
  const fresh = t.you && t.rank === freshRank && !reduceMotion()
  const who = !t.found
    ? h('span', {class: 'f-first-finders-who muted', text: 'Nobody yet'})
    : h(
        'span',
        {class: 'f-first-finders-who'},
        t.you
          ? h('strong', {class: 'f-first-finders-you', text: 'You'})
          : t.finder
            ? `u/${t.finder}`
            : 'a player',
      )
  return h(
    'li',
    {
      class: `f-first-finders-row${t.you ? ' is-you' : ''}${t.found ? '' : ' is-open'}${fresh ? ' f-first-finders-fresh' : ''}`,
      attrs: {'aria-label': rowSpeech(t)},
    },
    h('span', {
      class: 'f-first-finders-rank',
      text: `#${t.rank}`,
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'span',
      {class: 'f-first-finders-main', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-first-finders-label', text: t.label}),
      who,
    ),
    h('span', {
      class: 'f-first-finders-time muted',
      text:
        t.found && formatElapsed(t.elapsedMs)
          ? `+${formatElapsed(t.elapsedMs)}`
          : '',
      attrs: {
        'aria-hidden': 'true',
        ...(t.found ? {title: 'Time after the board opened'} : {}),
      },
    }),
  )
}

function list(c: FirstFindersCard): HTMLElement {
  return h(
    'ol',
    {class: 'f-first-finders-list', attrs: {'aria-label': 'First to find'}},
    ...c.tiles.map(row),
  )
}

function summary(c: FirstFindersCard): string {
  const found = c.tiles.filter(t => t.found).length
  const base = `${found} of ${c.tiles.length} answers claimed.`
  if (c.yourFirsts === 0) return base
  return `${base} You were first on ${c.yourFirsts}.`
}

async function reload(ctx: FeatureCtx): Promise<FirstFindersCard | null> {
  const rsp = await ctx.get<FirstFindersCardRsp>(FirstFindersEndpoint.Card)
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    return null
  }
  card = rsp.data.card
  cardDay = ctx.state()?.day ?? null
  return card
}

async function refreshCard(ctx: FeatureCtx): Promise<void> {
  if (loading) return
  loading = true
  render(ctx)
  const c = await reload(ctx)
  loading = false
  render(ctx)
  if (c) announce(`First to find updated. ${summary(c)}`)
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  const hadFocus = root.contains(document.activeElement)
  clear(root)
  const s = ctx.state()
  const c = card
  if (!s || !c || cardDay !== s.day || c.tiles.length === 0) {
    root.hidden = true
    return
  }
  const badge =
    c.yourFirsts > 0
      ? h('span', {
          class: 'badge f-first-finders-badge',
          text: c.yourFirsts === 1 ? '1 first' : `${c.yourFirsts} firsts`,
          attrs: {
            title: `You were first to find ${c.yourFirsts}`,
            'aria-label': `You were first to find ${c.yourFirsts}`,
          },
        })
      : null
  const btn = h('button', {
    class: 'btn btn-ghost f-first-finders-refresh',
    text: loading ? 'Refreshing…' : 'Refresh',
    attrs: {
      type: 'button',
      'aria-label': 'Refresh first finders',
      ...(loading ? {'aria-disabled': 'true'} : {}),
    },
    on: {click: () => void refreshCard(ctx)},
  })
  root.append(
    h(
      'div',
      {class: 'f-first-finders-head'},
      h('h2', {class: 'card-title', text: 'First to find'}),
      badge,
    ),
    h('p', {
      class: 'muted f-first-finders-help',
      text: `${summary(c)} Times are after the board opened.`,
    }),
    list(c),
    h('div', {class: 'row f-first-finders-actions'}, btn),
  )
  root.hidden = false
  if (hadFocus) btn.focus()
}

function isCard(v: unknown): v is FirstFindersCard {
  return (
    !!v &&
    typeof v === 'object' &&
    Array.isArray((v as FirstFindersCard).tiles) &&
    typeof (v as FirstFindersCard).yourFirsts === 'number'
  )
}

function isExtras(v: unknown): v is FirstFindersExtras {
  return !!v && typeof v === 'object' && 'card' in v && 'firstNow' in v
}

async function openModal(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s || s.username === null) {
    promptLogin(ctx)
    return
  }
  if (!s.guess || s.guess.status === 'playing') {
    ctx.toast('Finish this board to see who found each answer first.')
    return
  }
  const c = await reload(ctx)
  render(ctx)
  if (!c) return
  const body = h(
    'div',
    {class: 'stack f-first-finders-modal'},
    h('p', {
      class: 'muted f-first-finders-help',
      text: `${summary(c)} Times are after the board opened.`,
    }),
    list(c),
  )
  ctx.openModal('First to find', body)
}

registerHubItem({
  id: ID,
  category: 'stats',
  icon: '',
  label: 'First finders',
  description: 'Who found each answer first',
  visible: ctx => (ctx.state()?.guess?.tiles.length ?? 0) > 0,
  badge: () => (card && card.yourFirsts > 0 ? String(card.yourFirsts) : null),
  open: ctx => void openModal(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-first-finders',
      attrs: {'aria-label': 'First to find each answer'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    const c = isExtras(v) && isCard(v.card) ? v.card : null
    if (c) {
      card = c
      cardDay = state.day
    } else if (cardDay !== state.day || state.guess?.status === 'playing') {
      card = null
      cardDay = null
    }
    render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    const v = rsp.extras?.[ID]
    if (!isExtras(v)) return
    if (v.firstNow) {
      freshRank = v.firstNow.rank
      ctx.toast(`You’re the first to find “${v.firstNow.label}”.`)
      announce(`You are the first player to find ${v.firstNow.label}.`)
    }
    if (isCard(v.card)) {
      card = v.card
      cardDay = ctx.state()?.day ?? null
      render(ctx)
      freshRank = null
    }
  },
})

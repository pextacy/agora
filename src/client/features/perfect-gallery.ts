// Feature "perfect-gallery": a "✦ More" hub panel listing every board the player perfected
// (prompt, date, strikes, score), and a toast when a finish adds one. Server:
// src/server/features/perfect-gallery.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  type GalleryEntry,
  galleryDate,
  isGalleryEntry,
  PerfectGalleryEndpoint,
  type PerfectGalleryRsp,
  strikesText,
} from '../../shared/features/perfect-gallery.ts'
import {plural} from '../../shared/util.ts'
import {h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'perfect-gallery'

let count: number | null = null
/** Day of the entry added by the last finish, highlighted once. */
let freshDay: number | null = null

function card(e: GalleryEntry): HTMLElement {
  const date = galleryDate(e.at)
  const strikes = strikesText(e.strikes)
  return h(
    'li',
    {
      class: `f-perfect-gallery-item${e.strikes === 0 ? ' is-flawless' : ''}${e.day === freshDay ? ' is-fresh' : ''}`,
      attrs: {
        'aria-label': `${e.prompt}. Perfected on ${date}, day ${e.day}. ${strikes}. Score ${e.score}.${e.seeded ? ' Seeded board.' : ''}`,
      },
    },
    h(
      'div',
      {class: 'f-perfect-gallery-top', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-perfect-gallery-day', text: `Day ${e.day}`}),
      h('span', {class: 'muted f-perfect-gallery-date', text: date}),
    ),
    h('p', {
      class: 'f-perfect-gallery-prompt',
      text: `“${e.prompt}”`,
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'div',
      {class: 'f-perfect-gallery-meta', attrs: {'aria-hidden': 'true'}},
      h('span', {
        class: 'f-perfect-gallery-strikes',
        text: e.strikes === 0 ? `💎 ${strikes}` : strikes,
      }),
      h('span', {text: `${e.tiles}/${e.tiles} found`}),
      h('span', {text: `${e.score} pts`}),
      e.seeded ? h('span', {class: 'muted', text: 'Seeded'}) : null,
    ),
  )
}

function panel(rsp: PerfectGalleryRsp): HTMLElement {
  if (rsp.entries.length === 0) {
    return h(
      'div',
      {class: 'stack f-perfect-gallery'},
      h('p', {
        class: 'f-perfect-gallery-empty',
        text: 'No perfect boards yet. Find every answer on a board and it lands here.',
      }),
    )
  }
  return h(
    'div',
    {class: 'stack f-perfect-gallery'},
    h('p', {
      class: 'f-perfect-gallery-summary',
      text: `${plural(rsp.entries.length, 'perfect board', 'perfect boards')}. ${rsp.flawless} without a strike.`,
    }),
    h(
      'ol',
      {
        class: 'f-perfect-gallery-list',
        attrs: {'aria-label': 'Perfect boards'},
      },
      ...rsp.entries.map(card),
    ),
  )
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (ctx.state()?.username === null) {
    ctx.toast('Log in to see your perfect boards.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('perfect-gallery: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<PerfectGalleryRsp>(PerfectGalleryEndpoint.List)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  count = rsp.data.entries.length
  ctx.openModal('🖼️ Perfect gallery', panel(rsp.data), {wide: true})
  freshDay = null
}

registerHubItem({
  id: ID,
  icon: '🖼️',
  label: 'Perfect gallery',
  category: 'progress',
  description: 'Every board you cleared',
  badge: () => (count && count > 0 ? String(count) : null),
  open: ctx => void open(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const v = ctx.extras<{count?: unknown}>(ID)
    count = typeof v?.count === 'number' ? v.count : null
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID] as {count?: unknown; added?: unknown} | undefined
    if (!v || typeof v.count !== 'number' || !isGalleryEntry(v.added)) return
    count = v.count
    freshDay = v.added.day
    ctx.toast('🖼️ Added to your perfect gallery.')
  },
})

// Feature "results-tidy": keeps the results area readable. Around thirty features can add a card
// under the results card; after a game only the score-relevant ones (and the first-wave cards)
// stay in view, and every other card is moved into one collapsed "More stats" disclosure at the
// end of the slot. Cards keep working where they are (they stay connected to the document), and
// the disclosure hides itself while none of its cards has anything to show.
import {h} from '../dom.ts'
import {registerFeature} from './registry.ts'

/** Cards that always stay in view (results-relevant or from the first wave of features). */
export const PRIMARY_RESULT_CARDS: readonly string[] = [
  'hard-mode',
  'insights',
  'near-miss',
  'flair',
  'reddit-comments',
  'reports',
  'combo',
  'mystery-tile',
  'bonus-round',
]

/**
 * Feature ids whose cards go into "More stats", in display order. Ids are matched against the
 * card's root class names (f-<id> or f-<id>-...); the longest matching id wins.
 */
export const SECONDARY_RESULT_CARDS: readonly string[] = [
  'xp-levels',
  'titles',
  'board-rating',
  'score-distribution',
  'tile-find-rates',
  'first-finders',
  'popular-misses',
  'word-cloud',
  'tile-reactions',
  'ghost-replay',
  'speedrun',
  'friends',
  'duels',
  'seasons',
  'category-mastery',
  'drachma-shop',
  'bookmarks',
  'share-image',
  'reminders',
  'author-impact',
  'crowd-favourites',
  'personal-bests',
  'first-guess',
  'on-this-day',
  'reveal-recap',
  'shout-outs',
  'weekly-goal',
  'tile-breakdown',
]

/** The feature id a results card belongs to, from its class list (null if unknown). */
export function resultCardFeature(classes: Iterable<string>): string | null {
  const known = [...PRIMARY_RESULT_CARDS, ...SECONDARY_RESULT_CARDS]
  let best: string | null = null
  for (const cls of classes) {
    for (const id of known) {
      if (cls !== `f-${id}` && !cls.startsWith(`f-${id}-`)) continue
      if (!best || id.length > best.length) best = id
    }
  }
  return best
}

export const isSecondaryResultCard = (classes: Iterable<string>): boolean => {
  const id = resultCardFeature(classes)
  return id !== null && SECONDARY_RESULT_CARDS.includes(id)
}

const rank = (el: Element): number =>
  SECONDARY_RESULT_CARDS.indexOf(resultCardFeature(el.classList) ?? '')

const shows = (el: Element): boolean =>
  !(el as HTMLElement).hidden && el.childElementCount > 0

let mounted = false
registerFeature({
  id: 'results-tidy',
  mount(ctx) {
    if (mounted || typeof MutationObserver === 'undefined') return
    mounted = true
    const slot = ctx.slots.resultsExtra
    const count = h('span', {class: 'f-results-tidy-count muted'})
    const summary = h(
      'summary',
      {class: 'f-results-tidy-summary'},
      h('span', {text: 'More stats'}),
      count,
    )
    const body = h('div', {class: 'f-results-tidy-body stack'})
    const box = h('details', {class: 'card f-results-tidy'}, summary, body)
    box.hidden = true

    const refresh = () => {
      const n = [...body.children].filter(shows).length
      box.hidden = n === 0
      count.textContent = n > 0 ? ` (${n})` : ''
    }
    const insert = (el: Element) => {
      const r = rank(el)
      const after = [...body.children].find(c => rank(c) > r)
      if (after) body.insertBefore(el, after)
      else body.append(el)
    }
    const tidy = () => {
      let moved = false
      for (const el of [...slot.children]) {
        if (el === box || !isSecondaryResultCard(el.classList)) continue
        insert(el)
        moved = true
      }
      // Keep the disclosure after every card that stays in view.
      if (slot.lastElementChild !== box) slot.append(box)
      if (moved) refresh()
    }
    new MutationObserver(tidy).observe(slot, {childList: true})
    new MutationObserver(refresh).observe(body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden'],
    })
    tidy()
    refresh()
  },
})

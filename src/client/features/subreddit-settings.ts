// Feature "subreddit-settings" (#41): tells players which house rules this community uses.
// - Header slot: a "House rules" chip, only when a mod changed a rule from the app defaults.
// - Tapping it opens a modal listing every rule, its value here and the default.
// (#42, the upcoming-questions manager, is a subreddit menu form: no client UI.)
import {
  HouseRuleLabel,
  type HouseRuleName,
  type HouseRules,
  SUBREDDIT_SETTINGS_ID,
  type SubredditSettingsExtras,
} from '../../shared/features/subreddit-settings.ts'
import {plural} from '../../shared/util.ts'
import {setMinAnswersForRealBoard} from '../board.ts'
import {h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = SUBREDDIT_SETTINGS_ID

const order: HouseRuleName[] = [
  'strikes',
  'boardSize',
  'minAnswersForRealBoard',
  'minClusterCount',
]

let chip: HTMLButtonElement | null = null
let chipText: HTMLElement | null = null

/** Short player-facing phrase for a rule value (chip text). */
function phrase(name: HouseRuleName, v: number): string {
  switch (name) {
    case 'strikes':
      return plural(v, 'strike', 'strikes')
    case 'boardSize':
      return `${v}-tile boards`
    case 'minAnswersForRealBoard':
      return `${v}+ answers for a real board`
    case 'minClusterCount':
      return v === 1 ? 'every answer can be a tile' : `tiles need ${v}+ answers`
  }
}

/** Longer explanation for the modal. */
function explain(name: HouseRuleName, v: number): string {
  switch (name) {
    case 'strikes':
      return `You can make ${plural(v, 'wrong guess', 'wrong guesses')} before a game ends. Games already started keep the rules they began with.`
    case 'boardSize':
      return `Each board shows the top ${v} answers. A day with fewer answer groups shows fewer tiles.`
    case 'minAnswersForRealBoard':
      return `A day needs at least ${plural(v, 'answer', 'answers')} to build a board from your community’s answers. Quieter days get a seeded board, always labelled as seeded.`
    case 'minClusterCount':
      return v === 1
        ? 'Any answer can become a tile, even if only one person gave it.'
        : `An answer only becomes a tile when at least ${v} people gave it.`
  }
}

function chipLabel(e: SubredditSettingsExtras): string {
  // Strikes and board size matter most to players; list them first.
  const shown = order.filter(n => e.custom.includes(n)).slice(0, 2)
  return shown.map(n => phrase(n, e.rules[n])).join(' · ')
}

function ruleRow(
  name: HouseRuleName,
  rules: HouseRules,
  defaults: HouseRules,
): HTMLElement {
  const v = rules[name]
  const d = defaults[name]
  const changed = v !== d
  return h(
    'li',
    {class: `f-subreddit-settings-rule${changed ? ' is-custom' : ''}`},
    h(
      'div',
      {class: 'f-subreddit-settings-rule-head'},
      h('span', {
        class: 'f-subreddit-settings-rule-name',
        text: HouseRuleLabel[name],
      }),
      h('span', {class: 'f-subreddit-settings-rule-value', text: String(v)}),
    ),
    h('p', {class: 'f-subreddit-settings-rule-text', text: explain(name, v)}),
    h('p', {
      class: 'f-subreddit-settings-rule-meta muted',
      text: changed ? `Set by this community’s mods · default ${d}` : 'Default',
    }),
  )
}

function openRules(ctx: FeatureCtx): void {
  const e = ctx.extras<SubredditSettingsExtras>(ID)
  if (!e) return
  const body = h(
    'div',
    {class: 'f-subreddit-settings-modal stack'},
    h('p', {
      class: 'muted',
      text:
        e.custom.length > 0
          ? 'This community’s moderators adjusted how Agora plays here.'
          : 'This community plays with the standard Agora rules.',
    }),
    h(
      'ul',
      {class: 'f-subreddit-settings-rules'},
      ...order.map(n => ruleRow(n, e.rules, e.defaults)),
    ),
  )
  ctx.openModal('House rules', body)
}

function render(ctx: FeatureCtx): void {
  if (!chip || !chipText) return
  const e = ctx.extras<SubredditSettingsExtras>(ID)
  const custom = !!e && Array.isArray(e.custom) && e.custom.length > 0
  chip.hidden = !custom
  if (!custom || !e) return
  const label = chipLabel(e)
  chipText.textContent = label
  chip.setAttribute('aria-label', `House rules: ${label}. Show all rules.`)
}

registerFeature({
  id: ID,
  mount(ctx) {
    chipText = h('span', {class: 'f-subreddit-settings-chip-text'})
    chip = h(
      'button',
      {
        class: 'f-subreddit-settings-chip',
        attrs: {type: 'button'},
        on: {click: () => openRules(ctx)},
      },
      h('span', {
        class: 'f-subreddit-settings-chip-kicker',
        text: 'House rules',
      }),
      chipText,
    )
    chip.hidden = true
    ctx.slots.header.append(chip)
    render(ctx)
  },
  onState(_state, ctx) {
    const x = ctx.extras<SubredditSettingsExtras>(ID)
    setMinAnswersForRealBoard(x?.rules.minAnswersForRealBoard ?? null)
    render(ctx)
  },
})

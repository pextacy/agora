// Feature "category-mastery": hub panel "Theme mastery" with one bar per theme (average score and
// games played), the player's strongest and weakest theme, and a small results card after a game
// on a themed board ("Food mastery: avg 42 over 5 games"). Server: src/server/features/category-mastery.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  CATEGORY_MASTERY_ID,
  CategoryMasteryEndpoint,
  type MasteryCategoryRef,
  type MasteryCategoryStat,
  type MasteryFinishExtras,
  type MasteryResetRsp,
  type MasteryStateExtras,
  type MasterySummaryRsp,
  masteryTierLabel,
} from '../../shared/features/category-mastery.ts'
import {clear, h, prefersReducedMotion} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = CATEGORY_MASTERY_ID

// ------------------------------------------------------------------ guards

function isRef(v: unknown): v is MasteryCategoryRef {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<MasteryCategoryRef>
  return (
    typeof x.id === 'string' &&
    typeof x.label === 'string' &&
    typeof x.emoji === 'string'
  )
}

function isStat(v: unknown): v is MasteryCategoryStat {
  if (!isRef(v)) return false
  const x = v as Partial<MasteryCategoryStat>
  return (
    typeof x.games === 'number' &&
    typeof x.average === 'number' &&
    typeof x.best === 'number' &&
    typeof x.wins === 'number' &&
    typeof x.tier === 'string'
  )
}

function isStateExtras(v: unknown): v is MasteryStateExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<MasteryStateExtras>
  return (
    (x.category === null || isRef(x.category)) &&
    (x.stat === null || isStat(x.stat))
  )
}

function isFinishExtras(v: unknown): v is MasteryFinishExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<MasteryFinishExtras>
  return (
    isRef(x.category) &&
    isStat(x.stat) &&
    typeof x.score === 'number' &&
    typeof x.newBest === 'boolean' &&
    (x.previousAverage === null || typeof x.previousAverage === 'number')
  )
}

function isSummary(v: unknown): v is MasterySummaryRsp {
  if (!v || typeof v !== 'object') return false
  const x = v as Partial<MasterySummaryRsp>
  return (
    Array.isArray(x.categories) &&
    x.categories.every(isStat) &&
    (x.strongest === null || isStat(x.strongest)) &&
    (x.weakest === null || isStat(x.weakest)) &&
    typeof x.totalGames === 'number' &&
    typeof x.minGames === 'number' &&
    (x.current === null || isRef(x.current))
  )
}

// ------------------------------------------------------------------ text helpers

const gamesText = (n: number) => `${n} ${n === 1 ? 'game' : 'games'}`
const fmt = (n: number) =>
  Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '')
/** Bar width (percent of a 100-point score), at least a sliver for played themes. */
const barPct = (s: MasteryCategoryStat) =>
  s.games === 0 ? 0 : Math.max(3, Math.min(100, s.average))

function statLine(s: MasteryCategoryStat): string {
  if (s.games === 0) return 'Not played yet'
  return `avg ${fmt(s.average)} · ${gamesText(s.games)} · best ${s.best}`
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see your theme mastery.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('category-mastery: showLoginPrompt failed', err)
  }
}

// ------------------------------------------------------------------ hub panel

function highlight(
  kind: 'strongest' | 'weakest',
  s: MasteryCategoryStat | null,
): HTMLElement {
  const title = kind === 'strongest' ? 'Strongest' : 'Weakest'
  return h(
    'div',
    {class: `f-category-mastery-pick is-${kind}`},
    h('span', {class: 'f-category-mastery-pick-title muted', text: title}),
    s
      ? h(
          'span',
          {class: 'f-category-mastery-pick-name'},
          h('span', {text: s.emoji, attrs: {'aria-hidden': 'true'}}),
          ` ${s.label}`,
        )
      : h('span', {class: 'f-category-mastery-pick-name muted', text: '—'}),
    s
      ? h('span', {
          class: 'f-category-mastery-pick-avg',
          text: `avg ${fmt(s.average)}`,
        })
      : null,
  )
}

function barRow(
  s: MasteryCategoryStat,
  current: MasteryCategoryRef | null,
  extremes: {strongest: string | null; weakest: string | null},
): HTMLElement {
  const isCurrent = current?.id === s.id
  const flags = [
    extremes.strongest === s.id ? 'strongest' : '',
    extremes.weakest === s.id ? 'weakest' : '',
    isCurrent ? 'today’s theme' : '',
  ].filter(Boolean)
  const tier = masteryTierLabel(s.tier)
  const label = `${s.label}: ${
    s.games === 0
      ? 'not played yet'
      : `average ${fmt(s.average)} over ${gamesText(s.games)}, best ${s.best}, ${s.wins} won, ${tier}`
  }${flags.length ? ` (${flags.join(', ')})` : ''}`
  const fill = h('span', {class: 'f-category-mastery-fill'})
  fill.style.width = `${barPct(s)}%`
  return h(
    'li',
    {
      class: [
        'f-category-mastery-row',
        `is-${s.tier}`,
        isCurrent ? 'is-current' : '',
        extremes.strongest === s.id ? 'is-strongest' : '',
        extremes.weakest === s.id ? 'is-weakest' : '',
      ]
        .filter(Boolean)
        .join(' '),
      attrs: {'aria-label': label, 'data-category': s.id},
    },
    h(
      'div',
      {class: 'f-category-mastery-row-head', attrs: {'aria-hidden': 'true'}},
      h(
        'span',
        {class: 'f-category-mastery-name'},
        h('span', {class: 'f-category-mastery-emoji', text: s.emoji}),
        s.label,
        isCurrent
          ? h('span', {class: 'f-category-mastery-today', text: 'Today'})
          : null,
      ),
      h('span', {
        class: 'f-category-mastery-tier',
        text: s.games === 0 ? '' : tier,
      }),
    ),
    h(
      'div',
      {class: 'f-category-mastery-bar', attrs: {'aria-hidden': 'true'}},
      fill,
    ),
    h('p', {
      class: 'muted f-category-mastery-line',
      text: statLine(s),
      attrs: {'aria-hidden': 'true'},
    }),
  )
}

function openPanel(ctx: FeatureCtx): void {
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  let sortByAvg = false
  let data: MasterySummaryRsp | null = null
  let confirmReset = false

  const status = h('p', {
    class: 'muted f-category-mastery-status',
    text: 'Loading your themes…',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const picks = h('div', {class: 'f-category-mastery-picks'})
  picks.hidden = true
  const list = h('ul', {
    class: 'f-category-mastery-list',
    attrs: {'aria-label': 'Average score per theme'},
  })
  list.hidden = true
  const sortBtn = h('button', {
    class: 'btn btn-ghost f-category-mastery-sort',
    text: 'Sort by average',
    attrs: {type: 'button', 'aria-pressed': 'false'},
  })
  sortBtn.hidden = true
  const resetBtn = h('button', {
    class: 'btn btn-ghost f-category-mastery-reset',
    text: 'Reset',
    attrs: {type: 'button'},
  })
  resetBtn.hidden = true
  const body = h(
    'div',
    {class: 'stack f-category-mastery-panel'},
    h('p', {
      class: 'muted f-category-mastery-intro',
      text: 'Your average score on each theme of the daily questions. Mod- and community-written questions have no theme.',
    }),
    status,
    picks,
    h('div', {class: 'f-category-mastery-actions'}, sortBtn, resetBtn),
    list,
  )
  if (!prefersReducedMotion()) body.classList.add('is-animated')

  function render(): void {
    if (!data) return
    const d = data
    const extremes = {
      strongest: d.strongest?.id ?? null,
      weakest: d.weakest?.id ?? null,
    }
    clear(list)
    const rows = d.categories.slice()
    if (sortByAvg) {
      rows.sort(
        (a, b) =>
          b.average - a.average ||
          b.games - a.games ||
          a.label.localeCompare(b.label),
      )
    }
    for (const s of rows) list.append(barRow(s, d.current, extremes))
    list.hidden = rows.length === 0
    clear(picks)
    picks.append(
      highlight('strongest', d.strongest),
      highlight('weakest', d.weakest),
    )
    picks.hidden = d.totalGames === 0
    sortBtn.hidden = d.totalGames === 0
    resetBtn.hidden = d.totalGames === 0
    sortBtn.textContent = sortByAvg ? 'Sort by theme' : 'Sort by average'
    sortBtn.setAttribute('aria-pressed', String(sortByAvg))
    const played = d.categories.filter(s => s.games > 0).length
    if (d.totalGames === 0) {
      status.textContent =
        'No themed games yet. Finish a board and your score lands in its theme.'
    } else if (!d.strongest) {
      status.textContent = `${gamesText(d.totalGames)} across ${played} of ${d.categories.length} themes. Play ${d.minGames} games in a theme to rank it.`
    } else {
      status.textContent = `${gamesText(d.totalGames)} across ${played} of ${d.categories.length} themes.`
    }
  }

  sortBtn.addEventListener('click', () => {
    sortByAvg = !sortByAvg
    render()
  })

  resetBtn.addEventListener('click', async () => {
    if (!confirmReset) {
      confirmReset = true
      resetBtn.textContent = 'Tap again to reset'
      resetBtn.classList.add('is-confirm')
      status.textContent =
        'Resetting clears every theme average. Tap again to confirm.'
      return
    }
    resetBtn.disabled = true
    const rsp = await ctx.post<MasteryResetRsp>(CategoryMasteryEndpoint.Reset, {
      confirm: true,
    })
    resetBtn.disabled = false
    confirmReset = false
    resetBtn.textContent = 'Reset'
    resetBtn.classList.remove('is-confirm')
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') promptLogin(ctx)
      else ctx.toast(rsp.error.error)
      render()
      return
    }
    ctx.toast('Theme mastery reset.')
    await load()
  })

  async function load(): Promise<void> {
    const rsp = await ctx.get<unknown>(CategoryMasteryEndpoint.Summary)
    if (!rsp.ok) {
      if (rsp.error.code === 'login_required') {
        close()
        promptLogin(ctx)
        return
      }
      status.textContent = rsp.error.error || 'Couldn’t load your themes.'
      return
    }
    if (!isSummary(rsp.data)) {
      status.textContent = 'Couldn’t load your themes.'
      return
    }
    data = rsp.data
    render()
  }

  const close = ctx.openModal('Theme mastery', body, {wide: true})
  void load()
}

// ------------------------------------------------------------------ results card

let card: HTMLElement | null = null
/** Last finish result seen in this view; wins over state extras for the same theme. */
let lastFinish: MasteryFinishExtras | null = null
let lastDay = 0

function renderCard(
  ctx: FeatureCtx,
  stat: MasteryCategoryStat | null,
  finish: MasteryFinishExtras | null,
): void {
  if (!card) return
  clear(card)
  if (!stat || stat.games === 0) {
    card.hidden = true
    return
  }
  const delta =
    finish && finish.previousAverage !== null
      ? Math.round((stat.average - finish.previousAverage) * 10) / 10
      : null
  const deltaText =
    delta === null || delta === 0
      ? null
      : `${delta > 0 ? '▲ +' : '▼ '}${fmt(delta)}`
  const fill = h('span', {class: 'f-category-mastery-fill'})
  fill.style.width = `${barPct(stat)}%`
  if (finish && !prefersReducedMotion()) fill.classList.add('is-grow')
  card.append(
    h(
      'div',
      {class: 'f-category-mastery-card-head'},
      h(
        'h2',
        {class: 'card-title'},
        h('span', {text: stat.emoji, attrs: {'aria-hidden': 'true'}}),
        ` ${stat.label} mastery`,
      ),
      h('span', {
        class: `badge f-category-mastery-tier is-${stat.tier}`,
        text: masteryTierLabel(stat.tier),
      }),
    ),
    h(
      'div',
      {class: 'f-category-mastery-bar', attrs: {'aria-hidden': 'true'}},
      fill,
    ),
    h(
      'p',
      {class: 'f-category-mastery-card-line'},
      `Average ${fmt(stat.average)} over ${gamesText(stat.games)}`,
      deltaText
        ? h('span', {
            class: `f-category-mastery-delta ${delta && delta > 0 ? 'is-up' : 'is-down'}`,
            text: ` ${deltaText}`,
            attrs: {
              'aria-label': `${delta && delta > 0 ? 'up' : 'down'} ${fmt(Math.abs(delta ?? 0))} points`,
            },
          })
        : null,
      finish?.newBest
        ? h('span', {class: 'f-category-mastery-best', text: ' · New best'})
        : null,
    ),
    h('button', {
      class: 'btn btn-ghost f-category-mastery-open',
      text: 'All themes',
      attrs: {type: 'button'},
      on: {click: () => openPanel(ctx)},
    }),
  )
  card.hidden = false
}

function onStateUpdate(state: StateRsp, ctx: FeatureCtx): void {
  if (state.day !== lastDay) {
    lastDay = state.day
    lastFinish = null
  }
  const over = !!state.guess && state.guess.status !== 'playing'
  const raw = ctx.extras<unknown>(ID)
  const x = isStateExtras(raw) ? raw : null
  if (!over || !x?.category) {
    renderCard(ctx, null, null)
    return
  }
  if (lastFinish && lastFinish.category.id === x.category.id) {
    renderCard(ctx, lastFinish.stat, lastFinish)
    return
  }
  renderCard(ctx, x.stat, null)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🧭',
  label: 'Theme mastery',
  description: 'Your average score per theme',
  open: openPanel,
})

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: 'card f-category-mastery-card',
      attrs: {'aria-label': 'Theme mastery', 'aria-live': 'polite'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(state, ctx) {
    onStateUpdate(state, ctx)
  },
  onFinish(rsp, ctx) {
    const raw = rsp.extras?.[ID]
    if (!isFinishExtras(raw)) return
    lastFinish = raw
    lastDay = ctx.state()?.day ?? lastDay
    renderCard(ctx, raw.stat, raw)
  },
})

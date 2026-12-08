// Feature "seed-expansion": a moderators-only "Question runway" hub panel. Shows how many days
// of never-asked seed questions are left, the theme mix of the seed set and the next few days.
// Server: src/server/features/seed-expansion.ts.
import {CATEGORY_META, isCategory} from '../../shared/features/content.ts'
import {
  type RunwayRsp,
  runwayHeadline,
  SEED_EXPANSION_ID,
  SeedExpansionEndpoint,
  type SeedExpansionExtras,
} from '../../shared/features/seed-expansion.ts'
import {h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = SEED_EXPANSION_ID
const C = 'f-seed-expansion'

let isMod = false
let loading = false

function themeLabel(theme: string | null): string {
  if (theme && isCategory(theme)) {
    const m = CATEGORY_META[theme]
    return `${m.emoji} ${m.label}`
  }
  return theme ?? 'Queued'
}

function body(d: RunwayRsp): HTMLElement {
  const wrap = h('div', {class: `${C}-body stack`})
  wrap.append(
    h('p', {class: `${C}-headline`, text: runwayHeadline(d.freshDaysLeft)}),
    h('p', {
      class: `${C}-sub muted`,
      text:
        d.loop > 1
          ? `Day ${d.currentDay}. The ${d.seedTotal} seed questions are on loop ${d.loop}; queue new ones to keep things fresh.`
          : `Day ${d.currentDay} of ${d.seedTotal}. After day ${d.seedTotal} the seed questions start again from the top.`,
    }),
    h('p', {
      class: `${C}-sub muted`,
      text:
        d.queued === 0
          ? 'No questions are queued.'
          : `${d.queued} queued question${d.queued === 1 ? '' : 's'} will go first.`,
    }),
  )
  const themes = h('ul', {
    class: `${C}-themes`,
    attrs: {'aria-label': 'Seed questions per theme'},
  })
  for (const t of d.themes) {
    themes.append(
      h(
        'li',
        {class: `${C}-theme`},
        h('span', {text: themeLabel(t.theme)}),
        h('strong', {text: String(t.count)}),
      ),
    )
  }
  wrap.append(h('h3', {class: `${C}-h`, text: 'Themes'}), themes)
  const list = h('ol', {class: `${C}-next`})
  for (const n of d.next) {
    list.append(
      h(
        'li',
        {class: `${C}-row`},
        h('span', {class: `${C}-day`, text: `Day ${n.day}`}),
        h('span', {class: `${C}-prompt`, text: n.prompt}),
        h('span', {
          class: `${C}-src muted`,
          text: n.source === 'queue' ? 'Queued' : themeLabel(n.theme),
        }),
      ),
    )
  }
  wrap.append(
    h('h3', {class: `${C}-h`, text: 'Coming up'}),
    list,
    h('p', {
      class: `${C}-note muted`,
      text: 'A special day question can replace a seed question on its date.',
    }),
  )
  return wrap
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (loading) return
  loading = true
  try {
    const rsp = await ctx.get<RunwayRsp>(SeedExpansionEndpoint.Runway)
    if (!rsp.ok) {
      ctx.toast(rsp.error.error)
      return
    }
    ctx.openModal('Question runway', body(rsp.data))
  } finally {
    loading = false
  }
}

registerHubItem({
  id: ID,
  category: 'mod',
  icon: '',
  label: 'Question runway',
  description: 'Mods: fresh questions left',
  visible: () => isMod,
  open: ctx => void open(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const x = ctx.extras<SeedExpansionExtras>(ID)
    isMod = x?.isMod === true
  },
})

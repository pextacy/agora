// Feature "personal-bests": a "New personal best" card under the results when the game just
// beat one of your records, and a "✦ More" hub panel listing every record with the day it was
// set. Server: src/server/features/personal-bests.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  beatenText,
  PB_KINDS,
  PB_LABEL,
  type PbBeaten,
  type PbRecord,
  PERSONAL_BESTS_ID,
  PersonalBestsEndpoint,
  type PersonalBestsFinish,
  type PersonalBestsRsp,
  pbValueText,
} from '../../shared/features/personal-bests.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = PERSONAL_BESTS_ID

let root: HTMLElement | null = null
let beaten: PbBeaten[] = []
/** Post day the beaten list belongs to. */
let beatenDay: number | null = null

function isFinish(v: unknown): v is PersonalBestsFinish {
  return (
    !!v &&
    typeof v === 'object' &&
    Array.isArray((v as PersonalBestsFinish).beaten) &&
    !!(v as PersonalBestsFinish).records
  )
}

/** "Day 12, 3 Dec" or "Day 12"; "Before tracking began" when the day is unknown. */
export function whenText(r: PbRecord): string {
  if (r.day === null) return 'Before tracking began'
  if (r.at === null) return `Day ${r.day}`
  const date = new Date(r.at).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
  })
  return `Day ${r.day}, ${date}`
}

function render(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  if (!s || beatenDay !== s.day || beaten.length === 0) {
    root.hidden = true
    return
  }
  root.append(
    h('h2', {
      class: 'card-title f-personal-bests-title',
      text: beaten.length === 1 ? 'New personal best' : 'New personal bests',
    }),
    h(
      'ul',
      {class: 'f-personal-bests-beaten'},
      ...beaten.map(b => h('li', {text: beatenText(b)})),
    ),
  )
  root.hidden = false
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.get<PersonalBestsRsp>(PersonalBestsEndpoint.Me)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  if (!rsp.data.signedIn) {
    ctx.toast('Log in to keep personal bests.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('personal-bests: showLoginPrompt failed', err)
    }
    return
  }
  const {records, games} = rsp.data
  const rows = PB_KINDS.map(k => {
    const r = records[k]
    return h(
      'li',
      {
        class: `f-personal-bests-row${r ? '' : ' is-empty'}`,
        attrs: {
          'aria-label': r
            ? `${PB_LABEL[k]}: ${pbValueText(k, r.value)}. ${whenText(r)}.`
            : `${PB_LABEL[k]}: not set yet.`,
        },
      },
      h(
        'span',
        {class: 'f-personal-bests-main', attrs: {'aria-hidden': 'true'}},
        h('span', {class: 'f-personal-bests-label', text: PB_LABEL[k]}),
        h('span', {
          class: 'muted f-personal-bests-when',
          text: r ? whenText(r) : 'Not set yet',
        }),
      ),
      h('span', {
        class: 'f-personal-bests-value',
        text: r ? pbValueText(k, r.value) : 'None',
        attrs: {'aria-hidden': 'true'},
      }),
    )
  })
  const body = h(
    'div',
    {class: 'stack f-personal-bests-panel'},
    games === 0
      ? h('p', {
          class: 'muted',
          text: 'Finish a board and your records will start here.',
        })
      : h('p', {
          class: 'muted',
          text: `Records from ${games} game${games === 1 ? '' : 's'}. Ties do not count as a new best.`,
        }),
    h(
      'ul',
      {class: 'f-personal-bests-list', attrs: {'aria-label': 'Personal bests'}},
      ...rows,
    ),
  )
  ctx.openModal('Personal bests', body)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Personal bests',
  category: 'progress',
  description: 'Your records and when you set them',
  open: ctx => void openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-personal-bests',
      attrs: {'aria-label': 'New personal best', 'aria-live': 'polite'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    if (beatenDay !== state.day) {
      beaten = []
      beatenDay = null
    }
    render(ctx)
  },
  onFinish(rsp: GuessRsp, ctx) {
    const f = rsp.extras?.[ID]
    if (!isFinish(f)) return
    beaten = f.beaten
    beatenDay = ctx.state()?.day ?? null
    render(ctx)
  },
})

// Feature "board-records": a "Board records" hub panel with the subreddit's record boards (most
// answers, strongest consensus, most split, highest average, hardest). The hub tile shows a
// "New" badge on the day after a board set a record. Server: src/server/features/board-records.ts.
import {
  BOARD_RECORD_META,
  BOARD_RECORDS_ID,
  BoardRecordsEndpoint,
  type BoardRecordsExtras,
  type BoardRecordsRsp,
  type BoardRecordView,
  formatRecordValue,
} from '../../shared/features/board-records.ts'
import {h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = BOARD_RECORDS_ID
const C = 'f-board-records'

let fresh = 0
let loading = false

function card(r: BoardRecordView): HTMLElement {
  const meta = BOARD_RECORD_META[r.kind]
  const head = h(
    'div',
    {class: `${C}-head`},
    h('span', {
      class: `${C}-icon`,
      text: meta.icon,
      attrs: {'aria-hidden': 'true'},
    }),
    h('strong', {class: `${C}-label`, text: meta.label}),
    r.fresh ? h('span', {class: `badge ${C}-new`, text: 'New'}) : null,
  )
  if (r.value === null || r.day === null) {
    return h(
      'li',
      {class: `${C}-card is-empty`},
      head,
      h('p', {class: `${C}-blurb muted`, text: meta.blurb}),
      h('p', {class: `${C}-empty muted`, text: 'No record yet.'}),
    )
  }
  const details: string[] = [`Day ${r.day}`]
  if (r.players !== null) {
    details.push(`${r.players.toLocaleString('en-US')} players`)
  }
  return h(
    'li',
    {class: `${C}-card${r.fresh ? ' is-fresh' : ''}`},
    head,
    h('p', {
      class: `${C}-value`,
      text: formatRecordValue(r.kind, r.value),
    }),
    h('p', {class: `${C}-prompt`, text: r.prompt ?? ''}),
    r.topLabel
      ? h('p', {class: `${C}-top`, text: `#1 answer: ${r.topLabel}`})
      : null,
    h('p', {class: `${C}-meta muted`, text: details.join(' · ')}),
  )
}

function body(d: BoardRecordsRsp): HTMLElement {
  const list = h('ul', {class: `${C}-list`})
  for (const r of d.records) list.append(card(r))
  return h(
    'div',
    {class: `${C}-body stack`},
    h('p', {
      class: `${C}-intro muted`,
      text: 'Records for the boards themselves, set by everyone who answered and played. Seeded boards do not count.',
    }),
    list,
  )
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (loading) return
  loading = true
  try {
    const rsp = await ctx.get<BoardRecordsRsp>(BoardRecordsEndpoint.Records)
    if (!rsp.ok) {
      ctx.toast(rsp.error.error)
      return
    }
    ctx.openModal('Board records', body(rsp.data), {wide: true})
  } finally {
    loading = false
  }
}

registerHubItem({
  id: ID,
  category: 'stats',
  icon: '📏',
  label: 'Board records',
  description: 'Biggest, closest and hardest boards',
  badge: () => (fresh > 0 ? 'New' : null),
  open: ctx => void open(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const x = ctx.extras<BoardRecordsExtras>(ID)
    fresh = typeof x?.fresh === 'number' ? x.fresh : 0
  },
})

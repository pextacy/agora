// Feature "holiday-prompts": a chip under the ask card on special days ("🎃 Halloween question")
// and a "Special days" hub panel listing when the next special questions come up.
// Server: src/server/features/holiday-prompts.ts.
import {
  HOLIDAY_PROMPTS_ID,
  type HolidayCalendarRsp,
  HolidayPromptsEndpoint,
  inDaysText,
  isHolidayExtras,
  shortDate,
} from '../../shared/features/holiday-prompts.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = HOLIDAY_PROMPTS_ID
const C = 'f-holiday-prompts'

let chip: HTMLElement | null = null
let lastKey = ''
let loading = false

function renderChip(ctx: FeatureCtx): void {
  const x = ctx.extras<unknown>(ID)
  const ask = isHolidayExtras(x) ? x.ask : null
  if (!chip) {
    chip = h('div', {class: `${C}-chip-box`})
    ctx.slots.askExtra.prepend(chip)
  }
  if (!chip.isConnected) ctx.slots.askExtra.prepend(chip)
  const key = ask ? `${ask.id}|${ctx.state()?.day ?? 0}` : ''
  if (key === lastKey) return
  lastKey = key
  clear(chip)
  chip.hidden = ask === null
  if (!ask) return
  chip.append(
    h(
      'button',
      {
        class: `${C}-chip`,
        attrs: {
          type: 'button',
          'aria-haspopup': 'dialog',
          'aria-label': `Special day question: ${ask.name}. Show all special days`,
        },
        on: {click: () => void openCalendar(ctx)},
      },
      h('span', {text: ask.emoji, attrs: {'aria-hidden': 'true'}}),
      h('span', {text: 'Special day:'}),
      h('strong', {text: ask.name}),
    ),
  )
}

function calendarBody(data: HolidayCalendarRsp): HTMLElement {
  const body = h('div', {class: `${C}-body stack`})
  body.append(
    h('p', {
      class: `${C}-intro`,
      text: data.enabled
        ? 'On these dates (UTC) the daily question fits the day. Questions queued by moderators or the community still go first.'
        : 'Moderators turned special day questions off, so every day uses the regular rotation.',
    }),
  )
  if (data.days.length === 0) {
    body.append(h('p', {class: 'muted', text: 'No special days are set up.'}))
    return body
  }
  const list = h('ol', {class: `${C}-list`})
  for (const d of data.days) {
    const when = inDaysText(d.inDays)
    list.append(
      h(
        'li',
        {
          class: `${C}-row${d.inDays === 0 ? ' is-today' : ''}`,
          attrs: {'aria-label': `${d.name}, ${shortDate(d.next)}, ${when}`},
        },
        h('span', {
          class: `${C}-emoji`,
          text: d.emoji,
          attrs: {'aria-hidden': 'true'},
        }),
        h('strong', {class: `${C}-name`, text: d.name}),
        h('span', {
          class: `${C}-date muted`,
          text: `${shortDate(d.next)} · ${when}`,
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    )
  }
  body.append(list)
  return body
}

async function openCalendar(ctx: FeatureCtx): Promise<void> {
  if (loading) return
  loading = true
  try {
    const rsp = await ctx.get<HolidayCalendarRsp>(
      HolidayPromptsEndpoint.Calendar,
    )
    if (!rsp.ok) {
      ctx.toast(rsp.error.error)
      return
    }
    ctx.openModal('Special days', calendarBody(rsp.data))
  } finally {
    loading = false
  }
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '📅',
  label: 'Special days',
  description: 'Dates with a themed question',
  open: ctx => void openCalendar(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    renderChip(ctx)
  },
})

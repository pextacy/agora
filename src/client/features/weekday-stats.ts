// Feature "weekday-stats": a "✦ More" hub panel with your average score by weekday and by time
// of day (in your time zone), as two small bar charts, plus a button to clear the record.
// Server: src/server/features/weekday-stats.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  aggregate,
  HOUR_BUCKET_NAMES,
  type StatsBar,
  WEEKDAY_NAMES,
  WeekdayStatsEndpoint,
  type WeekdayStatsResetRsp,
  type WeekdayStatsRsp,
  type WeekdayStatsView,
} from '../../shared/features/weekday-stats.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import type {FeatureCtx} from './registry.ts'

const ID = 'weekday-stats'

function games(n: number): string {
  return `${n} game${n === 1 ? '' : 's'}`
}

function chart(
  title: string,
  bars: readonly StatsBar[],
  names: readonly string[],
  bestIdx: number | null,
): HTMLElement {
  const max = Math.max(1, ...bars.map(b => b.avg ?? 0))
  return h(
    'section',
    {class: 'stack f-weekday-stats-chart'},
    h('h3', {class: 'f-weekday-stats-title', text: title}),
    h(
      'ol',
      {class: 'f-weekday-stats-bars', attrs: {'aria-label': title}},
      ...bars.map((b, i) => {
        const name = names[i] ?? b.label
        const speech =
          b.avg === null
            ? `${name}: no games`
            : `${name}: average ${b.avg} points over ${games(b.games)}${i === bestIdx ? ', your best' : ''}`
        return h(
          'li',
          {
            class: `f-weekday-stats-row${i === bestIdx ? ' is-best' : ''}${b.avg === null ? ' is-empty' : ''}`,
            attrs: {'aria-label': speech},
          },
          h('span', {
            class: 'f-weekday-stats-label',
            text: b.label,
            attrs: {'aria-hidden': 'true'},
          }),
          h(
            'span',
            {class: 'f-weekday-stats-track', attrs: {'aria-hidden': 'true'}},
            h('span', {
              class: 'f-weekday-stats-fill',
              attrs: {
                style: `width:${b.avg === null ? 0 : Math.round((b.avg / max) * 100)}%`,
              },
            }),
          ),
          h('span', {
            class: 'f-weekday-stats-value',
            text: b.avg === null ? '–' : String(b.avg),
            attrs: {'aria-hidden': 'true'},
          }),
          h('span', {
            class: 'f-weekday-stats-games muted',
            text: b.games > 0 ? `×${b.games}` : '',
            attrs: {'aria-hidden': 'true'},
          }),
        )
      }),
    ),
  )
}

/** "You score best on Tuesdays, from 8 pm to midnight." or null. */
export function bestLine(v: WeekdayStatsView): string | null {
  const day = v.bestWeekday === null ? null : WEEKDAY_NAMES[v.bestWeekday]
  const hours = v.bestHours === null ? null : HOUR_BUCKET_NAMES[v.bestHours]
  if (day && hours) return `You score best on ${day}s, from ${hours}.`
  if (day) return `You score best on ${day}s.`
  if (hours) return `You score best from ${hours}.`
  return null
}

function content(
  ctx: FeatureCtx,
  v: WeekdayStatsView,
  close: () => void,
): HTMLElement {
  const box = h('div', {class: 'stack f-weekday-stats'})
  if (v.total === 0) {
    box.append(
      h('p', {
        class: 'muted',
        text: 'Finish a game and your results by day and hour show up here.',
      }),
    )
    return box
  }
  const best = bestLine(v)
  let armed = false
  const reset = h('button', {
    class: 'btn btn-ghost f-weekday-stats-reset',
    text: 'Clear these stats',
    attrs: {type: 'button'},
  })
  reset.addEventListener('click', async () => {
    if (!armed) {
      armed = true
      reset.textContent = 'Tap again to clear'
      return
    }
    reset.disabled = true
    const rsp = await ctx.post<WeekdayStatsResetRsp>(
      WeekdayStatsEndpoint.Reset,
      {confirm: true},
    )
    if (!rsp.ok) {
      ctx.toast(rsp.error.error)
      reset.disabled = false
      return
    }
    ctx.toast('Your weekday stats were cleared.')
    close()
  })
  box.append(
    h('p', {
      class: 'muted f-weekday-stats-help',
      text: `Average score from your last ${games(v.total)}, in your time zone.`,
    }),
    ...(best ? [h('p', {class: 'f-weekday-stats-best', text: best})] : []),
    chart('By weekday', v.weekdays, WEEKDAY_NAMES, v.bestWeekday),
    chart('By time of day', v.hours, HOUR_BUCKET_NAMES, v.bestHours),
    h('div', {class: 'row'}, reset),
  )
  return box
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (!ctx.state()?.username) {
    ctx.toast('Log in to see when you play best.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('weekday-stats: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<WeekdayStatsRsp>(WeekdayStatsEndpoint.Me)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  const view = aggregate(rsp.data, -new Date().getTimezoneOffset())
  const holder = h('div')
  let close: () => void = () => {}
  close = ctx.openModal('📅 When you play best', holder)
  clear(holder)
  holder.append(content(ctx, view, () => close()))
}

registerHubItem({
  id: ID,
  icon: '📅',
  label: 'Best days',
  category: 'stats',
  description: 'Your scores by weekday and hour',
  visible: ctx => !!ctx.state()?.username,
  open: ctx => void open(ctx),
})

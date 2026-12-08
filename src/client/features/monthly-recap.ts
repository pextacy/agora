// Feature "monthly-recap": a "✦ More" hub panel "Your month in the Agora" for the previous UTC
// month (and this month so far), with share / copy of a spoiler-free text. The tile shows "New"
// during the first week of a month until opened. Server: src/server/features/monthly-recap.ts.
import {showLoginPrompt, showShareSheet} from '@devvit/web/client'
import {
  dayLabel,
  isMonthlyRecapExtras,
  type MonthlyRecap,
  MonthlyRecapEndpoint,
  type MonthlyRecapExtras,
  type MonthlyRecapRsp,
  RECAP_NEW_DAYS,
  recapShareText,
} from '../../shared/features/monthly-recap.ts'
import {h} from '../dom.ts'
import {loadLocal, saveLocal} from '../prefs.ts'
import {copyText} from '../results.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'monthly-recap'
const OPENED_KEY = 'agora:f:monthly-recap:opened'

let extras: MonthlyRecapExtras | null = null

function stat(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'f-monthly-recap-stat'},
    h('span', {class: 'f-monthly-recap-value', text: value}),
    h('span', {class: 'f-monthly-recap-name muted', text: label}),
  )
}

async function share(ctx: FeatureCtx, text: string): Promise<void> {
  try {
    await showShareSheet({title: 'My month in the Agora', text})
  } catch {
    const ok = await copyText(text)
    ctx.toast(ok ? 'Copied. Paste it anywhere.' : 'Couldn’t copy the text.')
  }
}

function recapCard(
  ctx: FeatureCtx,
  r: MonthlyRecap,
  title: string,
  shareable: boolean,
): HTMLElement {
  const text = recapShareText(r, ctx.state()?.subreddit ?? '')
  return h(
    'section',
    {class: 'card stack f-monthly-recap-card', attrs: {'aria-label': title}},
    h('h3', {class: 'f-monthly-recap-title', text: title}),
    h(
      'div',
      {class: 'f-monthly-recap-grid'},
      stat(
        String(r.daysPlayed),
        r.daysPlayed === 1 ? 'day played' : 'days played',
      ),
      stat(
        String(r.tilesFound),
        r.tilesFound === 1 ? 'answer found' : 'answers found',
      ),
      stat(
        String(r.perfect),
        r.perfect === 1 ? 'perfect board' : 'perfect boards',
      ),
      stat(String(r.bestStreak), 'best streak'),
    ),
    h(
      'ul',
      {class: 'f-monthly-recap-facts'},
      r.bestDay
        ? h('li', {
            text: `Best day: ${dayLabel(r.bestDay.date)}, ${r.bestDay.score} points and ${r.bestDay.tiles} ${r.bestDay.tiles === 1 ? 'answer' : 'answers'}.`,
          })
        : null,
      h('li', {
        text: r.favouriteTheme
          ? `Favourite theme: ${r.favouriteTheme.emoji} ${r.favouriteTheme.label} (${r.favouriteTheme.games} ${r.favouriteTheme.games === 1 ? 'game' : 'games'}).`
          : 'Favourite theme: none yet.',
      }),
      h('li', {
        text: `${r.games} ${r.games === 1 ? 'game' : 'games'}, ${r.totalScore} points in total.`,
      }),
    ),
    shareable
      ? h(
          'div',
          {class: 'row f-monthly-recap-actions'},
          h('button', {
            class: 'btn',
            text: 'Share',
            attrs: {
              type: 'button',
              'aria-label': `Share your ${r.label} recap`,
            },
            on: {click: () => void share(ctx, text)},
          }),
          h('button', {
            class: 'btn btn-ghost',
            text: 'Copy text',
            attrs: {type: 'button', 'aria-label': `Copy your ${r.label} recap`},
            on: {
              click: () =>
                void copyText(text).then(ok =>
                  ctx.toast(ok ? 'Copied.' : 'Couldn’t copy the text.'),
                ),
            },
          }),
        )
      : null,
  )
}

function panel(ctx: FeatureCtx, rsp: MonthlyRecapRsp): HTMLElement {
  const body = h('div', {class: 'stack f-monthly-recap'})
  if (rsp.previous) {
    body.append(recapCard(ctx, rsp.previous, rsp.previous.label, true))
  } else {
    body.append(
      h('p', {
        class: 'muted f-monthly-recap-empty',
        text: 'No recap for last month. Recaps appear on the 1st and are kept for 30 days after your last game of the month.',
      }),
    )
  }
  if (rsp.current) {
    body.append(
      recapCard(ctx, rsp.current, `${rsp.current.label} so far`, false),
    )
  }
  body.append(
    h('p', {
      class: 'muted f-monthly-recap-help',
      text: 'Months follow UTC. The share text has numbers only, no answers.',
    }),
  )
  return body
}

function isNew(): boolean {
  if (!extras?.available) return false
  if (new Date().getUTCDate() > RECAP_NEW_DAYS) return false
  return loadLocal<string>(OPENED_KEY, '') !== extras.month
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (ctx.state()?.username === null) {
    ctx.toast('Log in to see your month in the Agora.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('monthly-recap: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<MonthlyRecapRsp>(MonthlyRecapEndpoint.Recap)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  if (extras) saveLocal(OPENED_KEY, extras.month)
  ctx.openModal('🏛️ Your month in the Agora', panel(ctx, rsp.data), {
    wide: true,
  })
}

registerHubItem({
  id: ID,
  icon: '🗓️',
  label: 'Monthly recap',
  category: 'progress',
  description: 'Your month in the Agora',
  badge: () => (isNew() ? 'New' : null),
  open: ctx => void open(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isMonthlyRecapExtras(v) ? v : null
  },
})

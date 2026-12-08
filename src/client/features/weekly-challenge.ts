// Feature "weekly-challenge": a "✦ More" hub panel with this week's personal goal (progress bar,
// time left, drachma reward, recently completed weeks) and a toast when a finished game or an
// answer completes it. All progress comes from the server. Server:
// src/server/features/weekly-challenge.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  isWeeklyChallengeExtras,
  WeeklyChallengeEndpoint,
  type WeeklyChallengeHistoryEntry,
  type WeeklyChallengeRsp,
  type WeeklyChallengeView,
  weekLeftText,
} from '../../shared/features/weekly-challenge.ts'
import {announce, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'weekly-challenge'

let current: WeeklyChallengeView | null = null

function progressBar(v: WeeklyChallengeView): HTMLElement {
  const pct = v.target > 0 ? Math.round((v.progress / v.target) * 100) : 0
  const fill = h('span', {class: 'f-weekly-challenge-fill'})
  fill.style.width = `${pct}%`
  return h(
    'div',
    {
      class: `f-weekly-challenge-bar${v.done ? ' is-done' : ''}`,
      attrs: {
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': String(v.target),
        'aria-valuenow': String(v.progress),
        'aria-label': `${v.label}: ${v.progress} of ${v.target}`,
      },
    },
    fill,
  )
}

function rewardText(v: WeeklyChallengeView): string {
  if (v.done && v.rewardPaid)
    return `Done. ${v.reward} drachmas went to your purse.`
  if (v.done) return 'Done. Your reward arrives with your next game.'
  return `Reward: ${v.reward} drachmas.`
}

function historyList(list: WeeklyChallengeHistoryEntry[]): HTMLElement {
  if (list.length === 0) {
    return h('p', {
      class: 'muted f-weekly-challenge-empty',
      text: 'No completed weeks yet.',
    })
  }
  return h(
    'ul',
    {
      class: 'f-weekly-challenge-history',
      attrs: {'aria-label': 'Completed weeks'},
    },
    ...list.map(e =>
      h(
        'li',
        {class: 'f-weekly-challenge-past'},
        h('span', {text: e.icon, attrs: {'aria-hidden': 'true'}}),
        h('span', {class: 'f-weekly-challenge-past-label', text: e.label}),
        h('span', {class: 'muted f-weekly-challenge-week', text: e.week}),
      ),
    ),
  )
}

function panel(rsp: WeeklyChallengeRsp): HTMLElement {
  const v = rsp.current
  return h(
    'div',
    {class: 'stack f-weekly-challenge'},
    h(
      'div',
      {class: 'f-weekly-challenge-goal'},
      h('span', {
        class: 'f-weekly-challenge-icon',
        text: v.icon,
        attrs: {'aria-hidden': 'true'},
      }),
      h(
        'div',
        {class: 'f-weekly-challenge-main'},
        h('strong', {class: 'f-weekly-challenge-label', text: v.label}),
        h('span', {
          class: 'muted f-weekly-challenge-left',
          text: v.done
            ? `Week ${v.week}`
            : `${weekLeftText(Date.now())} · ${v.week}`,
        }),
      ),
    ),
    progressBar(v),
    h(
      'p',
      {class: 'f-weekly-challenge-count'},
      h('strong', {text: `${v.progress} / ${v.target}`}),
      ` · ${rewardText(v)}`,
    ),
    h('p', {
      class: 'muted f-weekly-challenge-help',
      text: 'A new goal starts every Monday at 00:00 UTC. Everyone gets the same one.',
    }),
    h('h3', {class: 'f-weekly-challenge-sub', text: 'Past weeks'}),
    historyList(rsp.history),
  )
}

async function open(ctx: FeatureCtx): Promise<void> {
  if (ctx.state()?.username === null) {
    ctx.toast('Log in to track the weekly challenge.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('weekly-challenge: showLoginPrompt failed', err)
    }
    return
  }
  const rsp = await ctx.get<WeeklyChallengeRsp>(WeeklyChallengeEndpoint.Me)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  current = rsp.data.current
  ctx.openModal('🧗 Weekly challenge', panel(rsp.data))
}

registerHubItem({
  id: ID,
  icon: '🧗',
  label: 'Weekly challenge',
  category: 'progress',
  description: 'One goal for the whole week',
  badge: () =>
    current
      ? current.done
        ? '✓'
        : `${current.progress}/${current.target}`
      : null,
  open: ctx => void open(ctx),
})

/** Responses already handled (a finishing guess reaches both onGuess and onFinish). */
const handled = new WeakSet<GuessRsp>()

function take(rsp: GuessRsp, ctx: FeatureCtx): void {
  if (handled.has(rsp)) return
  handled.add(rsp)
  const v = rsp.extras?.[ID]
  if (!isWeeklyChallengeExtras(v)) return
  current = v.current
  if (v.completedNow) {
    const msg =
      v.gained > 0
        ? `🧗 Weekly challenge done. +${v.gained} drachmas.`
        : '🧗 Weekly challenge done.'
    ctx.toast(msg)
    announce(`Weekly challenge complete: ${v.current.label}.`)
  }
}

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    current = isWeeklyChallengeExtras(v) ? v.current : null
  },
  onGuess(rsp, ctx) {
    take(rsp, ctx)
  },
  onFinish(rsp, ctx) {
    // Give-up finishes only fire onFinish; a finishing guess fires both (handled once).
    take(rsp, ctx)
  },
  onAnswer(_rsp, ctx) {
    // Answers can move an "answer N prompts" goal; the answer response carries no extras.
    if (current?.id.startsWith('answers') && !current.done) {
      void ctx.get<WeeklyChallengeRsp>(WeeklyChallengeEndpoint.Me).then(r => {
        if (!r.ok) return
        const was = current?.done ?? false
        current = r.data.current
        if (!was && current.done) {
          ctx.toast('🧗 Weekly challenge done.')
          announce(`Weekly challenge complete: ${current.label}.`)
        }
      })
    }
  },
})

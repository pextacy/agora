// Feature "streak-milestones": a celebration card in the header the first time the streak
// reaches 3/7/14/30/50/100 days, with a spoiler-free share text. The card animates once (not
// under reduced motion) and tells the server it was shown, so it never comes back. A hub panel
// lists the milestones reached and the next one. Server: src/server/features/streak-milestones.ts.
import {showShareSheet} from '@devvit/web/client'
import {
  isStreakMilestonesExtras,
  milestoneIcon,
  milestoneLine,
  milestoneShareText,
  milestoneTitle,
  STREAK_MILESTONES,
  type StreakMilestone,
  StreakMilestonesEndpoint,
  type StreakMilestonesExtras,
  type StreakMilestonesSeenRsp,
} from '../../shared/features/streak-milestones.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {copyText} from '../results.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'streak-milestones'

let root: HTMLElement | null = null
let extras: StreakMilestonesExtras | null = null
/** Milestone on screen right now. */
let showing: StreakMilestone | null = null
/** Shown in this session: never shown twice even if the seen call failed. */
const shown = new Set<StreakMilestone>()

async function share(ctx: FeatureCtx, m: StreakMilestone): Promise<void> {
  const text = milestoneShareText(m, ctx.state()?.subreddit ?? '')
  try {
    await showShareSheet({title: milestoneTitle(m), text})
  } catch {
    const ok = await copyText(text)
    ctx.toast(ok ? 'Copied. Paste it anywhere.' : 'Couldn’t copy the text.')
  }
}

function hide(): void {
  if (!root) return
  const hadFocus = root.contains(document.activeElement)
  clear(root)
  root.hidden = true
  showing = null
  if (hadFocus) document.getElementById('guess-input')?.focus()
}

function show(ctx: FeatureCtx, m: StreakMilestone): void {
  if (!root || showing === m) return
  showing = m
  shown.add(m)
  clear(root)
  const animate = !reduceMotion()
  const card = h(
    'div',
    {
      // Not a live region: announce() below reads it once.
      class: `card f-streak-milestones-card${animate ? ' is-animated' : ''}`,
    },
    h('span', {
      class: 'f-streak-milestones-icon',
      text: milestoneIcon(m),
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'div',
      {class: 'f-streak-milestones-body'},
      h('strong', {
        class: 'f-streak-milestones-title',
        text: milestoneTitle(m),
      }),
      h('span', {class: 'f-streak-milestones-line', text: milestoneLine(m)}),
    ),
    h(
      'div',
      {class: 'row f-streak-milestones-actions'},
      h('button', {
        class: 'btn f-streak-milestones-share',
        text: 'Share',
        attrs: {
          type: 'button',
          'aria-label': `Share your ${milestoneTitle(m)}`,
        },
        on: {click: () => void share(ctx, m)},
      }),
      h('button', {
        class: 'btn btn-ghost f-streak-milestones-close',
        text: 'Close',
        attrs: {type: 'button', 'aria-label': 'Close the streak card'},
        on: {click: hide},
      }),
    ),
  )
  root.append(card)
  root.hidden = false
  announce(`${milestoneTitle(m)} reached. ${milestoneLine(m)}`)
  void ctx
    .post<StreakMilestonesSeenRsp>(StreakMilestonesEndpoint.Seen, {
      milestone: m,
    })
    .then(r => {
      if (!r.ok) console.error('streak-milestones: seen failed', r.error)
    })
}

function adopt(ctx: FeatureCtx, v: unknown): void {
  if (!isStreakMilestonesExtras(v)) return
  extras = v
  if (v.pending !== null && !shown.has(v.pending)) show(ctx, v.pending)
}

function panel(x: StreakMilestonesExtras): HTMLElement {
  const reached = new Map(x.reached.map(r => [r.milestone, r.at]))
  return h(
    'div',
    {class: 'stack f-streak-milestones-panel'},
    h('p', {
      class: 'f-streak-milestones-now',
      text:
        x.next === null
          ? `Current streak: ${x.current} days. Every milestone is behind you.`
          : `Current streak: ${x.current} ${x.current === 1 ? 'day' : 'days'}. Next milestone: ${x.next} days.`,
    }),
    h(
      'ol',
      {
        class: 'f-streak-milestones-list',
        attrs: {'aria-label': 'Streak milestones'},
      },
      ...STREAK_MILESTONES.map(m => {
        const at = reached.get(m)
        const date = at ? new Date(at).toISOString().slice(0, 10) : null
        return h(
          'li',
          {
            class: `f-streak-milestones-step${at ? ' is-reached' : ''}`,
            attrs: {
              'aria-label': at
                ? `${milestoneTitle(m)}, reached on ${date}`
                : `${milestoneTitle(m)}, not reached yet`,
            },
          },
          h('span', {
            text: at ? milestoneIcon(m) : '○',
            attrs: {'aria-hidden': 'true'},
          }),
          h('span', {text: milestoneTitle(m), attrs: {'aria-hidden': 'true'}}),
          h('span', {
            class: 'muted',
            text: date ?? '',
            attrs: {'aria-hidden': 'true'},
          }),
        )
      }),
    ),
  )
}

registerHubItem({
  id: ID,
  icon: '🔥',
  label: 'Streak milestones',
  category: 'progress',
  description: '3, 7, 14, 30, 50 and 100 days',
  visible: ctx => ctx.state()?.username !== null,
  badge: () =>
    extras && extras.reached.length > 0 ? String(extras.reached.length) : null,
  open: ctx => {
    if (!extras) {
      ctx.toast('Play a game to start your streak.')
      return
    }
    ctx.openModal('🔥 Streak milestones', panel(extras))
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'f-streak-milestones',
      attrs: {'aria-label': 'Streak milestone'},
    })
    root.hidden = true
    ctx.slots.header.append(root)
  },
  onState(_state, ctx) {
    adopt(ctx, ctx.extras<unknown>(ID))
  },
  onGuess(rsp, ctx) {
    adopt(ctx, rsp.extras?.[ID])
  },
})

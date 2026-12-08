// Feature "rival-target": pick a player who already finished this board as a target. A card
// under the guess board shows your running score against their final one as two bars, updated
// after every guess. Picker lives in a modal (also a "✦ More" hub item).
// Server: src/server/features/rival-target.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp} from '../../shared/api.ts'
import {
  RIVAL_TARGET_ID,
  type RivalOptionsRsp,
  RivalTargetEndpoint,
  type RivalTargetExtras,
  type RivalTargetRsp,
  type RivalView,
  rivalProgress,
} from '../../shared/features/rival-target.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = RIVAL_TARGET_ID

let root: HTMLElement | null = null
let target: RivalView | null = null
/** Post day the target belongs to. */
let targetDay: number | null = null
/** Latest score/status, from the last guess (fresher than state between reloads). */
let live: {score: number; finished: boolean} | null = null
/** Score this feature last saw (from state or a guess); ctx.state() is already updated in onGuess. */
let lastSeenScore = 0
let closePicker: (() => void) | null = null

function isExtras(v: unknown): v is RivalTargetExtras {
  return !!v && typeof v === 'object' && 'target' in v
}

function bar(label: string, score: number, pct: number, mine: boolean) {
  const fill = h('span', {class: 'f-rival-target-fill'})
  fill.style.width = `${Math.max(0, Math.min(100, pct))}%`
  return h(
    'div',
    {class: `f-rival-target-bar${mine ? ' is-mine' : ''}`},
    h('span', {class: 'f-rival-target-bar-label', text: label}),
    h(
      'span',
      {class: 'f-rival-target-track', attrs: {'aria-hidden': 'true'}},
      fill,
    ),
    h('span', {class: 'f-rival-target-bar-score', text: String(score)}),
  )
}

/** Re-renders and keeps focus on the matching control (or the first one) when it had it. */
function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const hadFocus = active instanceof HTMLElement && root.contains(active)
  const key = hadFocus ? active.getAttribute('data-focus') : null
  draw(ctx)
  if (!hadFocus || root.hidden) return
  const el =
    (key && root.querySelector<HTMLElement>(`[data-focus="${key}"]`)) ||
    root.querySelector<HTMLElement>('button')
  el?.focus()
}

function draw(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const s = ctx.state()
  if (!s?.guess || s.username === null) {
    root.hidden = true
    return
  }
  const score = live?.score ?? s.guess.score
  const finished = live?.finished ?? s.guess.status !== 'playing'
  const t = targetDay === s.day ? target : null
  root.classList.toggle('f-rival-target-still', reduceMotion())
  if (!t) {
    if (finished) {
      root.hidden = true
      return
    }
    root.append(
      h(
        'div',
        {class: 'f-rival-target-empty'},
        h('span', {
          class: 'muted',
          text: '🎯 Race someone who already finished.',
        }),
        h('button', {
          class: 'btn btn-ghost',
          text: 'Pick a target',
          attrs: {type: 'button', 'data-focus': 'pick'},
          on: {click: () => void openPicker(ctx)},
        }),
      ),
    )
    root.hidden = false
    return
  }
  const p = rivalProgress(score, t, finished)
  root.append(
    h(
      'div',
      {class: 'f-rival-target-head'},
      h('span', {class: 'f-rival-target-title', text: `🎯 u/${t.username}`}),
      h(
        'span',
        {class: 'row f-rival-target-actions'},
        finished
          ? null
          : h('button', {
              class: 'btn btn-ghost',
              text: 'Change',
              attrs: {
                type: 'button',
                'aria-label': 'Change target',
                'data-focus': 'pick',
              },
              on: {click: () => void openPicker(ctx)},
            }),
        h('button', {
          class: 'btn btn-ghost',
          text: 'Clear',
          attrs: {
            type: 'button',
            'aria-label': 'Clear target',
            'data-focus': 'clear',
          },
          on: {click: () => void clearTarget(ctx)},
        }),
      ),
    ),
    h(
      'div',
      {
        class: 'f-rival-target-bars',
        attrs: {
          role: 'img',
          'aria-label': `You ${Math.round(score)}, u/${t.username} ${t.score}.`,
        },
      },
      bar('You', Math.round(score), p.minePct, true),
      bar(`u/${t.username}`, t.score, p.theirsPct, false),
    ),
    h('p', {class: 'f-rival-target-line', text: p.line}),
  )
  root.hidden = false
}

async function setTarget(ctx: FeatureCtx, username: string): Promise<void> {
  const rsp = await ctx.post<RivalTargetRsp>(RivalTargetEndpoint.Set, {
    username,
  })
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  target = rsp.data.target
  targetDay = ctx.state()?.day ?? null
  closePicker?.()
  closePicker = null
  render(ctx)
  if (target)
    announce(`Target set: u/${target.username}, ${target.score} points.`)
}

async function clearTarget(ctx: FeatureCtx): Promise<void> {
  const rsp = await ctx.post<RivalTargetRsp>(RivalTargetEndpoint.Clear)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  target = null
  render(ctx)
  announce('Target cleared.')
}

async function openPicker(ctx: FeatureCtx): Promise<void> {
  const s = ctx.state()
  if (!s || s.username === null) {
    ctx.toast('Log in to pick a rival.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('rival-target: showLoginPrompt failed', err)
    }
    return
  }
  if (!s.guess) {
    ctx.toast('There is no board to play here yet.')
    return
  }
  const rsp = await ctx.get<RivalOptionsRsp>(RivalTargetEndpoint.Options)
  if (!rsp.ok) {
    ctx.toast(rsp.error.error)
    return
  }
  const {options} = rsp.data
  const body = h(
    'div',
    {class: 'stack f-rival-target-modal'},
    h('p', {
      class: 'muted',
      text:
        options.length === 0
          ? 'Nobody else has finished this board yet. Check back later.'
          : 'Pick a player who finished this board. You will see their final score next to yours.',
    }),
    options.length === 0
      ? null
      : h(
          'ul',
          {class: 'f-rival-target-options', attrs: {'aria-label': 'Players'}},
          ...options.map(o =>
            h(
              'li',
              {},
              h(
                'button',
                {
                  class: 'btn btn-ghost f-rival-target-option',
                  attrs: {
                    type: 'button',
                    'aria-label': `Target u/${o.username}, ${o.score} points${o.friend ? ', friend' : ''}`,
                  },
                  on: {click: () => void setTarget(ctx, o.username)},
                },
                h('span', {text: `u/${o.username}`}),
                o.friend
                  ? h('span', {
                      class: 'badge f-rival-target-friend',
                      text: 'Friend',
                    })
                  : null,
                h('span', {
                  class: 'f-rival-target-score',
                  text: String(o.score),
                }),
              ),
            ),
          ),
        ),
  )
  closePicker = ctx.openModal('🎯 Pick a target', body, {
    onClose: () => {
      closePicker = null
    },
  })
}

registerHubItem({
  id: ID,
  icon: '🎯',
  label: 'Rival target',
  category: 'community',
  description: 'Race a player’s final score',
  visible: ctx => !!ctx.state()?.guess,
  open: ctx => void openPicker(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-rival-target',
      attrs: {'aria-label': 'Rival target'},
    })
    root.hidden = true
    ctx.slots.guessExtra.append(root)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    target = isExtras(v) ? v.target : null
    targetDay = state.day
    live = null
    lastSeenScore = state.guess?.score ?? 0
    render(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    const before = lastSeenScore
    live = {
      score: rsp.finalScore ?? rsp.state.score,
      finished: rsp.state.status !== 'playing',
    }
    lastSeenScore = live.score
    render(ctx)
    const t = target
    if (t && before <= t.score && live.score > t.score) {
      const msg = `🎯 You passed u/${t.username}.`
      ctx.toast(msg)
      announce(msg)
    }
  },
})

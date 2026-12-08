// Feature "higher-lower": hub panel ("✦ More" → Higher or lower). Two answers from past boards,
// pick the one with the bigger share; the run ends on the first wrong pick. Shares come from the
// server only after the pick. Practice only.
// Server: src/server/features/higher-lower.ts. Also exports the small panel helpers the other
// past-board mini-games use (modal shell, buttons, login prompt).
import {showLoginPrompt} from '@devvit/web/client'
import type {ErrorRsp} from '../../shared/api.ts'
import {
  type HigherLowerCard,
  HigherLowerEndpoint,
  type HigherLowerMeRsp,
  type HigherLowerPickReq,
  type HigherLowerPickRsp,
  type HigherLowerRound,
  type HigherLowerSide,
  type HigherLowerStartRsp,
  higherLowerSummary,
} from '../../shared/features/higher-lower.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut} from './registry.ts'

const ID = 'higher-lower'

// ------------------------------------------------------------------ shared panel helpers

export type PracticePanel = {
  root: HTMLElement
  /** Replaces the panel body (the live region is kept). */
  set(...children: (HTMLElement | null)[]): void
  /** Polite screen-reader announcement. */
  announce(text: string): void
  /** False once the modal closed or another view replaced this one. */
  alive(): boolean
  close(): void
}

export function practiceLogin(ctx: FeatureCtx, what: string): void {
  ctx.toast(`Log in to play ${what}.`)
  try {
    showLoginPrompt()
  } catch (err) {
    console.error(`${what}: showLoginPrompt failed`, err)
  }
}

export function practiceError(
  ctx: FeatureCtx,
  e: ErrorRsp,
  what: string,
): void {
  if (e.code === 'login_required') practiceLogin(ctx, what)
  else ctx.toast(e.error)
}

export function practiceBtn(
  text: string,
  cls: string,
  onClick: () => void,
  attrs: Record<string, string> = {},
): HTMLButtonElement {
  return h('button', {
    class: `btn ${cls}`,
    text,
    attrs: {type: 'button', ...attrs},
    on: {click: onClick},
  })
}

/** Replaces the panel body with a failure line and a focused "Try again" button. */
export function practiceRetry(
  panel: PracticePanel,
  message: string,
  onRetry: () => void,
): void {
  const retry = practiceBtn('Try again', 'btn-primary', () => {
    retry.disabled = true
    onRetry()
  })
  panel.set(h('div', {class: 'stack'}, h('p', {text: message}), retry))
  panel.announce(message)
  retry.focus()
}

export function practiceNote(): HTMLElement {
  return h('p', {
    class: 'muted f-higher-lower-note',
    text: 'Practice only. No effect on your streak or the leaderboards.',
  })
}

/** Opens a modal panel; `onClose` runs once when it closes. */
export function openPracticePanel(
  ctx: FeatureCtx,
  title: string,
  cls: string,
  onClose?: () => void,
): PracticePanel {
  let open = true
  const live = h('div', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'},
  })
  const root = h('div', {class: `f-practice ${cls}`})
  root.append(live)
  const close = ctx.openModal(title, root, {
    onClose: () => {
      open = false
      onClose?.()
    },
  })
  return {
    root,
    set(...children) {
      clear(root)
      for (const c of children) if (c) root.append(c)
      root.append(live)
    },
    announce(text) {
      live.textContent = ''
      setTimeout(() => {
        live.textContent = text
      }, 60)
    },
    alive: () => open,
    close,
  }
}

// ------------------------------------------------------------------ higher-lower

type Play = {
  panel: PracticePanel
  sessionId: string
  round: HigherLowerRound
  streak: number
  best: number
  busy: boolean
}

let current: PracticePanel | null = null

function cardButton(
  side: HigherLowerSide,
  c: HigherLowerCard,
  onPick: () => void,
): HTMLButtonElement {
  return h(
    'button',
    {
      class: 'f-higher-lower-card',
      attrs: {
        type: 'button',
        'data-side': side,
        'aria-label': `${c.label}. Answer to: ${c.prompt}`,
      },
      on: {click: onPick},
    },
    h('span', {class: 'f-higher-lower-label', text: c.label}),
    h('span', {class: 'f-higher-lower-prompt muted', text: c.prompt}),
    h('span', {
      class: 'f-higher-lower-share',
      text: '?',
      attrs: {'aria-hidden': 'true'},
    }),
  )
}

function renderRound(ctx: FeatureCtx, p: Play): void {
  const status = h('p', {
    class: 'f-higher-lower-status',
    text: `Streak ${p.streak} · Best ${p.best}`,
  })
  const a = cardButton('a', p.round.a, () => void pick(ctx, p, 'a'))
  const b = cardButton('b', p.round.b, () => void pick(ctx, p, 'b'))
  p.panel.set(
    h(
      'div',
      {class: 'stack'},
      status,
      h('p', {
        class: 'f-higher-lower-ask',
        text: 'Which answer got the bigger share of its crowd?',
      }),
      h(
        'div',
        {
          class: 'f-higher-lower-pair',
          attrs: {role: 'group', 'aria-label': 'Pick one'},
        },
        a,
        h('span', {
          class: 'f-higher-lower-or',
          text: 'or',
          attrs: {'aria-hidden': 'true'},
        }),
        b,
      ),
    ),
  )
  a.focus()
}

function reveal(root: HTMLElement, r: HigherLowerPickRsp, picked: string) {
  const higher = r.shares.a > r.shares.b ? 'a' : 'b'
  for (const el of root.querySelectorAll<HTMLButtonElement>(
    '.f-higher-lower-card',
  )) {
    const side = el.dataset.side === 'b' ? 'b' : 'a'
    el.disabled = true
    const share = el.querySelector('.f-higher-lower-share')
    if (share) share.textContent = `${r.shares[side]}%`
    el.classList.toggle('is-higher', side === higher)
    el.classList.toggle('is-picked', side === picked)
    if (!reduceMotion()) el.classList.add('is-revealed')
  }
}

async function pick(
  ctx: FeatureCtx,
  p: Play,
  side: HigherLowerSide,
): Promise<void> {
  if (p.busy) return
  p.busy = true
  const body: HigherLowerPickReq = {
    sessionId: p.sessionId,
    pick: side,
    round: p.streak,
  }
  const rsp = await ctx.post<HigherLowerPickRsp>(HigherLowerEndpoint.Pick, body)
  if (!p.panel.alive() || current !== p.panel) return
  if (!rsp.ok) {
    p.busy = false
    practiceError(ctx, rsp.error, 'higher or lower')
    return
  }
  const r = rsp.data
  reveal(p.panel.root, r, side)
  const chosen = p.round[side]
  const other = p.round[side === 'a' ? 'b' : 'a']
  const verdict = r.correct
    ? `Right. ${chosen.label} got ${r.shares[side]}%, ${other.label} got ${r.shares[side === 'a' ? 'b' : 'a']}%.`
    : `Not quite. ${chosen.label} got ${r.shares[side]}%, ${other.label} got ${r.shares[side === 'a' ? 'b' : 'a']}%.`
  p.panel.announce(verdict)
  const msg = h('p', {
    class: `f-higher-lower-verdict ${r.correct ? 'is-right' : 'is-wrong'}`,
    text: r.correct ? `Right. Streak ${r.streak}.` : 'Not quite.',
  })
  const actions = h('div', {class: 'row f-higher-lower-actions'})
  p.panel.root.querySelector('.stack')?.append(msg, actions)
  if (r.done) {
    const again = practiceBtn('Play again', 'btn-primary', () => {
      again.disabled = true
      void start(ctx, again)
    })
    actions.append(again)
    msg.after(
      h('p', {
        class: 'f-higher-lower-final',
        text: r.newBest
          ? `${higherLowerSummary(r.streak)} New personal best.`
          : `${higherLowerSummary(r.streak)} Your best is ${r.best}.`,
      }),
    )
    again.focus()
    return
  }
  const next = r.next
  if (!next) return
  const go = practiceBtn('Next pair', 'btn-primary', () => {
    renderRound(ctx, {
      ...p,
      round: next,
      streak: r.streak,
      best: r.best,
      busy: false,
    })
  })
  actions.append(go)
  go.focus()
}

async function start(ctx: FeatureCtx, btn?: HTMLButtonElement): Promise<void> {
  const panel = current
  if (!panel) return
  const rsp = await ctx.post<HigherLowerStartRsp>(HigherLowerEndpoint.Start, {})
  if (!panel.alive() || current !== panel) return
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, 'higher or lower')
    // Let the player try again.
    if (btn) {
      btn.disabled = false
      btn.focus()
    }
    return
  }
  renderRound(ctx, {
    panel,
    sessionId: rsp.data.sessionId,
    round: rsp.data.round,
    streak: 0,
    best: rsp.data.best,
    busy: false,
  })
}

async function intro(ctx: FeatureCtx, panel: PracticePanel): Promise<void> {
  const go = practiceBtn('Start', 'btn-primary', () => {
    go.disabled = true
    void start(ctx, go)
  })
  const stats = h('p', {class: 'muted', text: 'Loading your best…'})
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('p', {
        text: 'Two answers from past boards. Pick the one that got the bigger share of its crowd. One wrong pick ends the run.',
      }),
      stats,
      practiceNote(),
      go,
    ),
  )
  go.focus()
  const rsp = await ctx.get<HigherLowerMeRsp>(HigherLowerEndpoint.Me)
  if (!panel.alive()) return
  if (!rsp.ok) {
    stats.textContent = ''
    return
  }
  if (!rsp.data.available) {
    stats.textContent =
      'There are no past boards yet. Check back in a few days.'
    go.disabled = true
    return
  }
  stats.textContent =
    rsp.data.played > 0
      ? `Best run: ${rsp.data.best} · ${rsp.data.played} played`
      : 'No runs yet.'
}

export function openHigherLower(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    practiceLogin(ctx, 'higher or lower')
    return
  }
  current?.close()
  const panel = openPracticePanel(
    ctx,
    'Higher or lower',
    'f-higher-lower',
    () => {
      if (current === panel) current = null
    },
  )
  current = panel
  void intro(ctx, panel)
}

registerHubItem({
  id: ID,
  icon: '⇅',
  label: 'Higher or lower',
  description: 'Which past answer got more?',
  category: 'play',
  open: openHigherLower,
})

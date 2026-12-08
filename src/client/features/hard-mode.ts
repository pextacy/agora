// Feature "hard-mode": opt-in hard mode toggle (#15) and the game timer (#16).
// - Guess-extra slot: hard-mode switch before the first guess; live clock (+ HARD badge) while playing.
// - Board: "HARD" badge next to the prompt; surplus strike pips hidden while hard mode is chosen.
// - Results-extra slot: "Solved in 1:42" and the hard-mode bonus.
// - Share text: "⚔️ Hard mode (+25%)" and "⏱ Solved in 1:42" (speedrun replaces the timer line
//   with its own on a perfect board).
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessView} from '../../shared/api.ts'
import {
  formatElapsed,
  HARD_MODE_ID,
  HardModeEndpoint,
  type HardModeExtras,
  type HardModeToggleReq,
  type HardModeToggleRsp,
} from '../../shared/features/hard-mode.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = HARD_MODE_ID

let ctxRef: FeatureCtx | null = null
let guessBox: HTMLElement | null = null
let resultsBox: HTMLElement | null = null
let clockText: HTMLElement | null = null
let ticker: ReturnType<typeof setInterval> | undefined
let pending = false
/** serverNow - Date.now() for the latest extras payload (clock skew). */
let skewMs = 0
let lastExtras: HardModeExtras | undefined

function extras(): HardModeExtras | undefined {
  const e = ctxRef?.extras<HardModeExtras>(ID)
  if (e && e !== lastExtras) {
    lastExtras = e
    if (Number.isFinite(e.serverNow)) skewMs = e.serverNow - Date.now()
  }
  return e
}

function view(): GuessView | null {
  return ctxRef?.state()?.guess ?? null
}

/** Hard mode chosen (before the first guess) or locked in (after). */
function isHard(e: HardModeExtras | undefined): boolean {
  return !!e?.signedIn && e.hard
}

function stopTicker(): void {
  if (ticker !== undefined) clearInterval(ticker)
  ticker = undefined
}

function tick(): void {
  const e = lastExtras
  if (!clockText || !e || e.startedAt === null) return
  const ms = Date.now() + skewMs - e.startedAt
  clockText.textContent = formatElapsed(ms)
}

// ------------------------------------------------------------------ toggle

async function setHard(on: boolean, ctx: FeatureCtx): Promise<void> {
  const e = extras()
  if (!e?.signedIn) {
    ctx.toast('Log in to play hard mode.')
    showLoginPrompt()
    return
  }
  if (pending) return
  pending = true
  renderGuessBox()
  const body: HardModeToggleReq = {on}
  const rsp = await ctx.post<HardModeToggleRsp>(HardModeEndpoint.Toggle, body)
  pending = false
  if (!rsp.ok) {
    const code = rsp.error.code
    if (code === 'login_required') showLoginPrompt()
    ctx.toast(rsp.error.error || 'Couldn’t change hard mode.')
    await ctx.refresh()
    return
  }
  ctx.toast(
    rsp.data.hard
      ? `Hard mode on: ${rsp.data.strikes} ${rsp.data.strikes === 1 ? 'strike' : 'strikes'}, +${rsp.data.bonusPct}% score.`
      : 'Hard mode off.',
  )
  // Re-render everything so the strike pips and badge follow the new choice.
  await ctx.refresh()
}

function toggleCard(e: HardModeExtras, ctx: FeatureCtx): HTMLElement {
  const on = isHard(e)
  const strikesWord = (n: number) => `${n} ${n === 1 ? 'strike' : 'strikes'}`
  const descId = 'f-hard-mode-desc'
  const sw = h(
    'button',
    {
      class: `f-hard-mode-switch${on ? ' is-on' : ''}`,
      attrs: {
        type: 'button',
        role: 'switch',
        'aria-checked': String(on),
        'aria-describedby': descId,
        'data-focus': 'switch',
        // Not `disabled`: the switch keeps keyboard focus while the request runs
        // (setHard ignores clicks while pending).
        ...(pending ? {'aria-busy': 'true', 'aria-disabled': 'true'} : {}),
      },
      on: {click: () => void setHard(!on, ctx)},
    },
    h('span', {class: 'f-hard-mode-switch-label', text: 'Hard mode'}),
    h(
      'span',
      {class: 'f-hard-mode-track', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'f-hard-mode-thumb'}),
    ),
  )
  const desc = e.signedIn
    ? `Only ${strikesWord(e.strikes)} instead of ${e.normalStrikes} · +${e.bonusPct}% score. Locks in at your first guess.`
    : `Only ${strikesWord(e.strikes)} · +${e.bonusPct}% score. Log in to play hard mode.`
  return h(
    'div',
    {class: `card f-hard-mode-card${on ? ' is-on' : ''}`},
    h('div', {class: 'f-hard-mode-row'}, sw),
    h('p', {class: 'f-hard-mode-desc muted', text: desc, attrs: {id: descId}}),
  )
}

function clockRow(e: HardModeExtras): HTMLElement {
  clockText = h('span', {class: 'f-hard-mode-time', text: '0:00'})
  return h(
    'div',
    {class: 'f-hard-mode-bar'},
    h(
      'span',
      {
        class: 'f-hard-mode-clock',
        // A ticking live region would be noisy: the label is read on focus only.
        attrs: {role: 'timer', 'aria-live': 'off', 'aria-label': 'Game time'},
      },
      clockText,
    ),
    isHard(e)
      ? h('span', {
          class: 'badge f-hard-mode-badge',
          text: `HARD · ${e.strikes} ${e.strikes === 1 ? 'strike' : 'strikes'}`,
        })
      : null,
  )
}

function renderGuessBox(): void {
  const box = guessBox
  const ctx = ctxRef
  if (!box || !ctx) return
  stopTicker()
  clockText = null
  // Keep keyboard focus across the rebuild (toggle -> pending -> refresh).
  const active = document.activeElement
  const focusKey =
    active instanceof HTMLElement && box.contains(active)
      ? active.dataset.focus
      : undefined
  clear(box)
  const e = extras()
  const v = view()
  if (!e || !v || v.status !== 'playing') {
    box.hidden = true
    return
  }
  if (e.canToggle) {
    box.append(toggleCard(e, ctx))
  } else if (e.startedAt !== null) {
    box.append(clockRow(e))
    tick()
    ticker = setInterval(tick, 1000)
  } else if (isHard(e)) {
    box.append(
      h(
        'div',
        {class: 'f-hard-mode-bar'},
        h('span', {class: 'badge f-hard-mode-badge', text: 'HARD'}),
      ),
    )
  } else {
    box.hidden = true
    return
  }
  box.hidden = false
  if (focusKey) {
    box.querySelector<HTMLElement>(`[data-focus="${focusKey}"]`)?.focus()
  }
}

// ------------------------------------------------------------------ results

function renderResultsBox(): void {
  const box = resultsBox
  if (!box) return
  clear(box)
  const e = extras()
  const v = view()
  if (!e || !v || v.status === 'playing') {
    box.hidden = true
    return
  }
  const lines: HTMLElement[] = []
  if (e.hard && e.locked) {
    const bonus = e.bonus ?? 0
    lines.push(
      h(
        'p',
        {class: 'f-hard-mode-result'},
        h('span', {class: 'badge f-hard-mode-badge', text: 'HARD'}),
        h('span', {
          text:
            bonus > 0
              ? ` Hard mode bonus: +${bonus} pts (${e.bonusPct}%) on the leaderboard.`
              : ` Played on hard mode (${e.strikes} ${e.strikes === 1 ? 'strike' : 'strikes'}).`,
        }),
      ),
    )
  }
  if (lines.length === 0) {
    box.hidden = true
    return
  }
  box.append(h('div', {class: 'card f-hard-mode-summary'}, ...lines))
  box.hidden = false
}

// ------------------------------------------------------------------ board decoration

/** Adds the HARD badge to the board card and hides strike pips hard mode will not allow. */
function decorateBoard(): void {
  const root = document.getElementById('guess')
  if (!root) return
  const card = root.querySelector<HTMLElement>('.card')
  const e = extras()
  const v = view()
  const hard = !!v && isHard(e)
  const existing = card?.querySelector('.f-hard-mode-board-badge')
  if (!card || !hard) {
    existing?.remove()
  } else if (!existing) {
    const badge = h('span', {
      class: 'badge f-hard-mode-badge f-hard-mode-board-badge',
      text: 'HARD',
      attrs: {title: 'Hard mode: fewer strikes, bonus score'},
    })
    const title = card.querySelector('.card-title')
    if (title) title.after(badge)
    else card.prepend(badge)
  }
  // Before the first guess the server still reports the normal strike count; show the hard one.
  const strikes = root.querySelector<HTMLElement>('.strikes')
  if (!strikes || !v || !e) return
  const preview = hard && !e.locked && v.status === 'playing'
  const max = preview ? Math.min(e.strikes, v.strikesMax) : v.strikesMax
  const pips = strikes.querySelectorAll<HTMLElement>('.strike')
  pips.forEach((pip, i) => {
    pip.classList.toggle('f-hard-mode-pip-off', i >= max)
  })
  if (preview) {
    const left = Math.max(0, max - v.strikes)
    strikes.setAttribute(
      'aria-label',
      `${v.strikes} of ${max} strikes used, ${left} left (hard mode)`,
    )
  }
}

function renderAll(): void {
  renderGuessBox()
  renderResultsBox()
  decorateBoard()
}

// ------------------------------------------------------------------ share

function shareLines(e: HardModeExtras): string[] {
  const out: string[] = []
  if (e.hard && e.locked) out.push(`Hard mode (+${e.bonusPct}%)`)
  return out
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    guessBox = h('div', {class: 'f-hard-mode-guess'})
    guessBox.hidden = true
    resultsBox = h('div', {class: 'f-hard-mode-results'})
    resultsBox.hidden = true
    ctx.slots.guessExtra.prepend(guessBox)
    ctx.slots.resultsExtra.prepend(resultsBox)
    // The core re-renders the board after feature hooks run; re-decorate whenever it does.
    const board = document.getElementById('guess')
    if (board && typeof MutationObserver === 'function') {
      new MutationObserver(() => decorateBoard()).observe(board, {
        childList: true,
      })
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') tick()
    })
  },
  onState() {
    renderAll()
  },
  onGuess() {
    renderAll()
  },
  onFinish() {
    renderAll()
  },
  transformShare(text, args) {
    const e = extras()
    const v = view()
    const state = ctxRef?.state()
    if (!e || !v || args.view.status === 'playing') return text
    if (state && state.day !== args.postDay) return text
    const lines = shareLines(e)
    return lines.length > 0 ? `${text}\n${lines.join('\n')}` : text
  },
})

// Feature "hints": a card under the guess board with a hint button (first letter + letter
// count of the top hidden answer, up to 2 per game, 5 points each) and "Reveal the board"
// (give up, with a confirm step). Server: src/server/features/hints.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  type GiveUpReq,
  type GiveUpRsp,
  HINT_COST,
  HINTS_MAX,
  HintsEndpoint,
  type HintsExtras,
  type HintUseRsp,
  type HintView,
} from '../../shared/features/hints.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {emit, type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'hints'

let root: HTMLElement | null = null
let extras: HintsExtras | null = null
/** Post day the cached extras belong to (share text only uses matching data). */
let extrasDay: number | null = null
let confirming = false
let busy = false
/** Index of a hint just received, announced + highlighted once. */
let freshHint: number | null = null

/** "P _ _ _ _   _ _ _ _ _ _ _" style pattern: first letter shown, the rest blanks. */
function pattern(hint: HintView): HTMLElement {
  const words = hint.words.length > 0 ? hint.words : [hint.letters]
  return h(
    'span',
    {class: 'f-hints-pattern', attrs: {'aria-hidden': 'true'}},
    ...words.map((n, wi) =>
      h(
        'span',
        {class: 'f-hints-word'},
        ...Array.from({length: Math.max(1, n)}, (_, i) =>
          h('span', {
            class: `f-hints-cell${wi === 0 && i === 0 ? ' f-hints-cell-first' : ''}`,
            text: wi === 0 && i === 0 ? hint.first : '',
          }),
        ),
      ),
    ),
  )
}

function hintSpeech(hint: HintView): string {
  const rank = hint.rank === null ? 'a removed answer' : `answer #${hint.rank}`
  const words =
    hint.words.length > 1
      ? `, ${hint.words.length} words of ${hint.words.join(' and ')} letters`
      : ''
  const state = hint.found ? ' Found.' : ''
  return `Hint for ${rank}: starts with ${hint.first}, ${plural(hint.letters, 'letter', 'letters')}${words}.${state}`
}

function hintItem(hint: HintView, i: number): HTMLElement {
  const status =
    hint.rank === null
      ? h('span', {class: 'f-hints-status muted', text: 'removed by mods'})
      : hint.found
        ? h('span', {class: 'f-hints-status f-hints-found', text: 'Found'})
        : null
  const li = h(
    'li',
    {
      class: `f-hints-item${hint.found ? ' is-found' : ''}${i === freshHint && !reduceMotion() ? ' f-hints-fresh' : ''}`,
      attrs: {'aria-label': hintSpeech(hint)},
    },
    h('span', {
      class: 'f-hints-rank',
      text: hint.rank === null ? '' : `#${hint.rank}`,
    }),
    pattern(hint),
    h('span', {
      class: 'f-hints-count muted',
      text: plural(hint.letters, 'letter', 'letters'),
    }),
    status,
  )
  return li
}

function hintList(x: HintsExtras): HTMLElement | null {
  if (x.hints.length === 0) return null
  return h(
    'ol',
    {class: 'f-hints-list', attrs: {'aria-label': 'Hints used'}},
    ...x.hints.map((hint, i) => hintItem(hint, i)),
  )
}

function promptLogin(ctx: FeatureCtx, what: string): void {
  ctx.toast(`Log in to ${what}.`)
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('hints: showLoginPrompt failed', err)
  }
}

async function useHint(ctx: FeatureCtx): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'use hints')
    return
  }
  busy = true
  render(ctx)
  const rsp = await ctx.post<HintUseRsp>(HintsEndpoint.Use, {})
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx, 'use hints')
    else ctx.toast(rsp.error.error)
    if (rsp.error.code === 'game_over' || rsp.error.code === 'no_board') {
      await ctx.refresh()
      return
    }
    render(ctx)
    return
  }
  extras = rsp.data.extras
  extrasDay = ctx.state()?.day ?? null
  freshHint = extras.hints.length - 1
  render(ctx)
  freshHint = null
  const hint = rsp.data.hint
  announce(`${hintSpeech(hint)} Costs ${rsp.data.extras.cost} points.`)
  ctx.toast(
    `Starts with “${hint.first}” · ${plural(hint.letters, 'letter', 'letters')}`,
  )
}

async function giveUp(ctx: FeatureCtx): Promise<void> {
  if (busy) return
  if (loggedOut(ctx)) {
    promptLogin(ctx, 'play')
    return
  }
  busy = true
  render(ctx)
  const body: GiveUpReq = {confirm: true}
  const rsp = await ctx.post<GiveUpRsp>(HintsEndpoint.GiveUp, body)
  busy = false
  confirming = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx, 'play')
    else ctx.toast(rsp.error.error)
    if (rsp.error.code === 'game_over' || rsp.error.code === 'no_board') {
      await ctx.refresh()
    } else render(ctx)
    return
  }
  const data = rsp.data
  // Re-render everything from the server (board fully revealed, results shown).
  await ctx.refresh()
  const finish: GuessRsp = {
    result: 'invalid',
    tileIndex: null,
    state: data.state,
    streak: data.streak,
    extras: data.extras,
    finalScore: data.finalScore,
  }
  // Let other features react as they would to a finished game (stats, achievements, sound...).
  emit('onFinish', finish, ctx)
  document.dispatchEvent(new CustomEvent('agora:leaderboard-refresh'))
  const found = data.state.tiles.filter(t => t.found).length
  announce(
    `Board revealed. You found ${found} of ${data.state.tiles.length}, ${data.finalScore} points.`,
  )
  ctx.toast('Board revealed. See you tomorrow.')
  const results = document.getElementById('results')
  results?.scrollIntoView({
    behavior: reduceMotion() ? 'auto' : 'smooth',
    block: 'start',
  })
}

function hintButton(ctx: FeatureCtx, x: HintsExtras): HTMLButtonElement {
  const left = Math.max(0, x.max - x.used)
  const out = loggedOut(ctx)
  const label = busy
    ? 'Getting hint…'
    : left === 0
      ? 'No hints left'
      : `Hint · ${left} left`
  const b = h('button', {
    class: 'btn btn-primary f-hints-btn',
    text: label,
    attrs: {
      type: 'button',
      'aria-describedby': 'f-hints-cost',
      'data-focus': 'hint',
    },
    on: {click: () => void useHint(ctx)},
  })
  // While busy the button stays focusable (aria-disabled; useHint ignores clicks) so
  // keyboard focus survives the re-render.
  if (busy) b.setAttribute('aria-disabled', 'true')
  b.disabled = !busy && !out && !x.canHint
  if (!out && left > 0 && !x.canHint) {
    b.title = 'Every hidden answer already has a hint.'
  }
  return b
}

function confirmPanel(ctx: FeatureCtx): HTMLElement {
  const yes = h('button', {
    class: 'btn btn-primary f-hints-danger',
    text: busy ? 'Revealing…' : 'Reveal & end game',
    attrs: {
      type: 'button',
      'data-focus': 'confirm-yes',
      ...(busy ? {'aria-disabled': 'true'} : {}),
    },
    on: {click: () => void giveUp(ctx)},
  })
  const no = h('button', {
    class: 'btn btn-ghost',
    text: 'Keep playing',
    attrs: {
      type: 'button',
      'data-focus': 'confirm-no',
      ...(busy ? {'aria-disabled': 'true'} : {}),
    },
    on: {
      click: () => {
        if (busy) return
        confirming = false
        render(ctx)
        root?.querySelector<HTMLButtonElement>('.f-hints-reveal')?.focus()
      },
    },
  })
  const panel = h(
    'div',
    {
      class: 'f-hints-confirm stack',
      attrs: {role: 'group', 'aria-labelledby': 'f-hints-confirm-q'},
    },
    h('p', {
      class: 'f-hints-confirm-q',
      text: 'Reveal every answer and end this game as a loss? You keep the points you have; this can’t be undone.',
      attrs: {id: 'f-hints-confirm-q'},
    }),
    h('div', {class: 'row f-hints-actions'}, yes, no),
  )
  panel.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && !busy) {
      ev.stopPropagation()
      confirming = false
      render(ctx)
      root?.querySelector<HTMLButtonElement>('.f-hints-reveal')?.focus()
    }
  })
  return panel
}

function renderPlaying(ctx: FeatureCtx, el: HTMLElement, x: HintsExtras): void {
  const penalty =
    x.used > 0
      ? h('span', {
          class: 'badge f-hints-penalty',
          text: `−${x.penalty} pts`,
          attrs: {title: 'Deducted from your final score'},
        })
      : null
  el.append(
    h(
      'div',
      {class: 'f-hints-head'},
      h('h2', {class: 'card-title', text: 'Stuck?'}),
      penalty,
    ),
    h('p', {
      class: 'muted f-hints-help',
      text: `A hint shows the first letter and length of the top hidden answer. ${HINTS_MAX} per game, ${x.cost} points each.`,
      attrs: {id: 'f-hints-cost'},
    }),
    hintList(x) ?? '',
  )
  if (confirming) {
    el.append(confirmPanel(ctx))
    return
  }
  const reveal = h('button', {
    class: 'btn btn-ghost f-hints-reveal',
    text: 'Reveal the board',
    attrs: {
      type: 'button',
      'aria-haspopup': 'true',
      'data-focus': 'reveal',
      ...(busy ? {'aria-disabled': 'true'} : {}),
    },
    on: {
      click: () => {
        if (busy) return
        if (loggedOut(ctx)) {
          promptLogin(ctx, 'play')
          return
        }
        confirming = true
        render(ctx)
        root
          ?.querySelector<HTMLButtonElement>('.f-hints-confirm .btn-ghost')
          ?.focus()
      },
    },
  })
  el.append(
    h('div', {class: 'row f-hints-actions'}, hintButton(ctx, x), reveal),
  )
}

function renderOver(el: HTMLElement, x: HintsExtras): void {
  const parts: string[] = []
  if (x.gaveUp) parts.push('You revealed the board.')
  if (x.used > 0) {
    parts.push(
      `${plural(x.used, 'hint', 'hints')} used · −${x.penalty} pts on your final score.`,
    )
  }
  el.append(
    h('h2', {class: 'card-title', text: 'Hints'}),
    h('p', {class: 'muted', text: parts.join(' ')}),
    hintList(x) ?? '',
  )
}

/**
 * Re-renders the card and keeps keyboard focus: the control that had focus (matched by
 * its data-focus key) is focused again, falling back to another control of the card
 * when it is gone or disabled (e.g. "No hints left").
 */
function render(ctx: FeatureCtx): void {
  if (!root) return
  const active = document.activeElement
  const key =
    active instanceof HTMLElement && root.contains(active)
      ? (active.dataset.focus ?? '')
      : null
  renderCard(ctx)
  if (key === null || root.hidden) return
  const usable = (el: HTMLButtonElement | null | undefined) =>
    el && !el.disabled ? el : null
  const target =
    usable(
      key
        ? root.querySelector<HTMLButtonElement>(`[data-focus="${key}"]`)
        : null,
    ) ??
    usable(root.querySelector<HTMLButtonElement>('[data-focus="reveal"]')) ??
    usable(root.querySelector<HTMLButtonElement>('[data-focus="hint"]'))
  target?.focus()
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  const s: StateRsp | null = ctx.state()
  clear(root)
  const view = s?.guess ?? null
  const x = extras
  if (!s || !view || !x || view.tiles.length === 0) {
    root.hidden = true
    confirming = false
    return
  }
  const over = view.status !== 'playing'
  if (over) {
    confirming = false
    if (x.used === 0 && !x.gaveUp) {
      root.hidden = true
      return
    }
    renderOver(root, x)
  } else {
    renderPlaying(ctx, root, x)
  }
  root.hidden = false
}

function isExtras(v: unknown): v is HintsExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as HintsExtras).used === 'number' &&
    Array.isArray((v as HintsExtras).hints)
  )
}

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-hints',
      attrs: {'aria-label': 'Hints and give up'},
    })
    root.hidden = true
    ctx.slots.guessExtra.append(root)
  },
  onState(state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    extrasDay = extras ? state.day : null
    render(ctx)
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) {
      extras = v
      extrasDay = ctx.state()?.day ?? null
    } else if (extras && rsp.state.status !== 'playing') {
      extras = {...extras, canHint: false}
    }
    render(ctx)
  },
  transformShare(text, args) {
    const x = extras
    if (!x || extrasDay !== args.postDay) return text
    const lines: string[] = []
    if (x.used > 0) {
      lines.push(
        `${plural(x.used, 'hint', 'hints')} (−${x.used * HINT_COST} pts)`,
      )
    }
    if (x.gaveUp) lines.push('Revealed the board')
    return lines.length > 0 ? `${text}\n${lines.join(' · ')}` : text
  },
})

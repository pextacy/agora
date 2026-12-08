// Feature "ghost-replay": once the game is over, a card under the results (and a "More" hub
// tile) opens a modal that replays the day's top scorer's guesses step by step on a ghost board,
// keeping their relative timing (compressed). With reduced motion the run is shown as a list.
// Server: src/server/features/ghost-replay.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  GhostReplayEndpoint,
  type GhostReplayExtras,
  type GhostReplayRsp,
  type GhostRun,
  type GhostStep,
} from '../../shared/features/ghost-replay.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'ghost-replay'
/** Real gaps between guesses are compressed by this factor... */
const TIME_SCALE = 0.25
/** ...and clamped to this range (ms at 1x), so a long think does not stall the replay. */
const MIN_STEP_MS = 450
const MAX_STEP_MS = 2200
/** Delay for steps whose timing was not recorded. */
const DEFAULT_STEP_MS = 900
const SPEEDS = [1, 2, 4] as const

let root: HTMLElement | null = null
let extras: GhostReplayExtras | null = null
let opening = false

// ------------------------------------------------------------------ pure helpers

/** "1:05" style clock for a millisecond offset. */
export function formatClock(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '–'
  const total = Math.round(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/** Playback delay before step `i` (ms at 1x): the real gap, compressed and clamped. */
export function stepDelay(steps: readonly GhostStep[], i: number): number {
  if (i <= 0) return MIN_STEP_MS
  const t = steps[i]?.t ?? null
  const prev = steps[i - 1]?.t ?? null
  if (t === null || prev === null) return DEFAULT_STEP_MS
  const gap = Math.max(0, t - prev) * TIME_SCALE
  return Math.round(Math.min(MAX_STEP_MS, Math.max(MIN_STEP_MS, gap)))
}

function playerName(run: GhostRun): string {
  if (run.isYou) return 'You'
  return run.username ? `u/${run.username}` : 'The top player'
}

export function stepText(s: GhostStep): string {
  if (s.outcome === 'miss') return `Guess ${s.n}: miss`
  if (s.rank === null) return `Guess ${s.n}: hit an answer mods removed since`
  const share = s.share === null ? '' : ` (${s.share}%)`
  return `Guess ${s.n}: hit #${s.rank} ${s.label ?? ''}${share}`.trim()
}

function summary(run: GhostRun): string {
  const hits = run.steps.filter(s => s.outcome === 'hit').length
  const parts = [
    `${run.score} pts`,
    plural(run.steps.length, 'guess', 'guesses'),
    plural(hits, 'hit', 'hits'),
  ]
  if (run.durationMs !== null) parts.push(`in ${formatClock(run.durationMs)}`)
  return parts.join(' · ')
}

function announce(el: HTMLElement | null, text: string): void {
  if (!el) return
  el.textContent = ''
  setTimeout(() => {
    el.textContent = text
  }, 40)
}

// ------------------------------------------------------------------ replay player

type Player = {el: HTMLElement; stop(): void}

/** Animated ghost board: tiles light up as the run hits them, strikes fill on misses. */
function animatedPlayer(rsp: GhostReplayRsp, run: GhostRun): Player {
  let i = 0
  let playing = false
  let speed: (typeof SPEEDS)[number] = 1
  let timer: ReturnType<typeof setTimeout> | undefined

  const tileEls = new Map<number, HTMLElement>()
  const board = h(
    'ol',
    {
      class: 'f-ghost-replay-board',
      attrs: {'aria-label': `${playerName(run)}: ghost board`},
    },
    ...rsp.tiles.map(t => {
      const li = h(
        'li',
        {class: 'f-ghost-replay-tile'},
        h('span', {class: 'f-ghost-replay-rank', text: `#${t.rank}`}),
        h('span', {class: 'f-ghost-replay-label', text: t.label}),
        h('span', {class: 'f-ghost-replay-share', text: `${t.share}%`}),
      )
      tileEls.set(t.rank, li)
      return li
    }),
  )
  const pips = Array.from({length: Math.max(1, run.strikesMax)}, () =>
    h('span', {class: 'f-ghost-replay-pip', attrs: {'aria-hidden': 'true'}}),
  )
  const strikes = h(
    'div',
    {class: 'f-ghost-replay-strikes'},
    h('span', {class: 'muted', text: 'Strikes'}),
    ...pips,
  )
  const caption = h('p', {
    class: 'f-ghost-replay-caption',
    text: 'Press play to watch the run.',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const bar = h('span', {class: 'f-ghost-replay-bar-fill'})
  const progress = h(
    'div',
    {
      class: 'f-ghost-replay-bar',
      attrs: {
        role: 'progressbar',
        'aria-label': 'Replay progress',
        'aria-valuemin': '0',
        'aria-valuemax': String(run.steps.length),
        'aria-valuenow': '0',
      },
    },
    bar,
  )
  const clock = h('span', {class: 'f-ghost-replay-clock muted', text: '0:00'})

  const playBtn = h('button', {
    class: 'btn btn-primary f-ghost-replay-play',
    text: '▶ Play',
    attrs: {type: 'button'},
  })
  const stepBtn = h('button', {
    class: 'btn btn-ghost',
    text: 'Step ⏭',
    attrs: {type: 'button', 'aria-label': 'Next guess'},
  })
  const restartBtn = h('button', {
    class: 'btn btn-ghost',
    text: '↺ Restart',
    attrs: {type: 'button'},
  })
  const speedBtn = h('button', {
    class: 'btn btn-ghost f-ghost-replay-speed',
    text: '1×',
    attrs: {type: 'button', 'aria-label': 'Playback speed 1×'},
  })

  function paint(): void {
    let misses = 0
    const hit = new Set<number>()
    for (const s of run.steps.slice(0, i)) {
      if (s.outcome === 'miss') misses++
      else if (s.rank !== null) hit.add(s.rank)
    }
    const latest = run.steps[i - 1]
    for (const [rank, el] of tileEls) {
      el.classList.toggle('is-hit', hit.has(rank))
      el.classList.toggle(
        'is-fresh',
        latest?.outcome === 'hit' && latest.rank === rank,
      )
    }
    pips.forEach((p, k) => {
      p.classList.toggle('is-struck', k < misses)
      p.classList.toggle(
        'is-fresh',
        latest?.outcome === 'miss' && k === misses - 1,
      )
    })
    bar.style.width = `${run.steps.length ? (i / run.steps.length) * 100 : 0}%`
    progress.setAttribute('aria-valuenow', String(i))
    clock.textContent = formatClock(latest?.t ?? (i === 0 ? 0 : null))
    const done = i >= run.steps.length
    playBtn.textContent = playing ? '⏸ Pause' : done ? '↺ Replay' : '▶ Play'
    playBtn.setAttribute('aria-pressed', playing ? 'true' : 'false')
    stepBtn.disabled = done
  }

  function show(): void {
    paint()
    const s = run.steps[i - 1]
    if (!s) return
    const end =
      i >= run.steps.length
        ? ` Final: ${run.score} points, ${run.status === 'won' ? 'board cleared' : 'out of strikes'}.`
        : ''
    announce(caption, `${stepText(s)}.${end}`)
  }

  function clearTimer(): void {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  function schedule(): void {
    clearTimer()
    if (!playing) return
    if (i >= run.steps.length) {
      playing = false
      paint()
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      i++
      show()
      schedule()
    }, stepDelay(run.steps, i) / speed)
  }

  playBtn.addEventListener('click', () => {
    if (playing) {
      playing = false
      clearTimer()
      paint()
      return
    }
    if (i >= run.steps.length) i = 0
    playing = true
    paint()
    schedule()
  })
  stepBtn.addEventListener('click', () => {
    playing = false
    clearTimer()
    if (i < run.steps.length) i++
    show()
  })
  restartBtn.addEventListener('click', () => {
    clearTimer()
    i = 0
    playing = true
    caption.textContent = 'Replaying from the start.'
    paint()
    schedule()
  })
  speedBtn.addEventListener('click', () => {
    const k = SPEEDS.indexOf(speed)
    speed = SPEEDS[(k + 1) % SPEEDS.length] ?? 1
    speedBtn.textContent = `${speed}×`
    speedBtn.setAttribute('aria-label', `Playback speed ${speed}×`)
    if (playing) schedule()
  })

  const el = h(
    'div',
    {class: 'f-ghost-replay-player stack'},
    board,
    strikes,
    h('div', {class: 'f-ghost-replay-progress'}, progress, clock),
    caption,
    h(
      'div',
      {class: 'row f-ghost-replay-controls'},
      playBtn,
      stepBtn,
      restartBtn,
      speedBtn,
    ),
  )
  paint()
  return {
    el,
    stop() {
      playing = false
      clearTimer()
    },
  }
}

/** Static list of the run (reduced motion, or on request). */
function listView(run: GhostRun): HTMLElement {
  if (run.steps.length === 0) {
    return h('p', {class: 'muted', text: 'No guesses were recorded.'})
  }
  return h(
    'ol',
    {
      class: 'f-ghost-replay-list',
      attrs: {'aria-label': `${playerName(run)}: guesses in order`},
    },
    ...run.steps.map(s =>
      h(
        'li',
        {
          class: `f-ghost-replay-step ${s.outcome === 'hit' ? 'is-hit' : 'is-miss'}`,
        },
        h('span', {class: 'f-ghost-replay-step-n', text: String(s.n)}),
        h('span', {
          class: 'f-ghost-replay-step-mark',
          text: s.outcome === 'hit' ? '✓' : '✗',
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: 'f-ghost-replay-step-text',
          text:
            s.outcome === 'miss'
              ? 'Miss'
              : s.rank === null
                ? 'Hit (answer removed by mods)'
                : `#${s.rank} ${s.label ?? ''}`,
        }),
        h('span', {
          class: 'f-ghost-replay-step-t muted',
          text: formatClock(s.t),
          attrs: {
            'aria-label':
              s.t === null ? 'time unknown' : `at ${formatClock(s.t)}`,
          },
        }),
      ),
    ),
  )
}

// ------------------------------------------------------------------ modal

function renderReplay(
  body: HTMLElement,
  rsp: GhostReplayRsp,
  stopRef: {stop: () => void},
): void {
  clear(body)
  const ghost = rsp.ghost
  if (!ghost || ghost.steps.length === 0) {
    body.append(
      h('p', {
        class: 'muted',
        text: 'No replay yet: the top run of this board was not recorded. Check back after more players finish.',
      }),
    )
    return
  }
  const runs: GhostRun[] = [ghost]
  if (rsp.you && !ghost.isYou && rsp.you.steps.length > 0) runs.push(rsp.you)
  let current = 0
  let asList = reduceMotion()

  const head = h('div', {class: 'f-ghost-replay-head'})
  const stage = h('div', {class: 'f-ghost-replay-stage'})
  const tabs =
    runs.length > 1
      ? h(
          'div',
          {
            class: 'f-ghost-replay-tabs',
            attrs: {role: 'group', 'aria-label': 'Whose run to watch'},
          },
          ...runs.map((r, k) =>
            h('button', {
              class: 'btn btn-ghost f-ghost-replay-tab',
              text: r.isYou ? 'Your run' : 'Top player',
              attrs: {type: 'button', 'data-run': String(k)},
              on: {
                click: () => {
                  current = k
                  draw()
                },
              },
            }),
          ),
        )
      : null
  const modeBtn = reduceMotion()
    ? null
    : h('button', {
        class: 'btn btn-ghost f-ghost-replay-mode',
        attrs: {type: 'button'},
        on: {
          click: () => {
            asList = !asList
            draw()
          },
        },
      })

  function draw(): void {
    stopRef.stop()
    const run = runs[current] ?? ghost
    if (!run) return
    clear(head)
    head.append(
      h('p', {
        class: 'f-ghost-replay-who',
        text: run.isYou
          ? ghost?.isYou
            ? '🏆 You are today’s top scorer. Here is your run.'
            : 'Your run'
          : `👻 ${playerName(run)}: top score today`,
      }),
      h('p', {class: 'muted f-ghost-replay-sum', text: summary(run)}),
    )
    if (tabs) {
      for (const b of tabs.querySelectorAll<HTMLButtonElement>('button')) {
        b.setAttribute(
          'aria-pressed',
          b.dataset.run === String(current) ? 'true' : 'false',
        )
      }
    }
    if (modeBtn) {
      modeBtn.textContent = asList ? '▶ Watch replay' : '☰ Show as list'
    }
    clear(stage)
    if (asList) {
      stopRef.stop = () => {}
      stage.append(listView(run))
    } else {
      const p = animatedPlayer(rsp, run)
      stopRef.stop = p.stop
      stage.append(p.el)
    }
  }

  body.append(
    head,
    tabs ?? '',
    stage,
    modeBtn ? h('div', {class: 'row f-ghost-replay-foot'}, modeBtn) : '',
  )
  draw()
}

async function openReplay(ctx: FeatureCtx): Promise<void> {
  const s: StateRsp | null = ctx.state()
  if (s?.username === null) {
    ctx.toast('Log in to watch the ghost replay.')
    try {
      showLoginPrompt()
    } catch (err) {
      console.error('ghost-replay: showLoginPrompt failed', err)
    }
    return
  }
  if (opening) return
  opening = true
  const stopRef = {stop: () => {}}
  const body = h(
    'div',
    {class: 'f-ghost-replay stack', attrs: {'aria-busy': 'true'}},
    h('p', {class: 'muted', text: 'Loading the replay…'}),
  )
  let closed = false
  ctx.openModal('Ghost replay', body, {
    wide: true,
    onClose: () => {
      closed = true
      stopRef.stop()
    },
  })
  try {
    const rsp = await ctx.get<GhostReplayRsp>(GhostReplayEndpoint.Top)
    if (closed) return
    body.removeAttribute('aria-busy')
    if (!rsp.ok) {
      clear(body)
      body.append(h('p', {class: 'muted', text: rsp.error.error}))
      if (rsp.error.code === 'login_required') {
        try {
          showLoginPrompt()
        } catch (err) {
          console.error('ghost-replay: showLoginPrompt failed', err)
        }
      }
      return
    }
    renderReplay(body, rsp.data, stopRef)
    body.querySelector<HTMLButtonElement>('button')?.focus()
  } finally {
    opening = false
  }
}

// ------------------------------------------------------------------ results card

function finished(ctx: FeatureCtx): boolean {
  const g = ctx.state()?.guess
  return !!g && g.status !== 'playing'
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  clear(root)
  const x = extras
  if (!x?.available || !finished(ctx)) {
    root.hidden = true
    return
  }
  const who = x.isYou
    ? 'You have the top score today. Watch your own run back.'
    : `See how ${x.username ? `u/${x.username}` : 'the top player'} scored ${x.score ?? 0} points in ${plural(x.steps, 'guess', 'guesses')}.`
  root.append(
    h('h2', {class: 'card-title', text: '👻 Ghost replay'}),
    h('p', {class: 'muted f-ghost-replay-help', text: who}),
    h('button', {
      class: 'btn btn-primary f-ghost-replay-open',
      text: x.isYou ? 'Watch your run' : 'Watch the replay',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {click: () => void openReplay(ctx)},
    }),
  )
  root.hidden = false
}

function isExtras(v: unknown): v is GhostReplayExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as GhostReplayExtras).available === 'boolean' &&
    typeof (v as GhostReplayExtras).steps === 'number'
  )
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '👻',
  label: 'Ghost replay',
  description: 'Watch the top scorer’s run',
  visible: ctx => !!extras?.available && finished(ctx),
  open: ctx => void openReplay(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-ghost-replay-card',
      attrs: {'aria-label': 'Ghost replay'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    renderCard(ctx)
  },
  onGuess(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (isExtras(v)) extras = v
    renderCard(ctx)
  },
})

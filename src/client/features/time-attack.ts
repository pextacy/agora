// Feature "time-attack": a practice panel behind the hub ("✦ More" → Time attack). The player
// gets a random past board and 60 seconds to find as many answers as they can, with unlimited
// misses; every guess is checked by the server (which keeps the answers). Personal bests per
// board are shown on the intro screen. No effect on streaks or leaderboards.
// Server: src/server/features/time-attack.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {ErrorRsp} from '../../shared/api.ts'
import {
  formatClearTime,
  formatClock,
  TIME_ATTACK_DURATION_MS,
  TIME_ATTACK_GUESS_MAX,
  type TimeAttackBest,
  TimeAttackEndpoint,
  type TimeAttackFinishReq,
  type TimeAttackGuessReq,
  type TimeAttackGuessRsp,
  type TimeAttackMeRsp,
  type TimeAttackResult,
  type TimeAttackStartReq,
  type TimeAttackStartRsp,
  type TimeAttackTile,
} from '../../shared/features/time-attack.ts'
import {plural} from '../../shared/util.ts'
import {announceIn, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import type {FeatureCtx} from './registry.ts'
import {loggedOut} from './registry.ts'

const ID = 'time-attack'
/** Seconds left at which the clock is announced to screen readers. */
const ANNOUNCE_AT = [30, 10, 5]
/** Wrong guesses listed under the input. */
const MISSES_SHOWN = 6
const TICK_MS = 200

type Run = {
  start: TimeAttackStartRsp
  tiles: TimeAttackTile[]
  score: number
  found: number
  misses: string[]
  /** performance.now() at which the clock reaches 0. */
  deadline: number
  timer: ReturnType<typeof setInterval> | undefined
  queue: string[]
  sending: boolean
  ending: boolean
  announced: Set<number>
  els: {
    clock: HTMLElement
    bar: HTMLElement
    score: HTMLElement
    tiles: HTMLOListElement
    misses: HTMLElement
    input: HTMLInputElement
    submit: HTMLButtonElement
    quit: HTMLButtonElement
  }
}

let root: HTMLElement | null = null
let live: HTMLElement | null = null
let closeModal: (() => void) | null = null
let run: Run | null = null
/** Bumped on every open/close so stale responses are ignored. */
let generation = 0

// ------------------------------------------------------------------ small helpers

function announce(text: string): void {
  announceIn(live, text)
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to play time attack.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('time-attack: showLoginPrompt failed', err)
  }
}

function showError(ctx: FeatureCtx, e: ErrorRsp): void {
  if (e.code === 'login_required') promptLogin(ctx)
  else ctx.toast(e.error)
}

function stopTimer(): void {
  if (run?.timer !== undefined) clearInterval(run.timer)
  if (run) run.timer = undefined
}

function btn(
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

function tileItem(t: TimeAttackTile, revealed: boolean): HTMLLIElement {
  const hidden = t.label === null
  const label = hidden
    ? `Answer #${t.rank}, hidden`
    : `Answer #${t.rank}: ${t.label}, ${t.share}%${t.found ? ', found' : revealed ? ', missed' : ''}`
  return h(
    'li',
    {
      class: `f-time-attack-tile${t.found ? ' is-found' : ''}${!hidden && !t.found ? ' is-missed' : ''}`,
      attrs: {'aria-label': label, 'data-rank': String(t.rank)},
    },
    h('span', {class: 'f-time-attack-rank', text: `#${t.rank}`}),
    h('span', {
      class: 'f-time-attack-label',
      text: hidden ? '?' : (t.label ?? ''),
    }),
    hidden
      ? null
      : h('span', {class: 'f-time-attack-share', text: `${t.share}%`}),
  )
}

function seededNote(seeded: boolean): HTMLElement | null {
  return seeded
    ? h('p', {
        class: 'muted f-time-attack-note',
        text: 'This board was built from sample answers, not real votes.',
      })
    : null
}

function setBody(...children: (HTMLElement | null)[]): void {
  if (!root) return
  clear(root)
  for (const c of children) if (c) root.append(c)
  if (live) root.append(live)
}

// ------------------------------------------------------------------ intro

function bestLine(b: TimeAttackBest): string {
  const clearPart =
    b.clearMs !== null ? ` · cleared in ${formatClearTime(b.clearMs)}` : ''
  return `${b.score} pts · ${b.found}/${b.tiles} found${clearPart}`
}

function renderIntro(
  ctx: FeatureCtx,
  me: TimeAttackMeRsp | null,
  loading: boolean,
): void {
  const available = me?.available ?? true
  const start = btn(
    loading ? 'Loading…' : 'Start a random board',
    'btn-primary f-time-attack-start',
    () => void startRun(ctx, {}),
    {'data-focus': 'start'},
  )
  start.disabled = loading || !available
  const intro = h(
    'div',
    {class: 'stack f-time-attack-intro'},
    h('p', {
      text: `Find as many answers as you can on a past board in ${TIME_ATTACK_DURATION_MS / 1000} seconds. Misses are free, so keep typing.`,
    }),
    h('p', {
      class: 'muted f-time-attack-note',
      text: 'Practice only: no effect on your streak or the leaderboards.',
    }),
    available
      ? null
      : h('p', {
          class: 'f-time-attack-empty',
          text: 'There are no past boards yet. Time attack opens after a few days of play.',
        }),
    start,
  )
  let bestsEl: HTMLElement | null = null
  if (me && me.bests.length > 0) {
    bestsEl = h(
      'section',
      {class: 'stack f-time-attack-bests', attrs: {'aria-label': 'Your bests'}},
      h('h3', {
        class: 'f-time-attack-h',
        text: `Your bests · ${plural(me.played, 'run', 'runs')}`,
      }),
      h(
        'ul',
        {class: 'f-time-attack-best-list'},
        ...me.bests.map(b =>
          h(
            'li',
            {class: 'f-time-attack-best'},
            h(
              'div',
              {class: 'f-time-attack-best-text'},
              h('span', {class: 'f-time-attack-best-prompt', text: b.prompt}),
              h('span', {class: 'muted', text: bestLine(b)}),
            ),
            btn(
              'Retry',
              'btn-ghost f-time-attack-retry',
              () => void startRun(ctx, {day: b.day}),
              {'aria-label': `Retry “${b.prompt}”`},
            ),
          ),
        ),
      ),
    )
  }
  setBody(intro, bestsEl)
  if (!loading) start.focus()
}

async function showIntro(ctx: FeatureCtx): Promise<void> {
  const gen = generation
  renderIntro(ctx, null, true)
  const rsp = await ctx.get<TimeAttackMeRsp>(TimeAttackEndpoint.Me)
  if (gen !== generation) return
  if (!rsp.ok) {
    showError(ctx, rsp.error)
    renderIntro(ctx, null, false)
    return
  }
  renderIntro(ctx, rsp.data, false)
}

// ------------------------------------------------------------------ playing

async function startRun(
  ctx: FeatureCtx,
  req: TimeAttackStartReq,
): Promise<void> {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const gen = generation
  const startBtn = root?.querySelector<HTMLButtonElement>(
    '.f-time-attack-start',
  )
  if (startBtn) {
    startBtn.disabled = true
    startBtn.textContent = 'Picking a board…'
  }
  const rsp = await ctx.post<TimeAttackStartRsp>(TimeAttackEndpoint.Start, req)
  if (gen !== generation) return
  if (!rsp.ok) {
    showError(ctx, rsp.error)
    await showIntro(ctx)
    return
  }
  renderPlaying(ctx, rsp.data)
}

function updateClock(r: Run): number {
  const left = Math.max(0, r.deadline - performance.now())
  r.els.clock.textContent = formatClock(left)
  const frac = Math.max(0, Math.min(1, left / r.start.durationMs))
  r.els.bar.style.transform = `scaleX(${frac})`
  r.els.clock.classList.toggle('is-low', left <= 10_000)
  return left
}

function updateScore(r: Run): void {
  r.els.score.textContent = `${r.score} pts · ${r.found}/${r.tiles.length}`
}

function renderMisses(r: Run): void {
  clear(r.els.misses)
  const shown = r.misses.slice(-MISSES_SHOWN).reverse()
  for (const m of shown) {
    r.els.misses.append(h('li', {class: 'f-time-attack-miss', text: m}))
  }
  r.els.misses.hidden = shown.length === 0
}

function renderPlaying(ctx: FeatureCtx, start: TimeAttackStartRsp): void {
  stopTimer()
  const clock = h('span', {
    class: 'f-time-attack-clock',
    text: formatClock(start.remainingMs),
    attrs: {role: 'timer', 'aria-label': 'Time left'},
  })
  const bar = h('span', {class: 'f-time-attack-bar-fill'})
  const score = h('span', {class: 'f-time-attack-score'})
  const tiles = h(
    'ol',
    {class: 'f-time-attack-tiles', attrs: {'aria-label': 'Answers'}},
    ...start.tiles.map(t => tileItem(t, false)),
  )
  const misses = h('ul', {
    class: 'f-time-attack-misses',
    attrs: {'aria-label': 'Recent misses'},
  })
  misses.hidden = true
  const input = h('input', {
    class: 'guess-input f-time-attack-input',
    attrs: {
      type: 'text',
      maxlength: String(TIME_ATTACK_GUESS_MAX),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      enterkeyhint: 'send',
      placeholder: 'Type a guess…',
      'aria-label': `Guess an answer to: ${start.prompt}`,
    },
  })
  const submit = h('button', {
    class: 'btn btn-primary',
    text: 'Guess',
    attrs: {type: 'submit'},
  })
  const quit = btn('End run', 'btn-ghost f-time-attack-quit', () => {
    void endRun(ctx, 'quit')
  })
  const form = h(
    'form',
    {class: 'guess-form f-time-attack-form', attrs: {novalidate: ''}},
    input,
    submit,
  )
  const r: Run = {
    start,
    tiles: start.tiles.map(t => ({...t})),
    score: 0,
    found: 0,
    misses: [],
    deadline: performance.now() + start.remainingMs,
    timer: undefined,
    queue: [],
    sending: false,
    ending: false,
    announced: new Set(),
    els: {clock, bar, score, tiles, misses, input, submit, quit},
  }
  run = r
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const text = input.value.trim()
    if (!text || r.ending) return
    input.value = ''
    r.queue.push(text)
    void pump(ctx, r)
  })
  const prev = start.best
  setBody(
    h(
      'div',
      {class: 'stack f-time-attack-play'},
      h(
        'div',
        {class: 'f-time-attack-top'},
        clock,
        score,
        prev
          ? h('span', {
              class: 'badge f-time-attack-pb',
              text: `Best ${prev.score}`,
              attrs: {title: `Your best on this board: ${bestLine(prev)}`},
            })
          : null,
      ),
      h(
        'div',
        {class: 'f-time-attack-bar', attrs: {'aria-hidden': 'true'}},
        bar,
      ),
      h('p', {class: 'f-time-attack-prompt', text: start.prompt}),
      seededNote(start.seeded),
      form,
      misses,
      tiles,
      h('div', {class: 'row f-time-attack-actions'}, quit),
    ),
  )
  updateScore(r)
  updateClock(r)
  announce(
    `Go. ${formatClock(start.remainingMs)} on the clock. ${plural(start.tiles.length, 'answer', 'answers')} to find.`,
  )
  input.focus()
  r.timer = setInterval(() => {
    if (run !== r) return
    const left = updateClock(r)
    const secs = Math.ceil(left / 1000)
    for (const at of ANNOUNCE_AT) {
      if (secs <= at && secs > 0 && !r.announced.has(at)) {
        r.announced.add(at)
        announce(`${at} seconds left.`)
      }
    }
    if (left <= 0) void endRun(ctx, 'time')
  }, TICK_MS)
}

function revealTile(r: Run, index: number, tile: TimeAttackTile): void {
  r.tiles[index] = tile
  const old = r.els.tiles.children[index]
  const next = tileItem(tile, false)
  if (!reduceMotion()) next.classList.add('f-time-attack-pop')
  if (old) old.replaceWith(next)
}

function flashInput(r: Run, cls: string): void {
  if (reduceMotion()) return
  const el = r.els.input
  el.classList.remove(cls)
  // Restart the animation.
  void el.offsetWidth
  el.classList.add(cls)
}

/** Sends queued guesses one at a time, in order. */
async function pump(ctx: FeatureCtx, r: Run): Promise<void> {
  if (r.sending) return
  r.sending = true
  try {
    while (r.queue.length > 0 && run === r) {
      const guess = r.queue.shift() ?? ''
      const body: TimeAttackGuessReq = {sessionId: r.start.sessionId, guess}
      const rsp = await ctx.post<TimeAttackGuessRsp>(
        TimeAttackEndpoint.Guess,
        body,
      )
      if (run !== r) return
      if (!rsp.ok) {
        if (rsp.error.code === 'not_found') {
          ctx.toast(rsp.error.error)
          stopTimer()
          run = null
          await showIntro(ctx)
          return
        }
        showError(ctx, rsp.error)
        continue
      }
      applyGuess(r, guess, rsp.data)
      if (rsp.data.done) {
        stopTimer()
        r.queue.length = 0
        showResults(ctx, rsp.data.done)
        return
      }
    }
  } finally {
    r.sending = false
  }
  if (r.ending && run === r) await finish(ctx, r)
}

function applyGuess(r: Run, guess: string, d: TimeAttackGuessRsp): void {
  r.score = d.score
  r.found = d.found
  // Resync with the server clock when they drift apart (tab throttled, slow network).
  const serverDeadline = performance.now() + d.remainingMs
  if (!d.done && Math.abs(serverDeadline - r.deadline) > 750) {
    r.deadline = serverDeadline
  }
  switch (d.result) {
    case 'hit':
      if (d.tileIndex !== null && d.tile) revealTile(r, d.tileIndex, d.tile)
      flashInput(r, 'f-time-attack-hit')
      announce(
        d.tile
          ? `Found ${d.tile.label}, number ${d.tile.rank}, ${d.tile.share}%.`
          : 'Found one.',
      )
      break
    case 'miss':
      r.misses.push(guess)
      renderMisses(r)
      flashInput(r, 'f-time-attack-wrong')
      announce(`No match for ${guess}.`)
      break
    case 'repeat':
      announce(
        d.tileIndex !== null
          ? `Already found ${d.tile?.label ?? 'that one'}.`
          : `Already tried ${guess}.`,
      )
      break
    case 'invalid':
      announce('That guess couldn’t be used.')
      break
    case 'expired':
      break
  }
  updateScore(r)
}

async function finish(ctx: FeatureCtx, r: Run): Promise<void> {
  const body: TimeAttackFinishReq = {sessionId: r.start.sessionId}
  const rsp = await ctx.post<TimeAttackResult>(TimeAttackEndpoint.Finish, body)
  if (run !== r) return
  if (!rsp.ok) {
    showError(ctx, rsp.error)
    run = null
    await showIntro(ctx)
    return
  }
  showResults(ctx, rsp.data)
}

async function endRun(ctx: FeatureCtx, why: 'time' | 'quit'): Promise<void> {
  const r = run
  if (!r || r.ending) return
  r.ending = true
  stopTimer()
  r.els.input.disabled = true
  r.els.submit.disabled = true
  r.els.quit.disabled = true
  if (why === 'time') {
    // Guesses typed after the clock ran out do not count.
    r.queue.length = 0
    r.els.clock.textContent = '0:00'
    r.els.bar.style.transform = 'scaleX(0)'
    announce('Time’s up.')
  }
  // pump() finishes the run itself once the in-flight guess has returned.
  if (!r.sending) await finish(ctx, r)
}

// ------------------------------------------------------------------ results

function headline(res: TimeAttackResult): string {
  if (res.reason === 'cleared') {
    return `Board cleared in ${formatClearTime(res.elapsedMs)}!`
  }
  if (res.reason === 'time') return 'Time’s up.'
  return 'Run ended'
}

function showResults(ctx: FeatureCtx, res: TimeAttackResult): void {
  stopTimer()
  run = null
  const prev = res.previousBest
  const pb = res.newBest
    ? h('p', {
        class: 'f-time-attack-newbest',
        text:
          prev && prev.found > 0
            ? `New personal best (was ${prev.score} pts)`
            : 'New personal best',
      })
    : res.best && res.best.found > 0
      ? h('p', {
          class: 'muted',
          text: `Your best on this board: ${bestLine(res.best)}`,
        })
      : null
  const again = btn(
    'Another board',
    'btn-primary',
    () => void startRun(ctx, {exclude: res.day}),
    {'data-focus': 'again'},
  )
  const retry = btn(
    'Retry this board',
    'btn-ghost',
    () => void startRun(ctx, {day: res.day}),
  )
  const back = btn('Your bests', 'btn-ghost', () => void showIntro(ctx))
  setBody(
    h(
      'div',
      {class: 'stack f-time-attack-results'},
      h('h3', {class: 'f-time-attack-h', text: headline(res)}),
      h('p', {class: 'f-time-attack-prompt', text: res.prompt}),
      seededNote(res.seeded),
      h(
        'p',
        {class: 'f-time-attack-final'},
        h('strong', {
          class: 'f-time-attack-final-score',
          text: `${res.score}`,
        }),
        ` of ${res.maxScore} pts · ${res.found}/${res.total} found · ${plural(res.misses, 'miss', 'misses')}`,
      ),
      pb,
      h(
        'ol',
        {class: 'f-time-attack-tiles', attrs: {'aria-label': 'All answers'}},
        ...res.tiles.map(t => tileItem(t, true)),
      ),
      h('div', {class: 'row f-time-attack-actions'}, again, retry, back),
    ),
  )
  announce(
    `${headline(res)} ${res.score} points, ${res.found} of ${res.total} found.${res.newBest ? ' New personal best.' : ''}`,
  )
  again.focus()
}

// ------------------------------------------------------------------ open / close

function onClose(ctx: FeatureCtx): void {
  generation++
  const r = run
  stopTimer()
  run = null
  root = null
  live = null
  closeModal = null
  if (r && !r.ending) {
    // Closing mid-run ends it so the score still counts toward the personal best.
    const body: TimeAttackFinishReq = {sessionId: r.start.sessionId}
    void ctx
      .post<TimeAttackResult>(TimeAttackEndpoint.Finish, body)
      .then(rsp => {
        if (rsp.ok && rsp.data.newBest) {
          ctx.toast(`New time-attack best: ${rsp.data.score} pts`)
        }
      })
      .catch((err: unknown) => {
        console.error('time-attack: finish on close failed', err)
      })
  }
}

export function openTimeAttack(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  closeModal?.()
  generation++
  live = h('div', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'},
  })
  root = h('div', {class: 'f-time-attack'})
  closeModal = ctx.openModal('Time attack', root, {
    onClose: () => onClose(ctx),
  })
  void showIntro(ctx)
}

registerHubItem({
  id: ID,
  category: 'play',
  icon: '',
  label: 'Time attack',
  description: '60 seconds on a past board',
  open: openTimeAttack,
})

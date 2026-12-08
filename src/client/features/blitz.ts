// Feature "blitz": hub panel ("✦ More" → Blitz). 60 seconds on one past board: answers come one
// at a time and the player calls each "On the board" or "Not on it" (buttons, or the Y and N
// keys). The server holds the truth and scores every call. Practice only.
// Server: src/server/features/blitz.ts.
import {
  type BlitzAnswerReq,
  type BlitzAnswerRsp,
  BlitzEndpoint,
  type BlitzItem,
  type BlitzMeRsp,
  type BlitzResult,
  type BlitzStartRsp,
  formatBlitzClock,
} from '../../shared/features/blitz.ts'
import {h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {
  openPracticePanel,
  type PracticePanel,
  practiceBtn,
  practiceError,
  practiceLogin,
  practiceNote,
  practiceRetry,
} from './higher-lower.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut} from './registry.ts'

const ID = 'blitz'
const NAME = 'blitz'
const TICK_MS = 200
const ANNOUNCE_AT = [30, 10]

type Round = {
  panel: PracticePanel
  start: BlitzStartRsp
  item: BlitzItem
  score: number
  wrong: number
  deadline: number
  timer: ReturnType<typeof setInterval> | undefined
  busy: boolean
  ended: boolean
  announced: Set<number>
  els: {
    clock: HTMLElement
    bar: HTMLElement
    score: HTMLElement
    card: HTMLElement
    yes: HTMLButtonElement
    no: HTMLButtonElement
  }
}

let current: PracticePanel | null = null
let round: Round | null = null

function stop(r: Round): void {
  if (r.timer !== undefined) clearInterval(r.timer)
  r.timer = undefined
}

function renderResult(
  ctx: FeatureCtx,
  panel: PracticePanel,
  res: BlitzResult,
): void {
  if (round) stop(round)
  round = null
  const again = practiceBtn('Play again', 'btn-primary', () => {
    again.disabled = true
    void start(ctx, again)
  })
  const head =
    res.reason === 'deck'
      ? 'You went through every card.'
      : res.reason === 'time'
        ? 'Time.'
        : 'Round ended.'
  const line = `${res.score} right, ${res.wrong} wrong, out of ${res.total} cards.`
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('h3', {class: 'f-blitz-h', text: head}),
      h('p', {class: 'f-blitz-final', text: line}),
      res.newBest
        ? h('p', {class: 'f-blitz-best', text: 'New personal best.'})
        : h('p', {class: 'muted', text: `Your best: ${res.stats.best} right.`}),
      h('p', {class: 'f-blitz-prompt', text: res.prompt}),
      h(
        'ol',
        {class: 'f-blitz-tiles', attrs: {'aria-label': 'The board'}},
        ...res.tiles.map(t =>
          h(
            'li',
            {class: 'f-blitz-tile'},
            h('span', {text: t.label}),
            h('span', {class: 'f-blitz-share', text: `${t.share}%`}),
          ),
        ),
      ),
      h('div', {class: 'row'}, again),
    ),
  )
  panel.announce(`${head} ${line}${res.newBest ? ' New personal best.' : ''}`)
  again.focus()
}

function updateClock(r: Round): number {
  const left = Math.max(0, r.deadline - performance.now())
  r.els.clock.textContent = formatBlitzClock(left)
  r.els.clock.classList.toggle('is-low', left <= 10_000)
  r.els.bar.style.transform = `scaleX(${Math.max(0, Math.min(1, left / r.start.durationMs))})`
  return left
}

function showItem(r: Round): void {
  r.els.card.textContent = r.item.text
  r.els.card.setAttribute(
    'aria-label',
    `Card ${r.item.index + 1} of ${r.start.total}: ${r.item.text}`,
  )
  r.els.score.textContent = `${r.score} right · ${r.wrong} wrong`
}

function flash(r: Round, right: boolean): void {
  if (reduceMotion()) return
  const el = r.els.card
  el.classList.remove('is-right', 'is-wrong')
  // Restart the animation on the same element.
  void el.offsetWidth
  el.classList.add(right ? 'is-right' : 'is-wrong')
}

async function call(
  ctx: FeatureCtx,
  r: Round,
  onBoard: boolean,
): Promise<void> {
  if (r.busy || r.ended) return
  r.busy = true
  const body: BlitzAnswerReq = {
    sessionId: r.start.sessionId,
    index: r.item.index,
    onBoard,
  }
  const rsp = await ctx.post<BlitzAnswerRsp>(BlitzEndpoint.Answer, body)
  if (!r.panel.alive() || round !== r) return
  r.busy = false
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    return
  }
  const d = rsp.data
  r.score = d.score
  r.wrong = d.wrong
  if (d.result !== 'expired') {
    const said = `${r.item.text}: ${d.wasOnBoard ? 'on the board' : 'not on it'}.`
    r.panel.announce(d.result === 'right' ? `Right. ${said}` : `Wrong. ${said}`)
    flash(r, d.result === 'right')
  }
  if (d.done) {
    r.ended = true
    renderResult(ctx, r.panel, d.done)
    return
  }
  if (d.next) {
    r.item = d.next
    showItem(r)
  }
}

async function end(ctx: FeatureCtx, r: Round): Promise<void> {
  if (r.ended) return
  r.ended = true
  stop(r)
  const rsp = await ctx.post<BlitzResult>(BlitzEndpoint.End, {
    sessionId: r.start.sessionId,
  })
  if (!r.panel.alive() || round !== r) return
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    // Not saved yet: allow a retry (and the close handler's own End call).
    r.ended = false
    practiceRetry(r.panel, 'Couldn’t save your result.', () => void end(ctx, r))
    return
  }
  renderResult(ctx, r.panel, rsp.data)
}

function renderPlaying(
  ctx: FeatureCtx,
  panel: PracticePanel,
  s: BlitzStartRsp,
): void {
  const yes = practiceBtn('On the board', 'btn-primary f-blitz-yes', () => {
    if (round) void call(ctx, round, true)
  })
  yes.setAttribute('aria-keyshortcuts', 'Y')
  const no = practiceBtn('Not on it', 'btn-ghost f-blitz-no', () => {
    if (round) void call(ctx, round, false)
  })
  no.setAttribute('aria-keyshortcuts', 'N')
  const r: Round = {
    panel,
    start: s,
    item: s.item,
    score: 0,
    wrong: 0,
    deadline: performance.now() + s.remainingMs,
    timer: undefined,
    busy: false,
    ended: false,
    announced: new Set(),
    els: {
      clock: h('span', {
        class: 'f-blitz-clock',
        attrs: {role: 'timer', 'aria-label': 'Time left'},
      }),
      bar: h('span', {class: 'f-blitz-bar-fill'}),
      score: h('span', {class: 'f-blitz-score'}),
      card: h('p', {class: 'f-blitz-card'}),
      yes,
      no,
    },
  }
  round = r
  const keys = h(
    'div',
    {class: 'stack f-blitz-play'},
    h('div', {class: 'f-blitz-top'}, r.els.clock, r.els.score),
    h('div', {class: 'f-blitz-bar', attrs: {'aria-hidden': 'true'}}, r.els.bar),
    h('p', {class: 'f-blitz-prompt', text: s.prompt}),
    r.els.card,
    h('div', {class: 'f-blitz-calls'}, yes, no),
    h('p', {
      class: 'muted f-blitz-hint',
      text: 'Keys: Y for on the board, N for not on it.',
    }),
  )
  keys.addEventListener('keydown', ev => {
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return
    const k = ev.key.toLowerCase()
    if (k !== 'y' && k !== 'n') return
    ev.preventDefault()
    void call(ctx, r, k === 'y')
  })
  panel.set(keys)
  showItem(r)
  updateClock(r)
  panel.announce(`${s.prompt}. ${s.total} cards. First card: ${s.item.text}`)
  yes.focus()
  r.timer = setInterval(() => {
    if (round !== r) return stop(r)
    const left = updateClock(r)
    const secs = Math.ceil(left / 1000)
    for (const at of ANNOUNCE_AT) {
      if (secs <= at && secs > 0 && !r.announced.has(at)) {
        r.announced.add(at)
        panel.announce(`${at} seconds left.`)
      }
    }
    if (left <= 0) void end(ctx, r)
  }, TICK_MS)
}

async function start(ctx: FeatureCtx, btn?: HTMLButtonElement): Promise<void> {
  const panel = current
  if (!panel) return
  const rsp = await ctx.post<BlitzStartRsp>(BlitzEndpoint.Start, {})
  if (!panel.alive() || current !== panel) return
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    // Let the player try again.
    if (btn) {
      btn.disabled = false
      btn.focus()
    }
    return
  }
  renderPlaying(ctx, panel, rsp.data)
}

async function intro(ctx: FeatureCtx, panel: PracticePanel): Promise<void> {
  const go = practiceBtn('Start', 'btn-primary', () => {
    go.disabled = true
    void start(ctx, go)
  })
  const stats = h('p', {class: 'muted', text: ''})
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('p', {
        text: 'One past board, 60 seconds. Answers show up one at a time. Call each one: on the board, or not on it.',
      }),
      stats,
      practiceNote(),
      go,
    ),
  )
  go.focus()
  const rsp = await ctx.get<BlitzMeRsp>(BlitzEndpoint.Me)
  if (!panel.alive() || !rsp.ok) return
  if (!rsp.data.available) {
    stats.textContent =
      'There are no past boards yet. Check back in a few days.'
    go.disabled = true
    return
  }
  const s = rsp.data.stats
  stats.textContent =
    s.played > 0 ? `Best: ${s.best} right · ${s.played} played` : ''
}

export function openBlitz(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    practiceLogin(ctx, NAME)
    return
  }
  current?.close()
  const panel = openPracticePanel(ctx, '⚡ Blitz', 'f-blitz', () => {
    if (current === panel) current = null
    const r = round
    round = null
    if (r) stop(r)
    // Closing mid-round ends it so the score still counts toward the best.
    if (r && !r.ended) {
      r.ended = true
      void ctx
        .post<BlitzResult>(BlitzEndpoint.End, {sessionId: r.start.sessionId})
        .catch((err: unknown) => console.error('blitz: end failed', err))
    }
  })
  current = panel
  void intro(ctx, panel)
}

registerHubItem({
  id: ID,
  icon: '⚡',
  label: 'Blitz',
  description: 'On the board or not, 60 seconds',
  category: 'play',
  open: openBlitz,
})

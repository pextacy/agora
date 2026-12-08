// Feature "survival": hub panel ("✦ More" → Survival). Random past boards in a row with one
// pool of three strikes; clear a board to move on. Guesses are checked by the server, which
// keeps the hidden answers. Practice only. Server: src/server/features/survival.ts.
import {
  SURVIVAL_GUESS_MAX,
  SURVIVAL_STRIKES,
  type SurvivalBoardView,
  SurvivalEndpoint,
  type SurvivalGuessReq,
  type SurvivalGuessRsp,
  type SurvivalMeRsp,
  type SurvivalResult,
  type SurvivalStartRsp,
  type SurvivalTile,
} from '../../shared/features/survival.ts'
import {h} from '../dom.ts'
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

const ID = 'survival'
const NAME = 'survival'

type Run = {
  panel: PracticePanel
  sessionId: string
  board: SurvivalBoardView
  strikesLeft: number
  cleared: number
  tilesFound: number
  busy: boolean
  ended: boolean
  els: {
    status: HTMLElement
    prompt: HTMLElement
    tiles: HTMLOListElement
    input: HTMLInputElement
    note: HTMLElement
  }
}

let current: PracticePanel | null = null
let run: Run | null = null

function tileItem(t: SurvivalTile): HTMLLIElement {
  const hidden = t.label === null
  return h(
    'li',
    {
      class: `f-survival-tile${t.found ? ' is-found' : ''}${!hidden && !t.found ? ' is-missed' : ''}`,
      attrs: {
        'aria-label': hidden
          ? `Answer ${t.rank}, hidden`
          : `Answer ${t.rank}: ${t.label}, ${t.share}%${t.found ? ', found' : ', missed'}`,
      },
    },
    h('span', {class: 'f-survival-rank', text: `#${t.rank}`}),
    h('span', {
      class: 'f-survival-label',
      text: hidden ? '?' : (t.label ?? ''),
    }),
    hidden ? null : h('span', {class: 'f-survival-share', text: `${t.share}%`}),
  )
}

function strikesText(left: number): string {
  return '●'.repeat(left) + '○'.repeat(Math.max(0, SURVIVAL_STRIKES - left))
}

function drawRun(r: Run): void {
  r.els.status.replaceChildren(
    h('span', {
      class: 'f-survival-strikes',
      text: strikesText(r.strikesLeft),
      attrs: {
        'aria-label': `${r.strikesLeft} of ${SURVIVAL_STRIKES} strikes left`,
      },
    }),
    h('span', {
      class: 'f-survival-cleared',
      text: `Boards cleared ${r.cleared}`,
    }),
  )
  r.els.prompt.textContent = r.board.prompt
  r.els.tiles.replaceChildren(...r.board.tiles.map(tileItem))
  r.els.input.setAttribute(
    'aria-label',
    `Guess an answer to: ${r.board.prompt}`,
  )
}

function renderResult(
  ctx: FeatureCtx,
  panel: PracticePanel,
  res: SurvivalResult,
): void {
  run = null
  const again = practiceBtn('New run', 'btn-primary', () => {
    again.disabled = true
    void start(ctx, again)
  })
  const reason =
    res.reason === 'all'
      ? 'You cleared every past board.'
      : res.reason === 'strikes'
        ? 'Out of strikes.'
        : 'Run ended.'
  const line = `${res.cleared} ${res.cleared === 1 ? 'board' : 'boards'} cleared, ${res.tilesFound} ${res.tilesFound === 1 ? 'answer' : 'answers'} found.`
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('h3', {class: 'f-survival-h', text: reason}),
      h('p', {class: 'f-survival-final', text: line}),
      res.newBest
        ? h('p', {class: 'f-survival-best', text: 'New personal best.'})
        : h('p', {
            class: 'muted',
            text: `Best run: ${res.stats.best} cleared, ${res.stats.bestTiles} found.`,
          }),
      h('p', {class: 'f-survival-prompt', text: res.lastBoard.prompt}),
      h(
        'ol',
        {class: 'f-survival-tiles', attrs: {'aria-label': 'All answers'}},
        ...res.lastBoard.tiles.map(tileItem),
      ),
      h('div', {class: 'row'}, again),
    ),
  )
  panel.announce(`${reason} ${line}${res.newBest ? ' New personal best.' : ''}`)
  again.focus()
}

function feedback(r: Run, rsp: SurvivalGuessRsp, guess: string): string {
  if (rsp.clearedBoard) return 'Board cleared. Here is the next one.'
  switch (rsp.result) {
    case 'hit':
      return `${guess} is on the board.`
    case 'miss':
      return `${guess} is not on the board. ${r.strikesLeft} ${r.strikesLeft === 1 ? 'strike' : 'strikes'} left.`
    case 'repeat':
      return 'Already tried. No strike.'
    default:
      return 'That guess cannot be used.'
  }
}

async function sendGuess(ctx: FeatureCtx, r: Run): Promise<void> {
  const text = r.els.input.value.trim()
  if (!text || r.busy || r.ended) return
  r.busy = true
  const body: SurvivalGuessReq = {sessionId: r.sessionId, guess: text}
  const rsp = await ctx.post<SurvivalGuessRsp>(SurvivalEndpoint.Guess, body)
  if (!r.panel.alive() || run !== r) return
  r.busy = false
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    return
  }
  r.els.input.value = ''
  const d = rsp.data
  r.board = d.board
  r.strikesLeft = d.strikesLeft
  r.cleared = d.cleared
  r.tilesFound = d.tilesFound
  if (d.done) {
    r.ended = true
    renderResult(ctx, r.panel, d.done)
    return
  }
  drawRun(r)
  const msg = feedback(r, d, text)
  r.els.note.textContent = msg
  r.els.note.dataset.kind = d.clearedBoard ? 'clear' : d.result
  r.panel.announce(msg)
  r.els.input.focus()
}

function renderPlaying(
  ctx: FeatureCtx,
  panel: PracticePanel,
  s: SurvivalStartRsp,
): void {
  const input = h('input', {
    class: 'guess-input f-survival-input',
    attrs: {
      type: 'text',
      maxlength: String(SURVIVAL_GUESS_MAX),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      enterkeyhint: 'send',
      placeholder: 'Type a guess…',
    },
  })
  const r: Run = {
    panel,
    sessionId: s.sessionId,
    board: s.board,
    strikesLeft: s.strikesLeft,
    cleared: 0,
    tilesFound: 0,
    busy: false,
    ended: false,
    els: {
      status: h('div', {class: 'f-survival-status'}),
      prompt: h('p', {class: 'f-survival-prompt'}),
      tiles: h('ol', {
        class: 'f-survival-tiles',
        attrs: {'aria-label': 'Answers'},
      }),
      input,
      note: h('p', {
        class: 'f-survival-feedback',
        attrs: {'aria-hidden': 'true'},
      }),
    },
  }
  run = r
  const form = h(
    'form',
    {class: 'guess-form f-survival-form', attrs: {novalidate: ''}},
    input,
    h('button', {
      class: 'btn btn-primary',
      text: 'Guess',
      attrs: {type: 'submit'},
    }),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    void sendGuess(ctx, r)
  })
  const quit = practiceBtn('End run', 'btn-ghost', () => {
    void end(ctx, r)
  })
  panel.set(
    h(
      'div',
      {class: 'stack'},
      r.els.status,
      r.els.prompt,
      form,
      r.els.note,
      r.els.tiles,
      h('div', {class: 'row'}, quit),
    ),
  )
  drawRun(r)
  panel.announce(
    `${SURVIVAL_STRIKES} strikes for the whole run. First board: ${s.board.prompt}`,
  )
  input.focus()
}

async function end(ctx: FeatureCtx, r: Run): Promise<void> {
  if (r.ended) return
  r.ended = true
  const rsp = await ctx.post<SurvivalResult>(SurvivalEndpoint.End, {
    sessionId: r.sessionId,
  })
  if (!r.panel.alive() || run !== r) return
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    // Not saved yet: allow a retry (and the close handler's own End call).
    r.ended = false
    practiceRetry(r.panel, 'Couldn’t save your result.', () => void end(ctx, r))
    return
  }
  renderResult(ctx, r.panel, rsp.data)
}

async function start(ctx: FeatureCtx, btn?: HTMLButtonElement): Promise<void> {
  const panel = current
  if (!panel) return
  const rsp = await ctx.post<SurvivalStartRsp>(SurvivalEndpoint.Start, {})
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
  const go = practiceBtn('Start a run', 'btn-primary', () => {
    go.disabled = true
    void start(ctx, go)
  })
  const stats = h('p', {class: 'muted', text: ''})
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('p', {
        text: `Past boards one after another. Find every answer to clear a board. You get ${SURVIVAL_STRIKES} strikes for the whole run, not per board.`,
      }),
      stats,
      practiceNote(),
      go,
    ),
  )
  go.focus()
  const rsp = await ctx.get<SurvivalMeRsp>(SurvivalEndpoint.Me)
  if (!panel.alive() || !rsp.ok) return
  if (!rsp.data.available) {
    stats.textContent =
      'There are no past boards yet. Check back in a few days.'
    go.disabled = true
    return
  }
  const s = rsp.data.stats
  stats.textContent =
    s.played > 0
      ? `Best run: ${s.best} cleared, ${s.bestTiles} found · ${s.played} played`
      : ''
}

export function openSurvival(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    practiceLogin(ctx, NAME)
    return
  }
  current?.close()
  const panel = openPracticePanel(ctx, 'Survival', 'f-survival', () => {
    if (current === panel) current = null
    const r = run
    run = null
    // Closing mid-run ends it so it still counts toward the best.
    if (r && !r.ended) {
      r.ended = true
      void ctx
        .post<SurvivalResult>(SurvivalEndpoint.End, {sessionId: r.sessionId})
        .catch((err: unknown) => console.error('survival: end failed', err))
    }
  })
  current = panel
  void intro(ctx, panel)
}

registerHubItem({
  id: ID,
  icon: '♥',
  label: 'Survival',
  description: 'Past boards, three strikes total',
  category: 'play',
  open: openSurvival,
})

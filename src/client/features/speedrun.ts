// Feature "speedrun": a results card with the player's time (first guess -> finish, timed on the
// server) and the day's fastest perfect boards, plus a hub panel with the personal best and
// recent perfect runs. Server: src/server/features/speedrun.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {GuessRsp, StateRsp} from '../../shared/api.ts'
import {
  formatSpeedrunTime,
  SPEEDRUN_TOP,
  type SpeedrunBoardRsp,
  SpeedrunEndpoint,
  type SpeedrunEntry,
  type SpeedrunExtras,
  type SpeedrunMeRsp,
  speakSpeedrunTime,
} from '../../shared/features/speedrun.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'speedrun'

let card: HTMLElement | null = null
let extras: SpeedrunExtras | null = null
/** Set when this view saw the game finish: the time is announced and animated once. */
let fresh = false

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to see your speedrun times.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('speedrun: showLoginPrompt failed', err)
  }
}

function isExtras(v: unknown): v is SpeedrunExtras {
  if (!v || typeof v !== 'object') return false
  const x = v as SpeedrunExtras
  return (
    typeof x.day === 'number' &&
    (x.status === 'idle' || x.status === 'running' || x.status === 'done') &&
    Array.isArray(x.top) &&
    typeof x.players === 'number'
  )
}

// ------------------------------------------------------------------ shared pieces

/** Ordered top list; the player's own row is highlighted. */
function topList(
  entries: readonly SpeedrunEntry[],
  label: string,
): HTMLElement {
  return h(
    'ol',
    {class: 'f-speedrun-list', attrs: {'aria-label': label}},
    ...entries.map(e =>
      h(
        'li',
        {
          class: `f-speedrun-row${e.me ? ' is-me' : ''}`,
          attrs: {
            'aria-label': `#${e.rank} ${e.me ? 'you' : `u/${e.username}`}, ${speakSpeedrunTime(e.ms)}`,
          },
        },
        h('span', {
          class: 'f-speedrun-rank',
          text:
            e.rank <= 3 ? (['🥇', '🥈', '🥉'][e.rank - 1] ?? '') : `#${e.rank}`,
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: 'f-speedrun-name',
          text: e.me ? `u/${e.username} (you)` : `u/${e.username}`,
          attrs: {'aria-hidden': 'true'},
        }),
        h('span', {
          class: 'f-speedrun-time',
          text: formatSpeedrunTime(e.ms),
          attrs: {'aria-hidden': 'true'},
        }),
      ),
    ),
  )
}

function emptyTop(): HTMLElement {
  return h('p', {
    class: 'muted f-speedrun-empty',
    text: 'No perfect boards yet today. Find every answer to set the pace.',
  })
}

// ------------------------------------------------------------------ results card

function runLine(x: SpeedrunExtras): string {
  const run = x.run
  if (!run) return 'No time was recorded for this game.'
  if (!run.perfect) {
    return 'Not a perfect board, so this run isn’t ranked. Find every answer to join the leaderboard.'
  }
  if (run.ms === null) return 'Perfect board. Your start time wasn’t recorded.'
  if (run.rank !== null) {
    return `Perfect board · #${run.rank} of ${x.players} today.`
  }
  return 'Perfect board.'
}

function renderCard(ctx: FeatureCtx): void {
  if (!card) return
  clear(card)
  const s: StateRsp | null = ctx.state()
  const x = extras
  if (!s || !x || x.status !== 'done' || x.day !== s.day) {
    card.hidden = true
    return
  }
  const run = x.run
  const hasTime = run?.ms !== null && run?.ms !== undefined
  const time = h(
    'p',
    {
      class: `f-speedrun-clock${run?.perfect ? ' is-perfect' : ''}${fresh && !reduceMotion() ? ' f-speedrun-pop' : ''}`,
      attrs: {
        'aria-label': hasTime
          ? `Your time: ${speakSpeedrunTime(run?.ms ?? 0)}`
          : 'No time recorded',
      },
    },
    h('span', {
      text: hasTime ? formatSpeedrunTime(run?.ms ?? 0) : '—',
      attrs: {'aria-hidden': 'true'},
    }),
  )
  const head = h(
    'div',
    {class: 'f-speedrun-head'},
    h('h2', {class: 'card-title', text: '⏱ Speedrun'}),
    x.newBest && run?.perfect
      ? h('span', {class: 'badge f-speedrun-pb', text: '★ New best'})
      : null,
  )
  const best =
    x.best && !(x.newBest && run?.perfect)
      ? h('p', {
          class: 'muted f-speedrun-best',
          text: `Personal best: ${formatSpeedrunTime(x.best.ms)} (day ${x.best.day})`,
        })
      : null
  card.append(
    head,
    h(
      'div',
      {class: 'f-speedrun-summary'},
      time,
      h('p', {class: 'f-speedrun-line', text: runLine(x)}),
    ),
    best ?? '',
    h('h3', {
      class: 'f-speedrun-sub',
      text: `Fastest perfect boards${x.players > 0 ? ` · ${plural(x.players, 'player', 'players')}` : ''}`,
      attrs: {id: 'f-speedrun-top-h'},
    }),
    x.top.length > 0
      ? topList(x.top, `Top ${SPEEDRUN_TOP} fastest perfect boards today`)
      : emptyTop(),
  )
  card.hidden = false
  if (fresh) {
    fresh = false
    if (hasTime) {
      announce(
        `Speedrun: ${speakSpeedrunTime(run?.ms ?? 0)}. ${runLine(x)}${x.newBest && run?.perfect ? ' New personal best.' : ''}`,
      )
    }
  }
}

// ------------------------------------------------------------------ hub panel

type Panel = {body: HTMLElement}
let panel: Panel | null = null

function errorBlock(text: string, retry: () => void): HTMLElement {
  return h(
    'div',
    {class: 'stack'},
    h('p', {text, attrs: {role: 'alert'}}),
    h('button', {
      class: 'btn btn-primary',
      text: 'Try again',
      attrs: {type: 'button'},
      on: {click: retry},
    }),
  )
}

function stat(label: string, value: string, hint?: string): HTMLElement {
  return h(
    'div',
    {class: 'f-speedrun-stat'},
    h('span', {class: 'f-speedrun-stat-value', text: value}),
    h('span', {class: 'f-speedrun-stat-label muted', text: label}),
    hint ? h('span', {class: 'f-speedrun-stat-hint muted', text: hint}) : null,
  )
}

function renderMe(me: SpeedrunMeRsp): HTMLElement {
  const stats = h(
    'div',
    {
      class: 'f-speedrun-stats',
      attrs: {role: 'group', 'aria-label': 'Your speedrun record'},
    },
    stat(
      'Personal best',
      me.best ? formatSpeedrunTime(me.best.ms) : '—',
      me.best ? `day ${me.best.day}` : undefined,
    ),
    stat('Perfect boards', String(me.perfectRuns)),
  )
  const recent =
    me.recent.length > 0
      ? h(
          'ul',
          {
            class: 'f-speedrun-recent',
            attrs: {'aria-label': 'Recent perfect runs'},
          },
          ...me.recent.map(r =>
            h(
              'li',
              {
                class: `f-speedrun-recent-row${me.best && r.day === me.best.day ? ' is-best' : ''}`,
              },
              h('span', {class: 'muted', text: `Day ${r.day}`}),
              h('span', {
                class: 'f-speedrun-time',
                text: formatSpeedrunTime(r.ms),
              }),
            ),
          ),
        )
      : h('p', {
          class: 'muted',
          text: 'No perfect boards yet. Find all the answers and the clock (started by your first guess) is saved here.',
        })
  return h(
    'section',
    {
      class: 'stack f-speedrun-panel-sec',
      attrs: {'aria-labelledby': 'f-speedrun-me-h'},
    },
    h('h3', {
      class: 'f-speedrun-sub',
      text: 'Your record',
      attrs: {id: 'f-speedrun-me-h'},
    }),
    stats,
    recent,
  )
}

function renderBoard(b: SpeedrunBoardRsp): HTMLElement {
  const mine =
    b.me && !b.entries.some(e => e.me)
      ? h('p', {
          class: 'f-speedrun-line',
          text: `You: #${b.me.rank} · ${formatSpeedrunTime(b.me.ms)}`,
        })
      : null
  return h(
    'section',
    {
      class: 'stack f-speedrun-panel-sec',
      attrs: {'aria-labelledby': 'f-speedrun-day-h'},
    },
    h('h3', {
      class: 'f-speedrun-sub',
      text: `Fastest perfect boards · day ${b.day}`,
      attrs: {id: 'f-speedrun-day-h'},
    }),
    b.entries.length > 0
      ? topList(
          b.entries,
          `Top ${SPEEDRUN_TOP} fastest perfect boards, day ${b.day}`,
        )
      : emptyTop(),
    mine,
  )
}

async function loadPanel(ctx: FeatureCtx, p: Panel): Promise<void> {
  clear(p.body)
  p.body.append(h('p', {class: 'muted', text: 'Loading times…'}))
  const [me, board] = await Promise.all([
    ctx.get<SpeedrunMeRsp>(SpeedrunEndpoint.Me),
    ctx.get<SpeedrunBoardRsp>(SpeedrunEndpoint.Board),
  ])
  if (panel !== p) return
  clear(p.body)
  if (!me.ok && me.error.code === 'login_required') {
    promptLogin(ctx)
    p.body.append(h('p', {class: 'muted', text: 'Log in to see your times.'}))
    return
  }
  p.body.append(
    h('p', {
      class: 'muted f-speedrun-help',
      text: 'The clock starts at your first guess and stops when the game ends. Only perfect boards (every answer found) are ranked.',
    }),
  )
  p.body.append(
    me.ok
      ? renderMe(me.data)
      : errorBlock(me.error.error, () => void loadPanel(ctx, p)),
  )
  p.body.append(
    board.ok
      ? renderBoard(board.data)
      : errorBlock(board.error.error, () => void loadPanel(ctx, p)),
  )
}

function openPanel(ctx: FeatureCtx): void {
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    return
  }
  const body = h('div', {
    class: 'stack f-speedrun-panel',
    attrs: {'aria-live': 'polite'},
  })
  const p: Panel = {body}
  panel = p
  ctx.openModal('Speedrun', body, {
    onClose: () => {
      if (panel === p) panel = null
    },
  })
  void loadPanel(ctx, p)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'play',
  icon: '⏱',
  label: 'Speedrun',
  description: 'Fastest perfect boards & your best time',
  visible: ctx => !loggedOut(ctx),
  badge: () => (extras?.best ? formatSpeedrunTime(extras.best.ms) : null),
  open(ctx) {
    openPanel(ctx)
  },
})

function take(v: unknown, ctx: FeatureCtx, finished: boolean): void {
  if (!isExtras(v)) return
  extras = v
  if (finished && v.status === 'done') fresh = true
  renderCard(ctx)
}

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: 'card stack f-speedrun',
      attrs: {'aria-label': 'Speedrun time'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    extras = isExtras(v) ? v : null
    renderCard(ctx)
  },
  onGuess(rsp: GuessRsp, ctx) {
    take(rsp.extras?.[ID], ctx, false)
  },
  onFinish(rsp: GuessRsp, ctx) {
    take(rsp.extras?.[ID], ctx, true)
  },
  transformShare(text, args) {
    const x = extras
    const run = x?.run
    if (!x || x.day !== args.postDay || !run?.perfect || run.ms === null) {
      return text
    }
    // One timer line only: this one replaces hard mode's "⏱ Solved in …".
    const rest = text
      .split('\n')
      .filter(line => !/^⏱\uFE0F? (Solved in|Played for) /.test(line))
      .join('\n')
    return `${rest}\n⏱ Perfect board in ${formatSpeedrunTime(run.ms)}`
  },
})

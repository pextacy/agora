// Feature "seasons": monthly (UTC calendar month) seasons. A "Season" hub panel shows the live
// season leaderboard (top SEASON_TOP + your rank), a countdown to the season end and the archive
// of past champions. After a finished game a small card under the results shows the season
// points that game added and your season rank. Points are credited by the server only.
// Server: src/server/features/seasons.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  describeSeasonCountdown,
  formatSeasonCountdown,
  isSeasonId,
  SEASON_TOP,
  type SeasonBoardRsp,
  type SeasonChampion,
  type SeasonEntry,
  type SeasonFinishExtras,
  type SeasonInfo,
  type SeasonMe,
  type SeasonStateExtras,
  SeasonsEndpoint,
} from '../../shared/features/seasons.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'seasons'
/** Countdown refresh while the panel or card is visible. */
const TICK_MS = 30_000

let root: HTMLElement | null = null
let info: SeasonStateExtras | null = null
/** Server clock minus device clock, so countdowns survive a skewed device. */
let skew = 0
/** Finish payload received on this view (drives the results card). */
let lastFinish: SeasonFinishExtras | null = null
let cardTimer: ReturnType<typeof setInterval> | null = null

const fmt = (n: number): string => Math.round(n).toLocaleString('en-US')
const serverNow = (): number => Date.now() + skew

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to earn season points.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('seasons: showLoginPrompt failed', err)
  }
}

function ordinal(n: number): string {
  const v = n % 100
  if (v >= 11 && v <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
}

// ------------------------------------------------------------------ validation

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object'

export function isSeasonInfo(v: unknown): v is SeasonInfo {
  return (
    isObj(v) &&
    isSeasonId(v.id) &&
    typeof v.label === 'string' &&
    isNum(v.startsAt) &&
    isNum(v.endsAt)
  )
}

export function isSeasonMe(v: unknown): v is SeasonMe {
  return isObj(v) && isNum(v.rank) && isNum(v.points) && isNum(v.games)
}

function isEntry(v: unknown): v is SeasonEntry {
  return (
    isObj(v) &&
    isNum(v.rank) &&
    typeof v.username === 'string' &&
    isNum(v.points) &&
    isNum(v.games)
  )
}

function isChampion(v: unknown): v is SeasonChampion {
  return (
    isObj(v) &&
    isSeasonId(v.season) &&
    typeof v.label === 'string' &&
    typeof v.username === 'string' &&
    isNum(v.points) &&
    isNum(v.players) &&
    Array.isArray(v.runnersUp)
  )
}

export function isStateExtras(v: unknown): v is SeasonStateExtras {
  return (
    isObj(v) &&
    isSeasonInfo(v.season) &&
    isNum(v.players) &&
    isNum(v.now) &&
    (v.me === null || isSeasonMe(v.me))
  )
}

export function isFinishExtras(v: unknown): v is SeasonFinishExtras {
  return (
    isObj(v) &&
    typeof v.credited === 'boolean' &&
    isSeasonId(v.season) &&
    isNum(v.gained) &&
    isNum(v.players) &&
    (v.me === null || isSeasonMe(v.me))
  )
}

export function isBoardRsp(v: unknown): v is SeasonBoardRsp {
  return (
    isObj(v) &&
    isSeasonInfo(v.season) &&
    isNum(v.players) &&
    isNum(v.now) &&
    Array.isArray(v.entries) &&
    Array.isArray(v.champions) &&
    (v.me === null || isSeasonMe(v.me))
  )
}

// ------------------------------------------------------------------ pieces

/** Live countdown elements -> their repaint function. */
const painters = new WeakMap<HTMLElement, () => void>()

function countdown(season: SeasonInfo): HTMLElement {
  const el = h('span', {class: 'f-seasons-countdown'})
  const paint = () => {
    const left = season.endsAt - serverNow()
    if (left <= 0) {
      el.textContent = 'Season ended · new season starting'
      el.setAttribute('aria-label', 'This season has ended')
      return
    }
    el.textContent = `Ends in ${formatSeasonCountdown(left)}`
    el.setAttribute(
      'aria-label',
      `Season ends in ${describeSeasonCountdown(left)}`,
    )
  }
  paint()
  el.dataset.seasonsTick = '1'
  painters.set(el, paint)
  return el
}

/** Repaints every live countdown inside `scope`. */
function repaint(scope: ParentNode): void {
  for (const el of scope.querySelectorAll<HTMLElement>('[data-seasons-tick]')) {
    painters.get(el)?.()
  }
}

function standingLine(me: SeasonMe | null, players: number): string {
  if (!me) return 'Finish a board to join this season.'
  return `${ordinal(me.rank)} of ${fmt(players)} · ${fmt(me.points)} pts · ${fmt(me.games)} ${me.games === 1 ? 'game' : 'games'}`
}

function row(e: SeasonEntry, isMe: boolean): HTMLElement {
  const medal =
    e.rank === 1 ? '🥇' : e.rank === 2 ? '🥈' : e.rank === 3 ? '🥉' : ''
  return h(
    'li',
    {
      class: `lb-row f-seasons-row${isMe ? ' is-me' : ''}`,
      attrs: isMe ? {'aria-current': 'true'} : {},
    },
    h('span', {class: 'lb-rank', text: String(e.rank)}),
    h(
      'span',
      {class: 'lb-name'},
      medal
        ? h('span', {
            class: 'f-seasons-medal',
            text: `${medal} `,
            attrs: {'aria-hidden': 'true'},
          })
        : null,
      `u/${e.username}`,
      isMe ? h('span', {class: 'f-seasons-sr', text: ' (you)'}) : null,
    ),
    h('span', {
      class: 'f-seasons-games muted',
      text: `${fmt(e.games)}g`,
      attrs: {
        title: `${fmt(e.games)} ${e.games === 1 ? 'game' : 'games'}`,
        'aria-label': `${fmt(e.games)} ${e.games === 1 ? 'game' : 'games'}`,
      },
    }),
    h('span', {
      class: 'lb-score',
      text: fmt(e.points),
      attrs: {'aria-label': `${fmt(e.points)} points`},
    }),
  )
}

function board(rsp: SeasonBoardRsp, myName: string | null): HTMLElement {
  if (rsp.entries.length === 0) {
    return h('p', {
      class: 'muted f-seasons-empty',
      text: 'No one has scored yet this season. Finish a board to take the lead.',
    })
  }
  const entries = rsp.entries.filter(isEntry)
  const mineShown = myName !== null && entries.some(e => e.username === myName)
  const list = h(
    'ol',
    {
      class: 'lb-list f-seasons-list',
      attrs: {'aria-label': `${rsp.season.label} top ${SEASON_TOP}`},
    },
    ...entries.map(e => row(e, myName !== null && e.username === myName)),
  )
  if (!mineShown && rsp.me && myName !== null) {
    list.append(
      h('li', {class: 'f-seasons-gap', attrs: {'aria-hidden': 'true'}}, '⋯'),
      row(
        {
          rank: rsp.me.rank,
          username: myName,
          points: rsp.me.points,
          games: rsp.me.games,
        },
        true,
      ),
    )
  }
  return list
}

function champions(list: SeasonChampion[]): HTMLElement {
  const valid = list.filter(isChampion)
  if (valid.length === 0) {
    return h('p', {
      class: 'muted f-seasons-empty',
      text: 'The first champion is crowned when this season ends.',
    })
  }
  return h(
    'ul',
    {class: 'f-seasons-champs', attrs: {'aria-label': 'Past champions'}},
    ...valid.map(c => {
      const runners = c.runnersUp
        .filter(r => isObj(r) && typeof r.username === 'string')
        .map((r, i) => `${i === 0 ? '2nd' : '3rd'} u/${r.username}`)
        .join(' · ')
      return h(
        'li',
        {class: 'f-seasons-champ'},
        h('span', {
          class: 'f-seasons-laurel',
          text: '🏆',
          attrs: {'aria-hidden': 'true'},
        }),
        h(
          'span',
          {class: 'f-seasons-champ-text'},
          h('span', {class: 'f-seasons-champ-season muted', text: c.label}),
          h('span', {class: 'f-seasons-champ-name', text: `u/${c.username}`}),
          h('span', {
            class: 'f-seasons-champ-meta muted',
            text: `${fmt(c.points)} pts · ${fmt(c.players)} ${c.players === 1 ? 'player' : 'players'}${runners ? ` · ${runners}` : ''}`,
          }),
        ),
      )
    }),
  )
}

function rules(): HTMLElement {
  return h(
    'details',
    {class: 'f-seasons-rules'},
    h('summary', {text: 'How seasons work'}),
    h(
      'ul',
      {},
      h('li', {
        text: 'A season is one calendar month (UTC). Everyone starts at zero on the 1st.',
      }),
      h('li', {
        text: 'Your final score from each finished board (today’s or yesterday’s) is added to your season points.',
      }),
      h('li', {
        text: 'The top player when the month ends is crowned champion and joins the archive.',
      }),
    ),
  )
}

// ------------------------------------------------------------------ panel

let opening = false

function panelHead(rsp: SeasonBoardRsp, ctx: FeatureCtx): HTMLElement {
  const out = loggedOut(ctx)
  return h(
    'div',
    {class: 'f-seasons-head'},
    h(
      'div',
      {class: 'f-seasons-title'},
      h('span', {class: 'f-seasons-label', text: rsp.season.label}),
      countdown(rsp.season),
    ),
    out
      ? h(
          'div',
          {class: 'f-seasons-me stack'},
          h('p', {
            class: 'muted f-seasons-help',
            text: 'Log in and finish boards to climb the season leaderboard.',
          }),
          h('button', {
            class: 'btn btn-primary f-seasons-btn',
            text: 'Log in to play the season',
            attrs: {type: 'button'},
            on: {click: () => promptLogin(ctx)},
          }),
        )
      : h(
          'p',
          {
            class: 'f-seasons-me',
            attrs: {'aria-label': 'Your season standing'},
          },
          h('span', {class: 'f-seasons-me-label muted', text: 'You'}),
          h('span', {
            class: 'f-seasons-me-value',
            text: standingLine(rsp.me, rsp.players),
          }),
        ),
  )
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  if (opening) return
  opening = true
  let rsp: SeasonBoardRsp | null = null
  try {
    const r = await ctx.get<SeasonBoardRsp>(SeasonsEndpoint.Board)
    if (!r.ok) {
      ctx.toast(r.error.error || 'Couldn’t load the season.')
      return
    }
    if (!isBoardRsp(r.data)) {
      ctx.toast('Couldn’t load the season.')
      return
    }
    rsp = r.data
  } catch (err) {
    console.error('seasons: board failed', err)
    ctx.toast('Couldn’t load the season.')
    return
  } finally {
    opening = false
  }
  skew = rsp.now - Date.now()
  if (info && info.season.id === rsp.season.id) {
    info = {...info, me: rsp.me, players: rsp.players}
  }
  const myName = ctx.state()?.username ?? null
  const body = h(
    'div',
    {class: 'f-seasons-panel stack'},
    panelHead(rsp, ctx),
    h('h3', {class: 'f-seasons-sub', text: `Top ${SEASON_TOP}`}),
    h('p', {
      class: 'muted f-seasons-count',
      text: `${fmt(rsp.players)} ${rsp.players === 1 ? 'player' : 'players'} this season`,
    }),
    board(rsp, myName),
    h('h3', {class: 'f-seasons-sub', text: 'Hall of champions'}),
    champions(rsp.champions),
    rules(),
  )
  const timer = setInterval(() => repaint(body), TICK_MS)
  ctx.openModal('Season', body, {
    wide: true,
    onClose: () => clearInterval(timer),
  })
  renderCard(ctx)
}

// ------------------------------------------------------------------ results card

function stopCardTimer(): void {
  if (cardTimer !== null) clearInterval(cardTimer)
  cardTimer = null
}

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  stopCardTimer()
  clear(root)
  const s = ctx.state()
  const over = !!s?.guess && s.guess.status !== 'playing'
  if (!s || !over || !info) {
    root.hidden = true
    return
  }
  if (loggedOut(ctx)) {
    root.hidden = true
    return
  }
  const fin =
    lastFinish && lastFinish.season === info.season.id ? lastFinish : null
  const me = fin?.me ?? info.me
  const players = fin && fin.players > 0 ? fin.players : info.players
  const cd = countdown(info.season)
  root.append(
    h(
      'div',
      {class: 'f-seasons-card-head'},
      h(
        'h2',
        {class: 'card-title f-seasons-card-title'},
        h('span', {text: '🏆 ', attrs: {'aria-hidden': 'true'}}),
        `${info.season.label} season`,
      ),
      fin?.credited
        ? h('span', {
            class: 'badge f-seasons-gain',
            text: `+${fmt(fin.gained)} pts`,
            attrs: {title: 'Season points from this board'},
          })
        : null,
    ),
    h('p', {class: 'f-seasons-card-line', text: standingLine(me, players)}),
    h('p', {class: 'muted f-seasons-card-line'}, cd),
    h('button', {
      class: 'btn btn-ghost f-seasons-btn',
      text: 'Season leaderboard',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {click: () => void openPanel(ctx)},
    }),
  )
  root.hidden = false
  cardTimer = setInterval(() => {
    if (!root || root.hidden || !root.isConnected) {
      stopCardTimer()
      return
    }
    repaint(root)
  }, TICK_MS)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🏆',
  label: 'Season',
  description: 'Monthly leaderboard and champions',
  badge(ctx) {
    if (loggedOut(ctx)) return null
    const me = info?.me
    return me ? `#${me.rank}` : null
  },
  open(ctx) {
    void openPanel(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-seasons',
      attrs: {'aria-label': 'Season standing'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(_state, ctx) {
    const v = ctx.extras<unknown>(ID)
    if (isStateExtras(v)) {
      info = v
      skew = v.now - Date.now()
    } else if (isFinishExtras(v) && info) {
      // The core merges GuessRsp extras into state.extras after a guess.
      info = {...info, me: v.me ?? info.me, players: v.players || info.players}
    }
    renderCard(ctx)
  },
  onFinish(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (!isFinishExtras(v)) {
      renderCard(ctx)
      return
    }
    lastFinish = v
    if (info && info.season.id === v.season) {
      info = {...info, me: v.me ?? info.me, players: v.players || info.players}
    }
    renderCard(ctx)
    if (v.credited && v.me) {
      announce(
        `Season: plus ${fmt(v.gained)} points. You are ${ordinal(v.me.rank)} of ${fmt(v.players)} with ${fmt(v.me.points)} points.`,
      )
    }
  },
})

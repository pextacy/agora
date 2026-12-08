// Leaderboard section: Today / Week / All-time tabs (feature "leaderboards") plus the rivalry
// line around the player's own rank. game.ts keeps driving the Today data through
// renderLeaderboard(); the Week and All-time boards (and the rivals for Today) come from
// GET api/f/leaderboards/board?scope=... and are cached here.
import type {LeaderboardEntry, LeaderboardRsp} from '../shared/api.ts'
import {
  isLbScope,
  type LbBoardRsp,
  type LbEntry,
  type LbScope,
} from '../shared/features/leaderboards.ts'
import {getLeaderboard, request} from './api.ts'
import {clear, h} from './dom.ts'
import {loadLocal, saveLocal} from './prefs.ts'

const TAB_KEY = 'leaderboards:tab'
/** Week / all-time data older than this is refetched when its tab is shown. */
const STALE_MS = 60_000
/** Live nudges ('agora:leaderboard-refresh') refetch at most this often. */
const NUDGE_MS = 15_000

type Slot = {
  data: LbBoardRsp | null
  loading: boolean
  error: string | null
  at: number
  /** Bumped on every request so a late reply for an outdated request is dropped. */
  seq: number
}

const tabs: {scope: LbScope; label: string}[] = [
  {scope: 'today', label: 'Today'},
  {scope: 'week', label: 'Week'},
  {scope: 'all', label: 'All-time'},
]

let root: HTMLElement | null = null
let today: LeaderboardRsp | null = null
let todayLoading = false
let retryToday: (() => void) | undefined
let todaySig = ''
let view: {postDay: number; currentDay: number; loggedIn: boolean} | null = null
let lastNudge = 0
let nudgeTimer: ReturnType<typeof setTimeout> | undefined

const storedTab = loadLocal<unknown>(TAB_KEY, 'today')
let active: LbScope = isLbScope(storedTab) ? storedTab : 'today'

const slots: Record<LbScope, Slot> = {
  today: {data: null, loading: false, error: null, at: 0, seq: 0},
  week: {data: null, loading: false, error: null, at: 0, seq: 0},
  all: {data: null, loading: false, error: null, at: 0, seq: 0},
}

// ------------------------------------------------------------------ public API

/** Post/day context from the latest state (labels the Today tab "Day N" on old posts). */
export function setLeaderboardContext(c: {
  postDay: number
  currentDay: number
  loggedIn: boolean
}): void {
  const changed =
    !view ||
    view.postDay !== c.postDay ||
    view.currentDay !== c.currentDay ||
    view.loggedIn !== c.loggedIn
  view = c
  if (changed && root) render()
}

/** Marks every cached board stale (e.g. after this player finished a game). */
export function invalidateLeaderboards(): void {
  for (const s of Object.values(slots)) s.at = 0
  if (root) {
    void ensure(active)
    render()
  }
}

/** Renders the leaderboard section. `lb` is today's (core) leaderboard. */
export function renderLeaderboard(
  el: HTMLElement,
  lb: LeaderboardRsp | null,
  loading: boolean,
  onRetry?: () => void,
): void {
  root = el
  today = lb
  todayLoading = loading
  retryToday = onRetry
  const sig = lb
    ? `${lb.day}|${lb.players}|${lb.me?.rank ?? '-'}|${lb.me?.score ?? '-'}`
    : ''
  if (lb && sig !== todaySig) {
    // Today's board moved (new finishers or our own finish): the rivals and the
    // aggregated boards may have moved too.
    const first = todaySig === ''
    todaySig = sig
    slots.today.at = 0
    if (!first) {
      slots.week.at = 0
      slots.all.at = 0
    }
  }
  void ensure(active)
  render()
}

// ------------------------------------------------------------------ data

function needsFetch(scope: LbScope): boolean {
  if (scope === 'today' && !today?.me) return false // no rivals to show
  const s = slots[scope]
  return !s.loading && (s.at === 0 || Date.now() - s.at > STALE_MS)
}

async function ensure(scope: LbScope, force = false): Promise<void> {
  if (!force && !needsFetch(scope)) return
  const s = slots[scope]
  const seq = ++s.seq
  s.loading = true
  s.error = null
  if (scope === active) render()
  const rsp = await request<LbBoardRsp>(
    `api/f/leaderboards/board?scope=${scope}`,
    'GET',
  )
  if (seq !== s.seq) return
  s.loading = false
  s.at = Date.now()
  if (rsp.ok) s.data = rsp.data
  else {
    console.error(`leaderboard ${scope} failed:`, rsp.error)
    s.error = rsp.error.error || 'Leaderboard unavailable right now.'
  }
  if (scope === active) render()
}

async function nudge(): Promise<void> {
  lastNudge = Date.now()
  if (!root) return
  slots.week.at = 0
  slots.all.at = 0
  if (active === 'today') {
    const rsp = await getLeaderboard()
    if (rsp.ok && root) renderLeaderboard(root, rsp.data, false, retryToday)
    return
  }
  await ensure(active, true)
}

// Live presence (realtime feature) asks for a refresh when someone finishes; throttle it.
if (typeof document !== 'undefined') {
  document.addEventListener('agora:leaderboard-refresh', () => {
    if (document.hidden) return
    const wait = lastNudge + NUDGE_MS - Date.now()
    if (wait <= 0) {
      void nudge()
      return
    }
    if (nudgeTimer === undefined) {
      nudgeTimer = setTimeout(() => {
        nudgeTimer = undefined
        void nudge()
      }, wait)
    }
  })
}

// ------------------------------------------------------------------ rendering helpers

function pts(score: number): string {
  return `${score} pts`
}

function games(n: number): string {
  return n === 1 ? '1 game' : `${n} games`
}

function isOldPost(): boolean {
  return view !== null && view.postDay !== view.currentDay
}

function tabLabel(scope: LbScope): string {
  if (scope === 'today' && isOldPost() && view) return `Day ${view.postDay}`
  return tabs.find(t => t.scope === scope)?.label ?? scope
}

function titleFor(scope: LbScope): string {
  if (scope === 'week') return 'Leaderboard'
  if (scope === 'all') return 'Leaderboard'
  return isOldPost() && view ? `Day ${view.postDay} leaderboard` : 'Leaderboard'
}

function renderRow(
  entry: LeaderboardEntry | LbEntry,
  isMe: boolean,
  showGames: boolean,
): HTMLElement {
  const games_ = 'games' in entry && showGames ? entry.games : null
  return h(
    'li',
    {class: isMe ? 'lb-row is-me' : 'lb-row'},
    h('span', {class: 'lb-rank', text: `#${entry.rank}`}),
    h(
      'span',
      {class: 'lb-name'},
      `u/${entry.username}`,
      isMe ? h('span', {class: 'visually-hidden', text: ' (you)'}) : null,
    ),
    games_ !== null
      ? h('span', {class: 'f-leaderboards-games muted', text: games(games_)})
      : null,
    h('span', {class: 'lb-score', text: pts(entry.score)}),
  )
}

function loadingRow(text: string): HTMLElement {
  return h(
    'div',
    {class: 'row muted', attrs: {role: 'status'}},
    h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
    text,
  )
}

function retryButton(onClick: () => void): HTMLElement {
  return h('button', {
    class: 'btn btn-ghost',
    text: 'Try again',
    attrs: {type: 'button'},
    on: {click: onClick},
  })
}

function durationText(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'soon'
  const mins = Math.floor(ms / 60_000)
  const days = Math.floor(mins / 1440)
  const hours = Math.floor((mins % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins % 60}m`
  return mins > 0 ? `${mins}m` : '<1m'
}

function rivalName(r: {rank: number; username: string}): string {
  return `u/${r.username} (#${r.rank})`
}

/** "You're 3 pts behind u/x (#4), 5 ahead of u/y (#6)" or a zero state. */
function rivalryLine(
  scope: LbScope,
  data: LbBoardRsp | null,
): HTMLElement | null {
  const loggedIn = data ? data.loggedIn : (view?.loggedIn ?? true)
  const me = data?.me ?? (scope === 'today' ? today?.me : null) ?? null
  const p = (text: string, extra = ''): HTMLElement =>
    h('p', {class: `f-leaderboards-rival${extra}`, text})

  if (!loggedIn)
    return p('Log in and finish a board to get ranked.', ' is-zero')
  if (!me) {
    if (scope === 'today') return null
    if (scope === 'week')
      return p('Finish today’s board to join this week’s ranking.', ' is-zero')
    return p('Finish today’s board to enter the all-time ranking.', ' is-zero')
  }
  if (!data) return null // rivals still loading; the me row already shows the rank

  const {above, below} = data.rivals
  const ahead = below
    ? below.gap === 0
      ? `tied with ${rivalName(below)}`
      : `${pts(below.gap)} ahead of ${rivalName(below)}`
    : null
  let text: string
  if (above) {
    const behind =
      above.gap === 0
        ? `tied with ${rivalName(above)}`
        : `${pts(above.gap)} behind ${rivalName(above)}`
    text = `You’re ${behind}${ahead ? `, ${ahead}` : ''}.`
    if (!ahead && data.players > 1)
      text = `You’re ${behind} · last place for now.`
  } else if (ahead) {
    text = `You lead at #${data.me?.rank ?? 1}. ${ahead.charAt(0).toUpperCase()}${ahead.slice(1)}.`
  } else {
    return null // alone on the board: the row above already says so
  }
  return h('p', {class: 'f-leaderboards-rival'}, text)
}

// ------------------------------------------------------------------ panels

function renderTodayPanel(panel: HTMLElement): void {
  const lb = today
  if (todayLoading && !lb) {
    panel.append(loadingRow('Loading leaderboard…'))
    return
  }
  if (!lb) {
    panel.append(
      h('p', {class: 'muted', text: 'Leaderboard unavailable right now.'}),
      retryToday ? retryButton(retryToday) : '',
    )
    return
  }

  if (lb.players > 0) {
    panel.append(
      h('p', {
        class: 'card-sub muted',
        text: lb.players === 1 ? '1 player' : `${lb.players} players`,
      }),
    )
  }

  if (lb.entries.length === 0) {
    panel.append(
      h('p', {
        class: 'muted',
        text: isOldPost()
          ? 'Nobody has finished this board yet.'
          : 'Be the first to finish today’s board.',
      }),
    )
  } else {
    const me = lb.me
    const list = h('ol', {class: 'lb-list'})
    for (const entry of lb.entries) {
      list.append(
        renderRow(entry, me !== null && me.rank === entry.rank, false),
      )
    }
    panel.append(list)
  }

  const me = lb.me
  if (me && !lb.entries.some(e => e.rank === me.rank)) {
    panel.append(
      h('p', {
        class: 'lb-row is-me',
        text: `You: #${me.rank} · ${pts(me.score)}`,
      }),
    )
  }
  const slot = slots.today
  const line = rivalryLine(
    'today',
    slot.data && slot.data.period === String(lb.day) ? slot.data : null,
  )
  if (line) panel.append(line)
}

function renderAggregatePanel(panel: HTMLElement, scope: 'week' | 'all'): void {
  const s = slots[scope]
  const data = s.data
  if (!data) {
    if (s.error && !s.loading) {
      panel.append(
        h('p', {class: 'muted', text: s.error}),
        retryButton(() => void ensure(scope, true)),
      )
    } else {
      panel.append(
        loadingRow(
          scope === 'week'
            ? 'Loading this week…'
            : 'Loading the hall of citizens…',
        ),
      )
    }
    return
  }

  const meta: string[] = [
    data.players === 1 ? '1 player' : `${data.players} players`,
  ]
  if (scope === 'week') meta.unshift(data.label)
  panel.append(h('p', {class: 'card-sub muted', text: meta.join(' · ')}))

  if (data.entries.length === 0) {
    panel.append(
      h('p', {
        class: 'muted',
        text:
          scope === 'week'
            ? 'A new week has begun. No one is ranked yet. Finish a board to take the lead.'
            : 'No finished games yet. Finish a board to open the hall.',
      }),
    )
  } else {
    const me = data.me
    const list = h('ol', {class: 'lb-list'})
    for (const entry of data.entries) {
      list.append(renderRow(entry, me !== null && me.rank === entry.rank, true))
    }
    panel.append(list)
    if (me && !data.entries.some(e => e.rank === me.rank)) {
      panel.append(
        h('p', {
          class: 'lb-row is-me',
          text: `You: #${me.rank} · ${pts(me.score)} · ${games(me.games)}`,
        }),
      )
    }
  }

  const line = rivalryLine(scope, data)
  if (line) panel.append(line)

  if (scope === 'week' && data.previous && data.previous.length > 0) {
    panel.append(
      h(
        'div',
        {class: 'f-leaderboards-prev'},
        h('p', {class: 'card-sub muted', text: 'Last week'}),
        h(
          'ol',
          {class: 'f-leaderboards-podium'},
          ...data.previous.map(e =>
            h(
              'li',
              {},
              h('span', {class: 'lb-rank', text: `#${e.rank}`}),
              h('span', {class: 'lb-name', text: `u/${e.username}`}),
              h('span', {class: 'lb-score', text: pts(e.score)}),
            ),
          ),
        ),
      ),
    )
  }

  const foot =
    scope === 'week' && data.resetsAt
      ? `This week’s total (Monday to Sunday, UTC) from today’s and yesterday’s posts. Resets in ${durationText(data.resetsAt - Date.now())}.`
      : scope === 'all'
        ? 'Total score of boards finished on the day they were live. Players who stop playing drop off after 30 days.'
        : ''
  if (foot)
    panel.append(h('p', {class: 'f-leaderboards-note muted', text: foot}))
  if (s.loading)
    panel.append(
      h('p', {
        class: 'f-leaderboards-note muted',
        text: 'Updating…',
        attrs: {role: 'status'},
      }),
    )
}

// ------------------------------------------------------------------ section

function select(scope: LbScope, focus: boolean): void {
  if (scope === active) return
  active = scope
  saveLocal(TAB_KEY, scope)
  void ensure(scope)
  render()
  if (focus)
    root?.querySelector<HTMLElement>(`#f-leaderboards-tab-${scope}`)?.focus()
}

function onTabKey(ev: KeyboardEvent): void {
  const i = tabs.findIndex(t => t.scope === active)
  let next = -1
  if (ev.key === 'ArrowRight') next = (i + 1) % tabs.length
  else if (ev.key === 'ArrowLeft') next = (i - 1 + tabs.length) % tabs.length
  else if (ev.key === 'Home') next = 0
  else if (ev.key === 'End') next = tabs.length - 1
  const t = tabs[next]
  if (!t) return
  ev.preventDefault()
  select(t.scope, true)
}

function render(): void {
  const el = root
  if (!el) return
  const hadTabFocus =
    document.activeElement instanceof HTMLElement &&
    document.activeElement.classList.contains('f-leaderboards-tab') &&
    el.contains(document.activeElement)
  clear(el)

  const tablist = h('div', {
    class: 'f-leaderboards-tabs',
    attrs: {role: 'tablist', 'aria-label': 'Leaderboard period'},
  })
  for (const t of tabs) {
    const selected = t.scope === active
    tablist.append(
      h('button', {
        class: `f-leaderboards-tab${selected ? ' is-active' : ''}`,
        text: tabLabel(t.scope),
        attrs: {
          type: 'button',
          role: 'tab',
          id: `f-leaderboards-tab-${t.scope}`,
          'aria-selected': String(selected),
          'aria-controls': 'f-leaderboards-panel',
          tabindex: selected ? '0' : '-1',
        },
        on: {
          click: () => select(t.scope, false),
          keydown: onTabKey,
        },
      }),
    )
  }

  const panel = h('div', {
    class: 'f-leaderboards-panel stack',
    attrs: {
      role: 'tabpanel',
      id: 'f-leaderboards-panel',
      'aria-labelledby': `f-leaderboards-tab-${active}`,
    },
  })
  if (active === 'today') renderTodayPanel(panel)
  else renderAggregatePanel(panel, active)

  const card = h(
    'div',
    {class: 'card stack'},
    h(
      'div',
      {class: 'f-leaderboards-head'},
      h('h2', {class: 'card-title', text: titleFor(active)}),
      tablist,
    ),
    panel,
  )
  el.append(card)
  if (hadTabFocus)
    el.querySelector<HTMLElement>(`#f-leaderboards-tab-${active}`)?.focus()
}

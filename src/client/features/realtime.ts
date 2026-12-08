// Feature "realtime": a live ticker in the header slot ("● 12 answers in the last hour ·
// 5 finishes · 3 here now") and a finisher feed strip ("u/olive_owl just found 8/8 🏛️"),
// both fed by the post's Devvit realtime channel. A visible-only heartbeat keeps presence
// fresh and resyncs counts when the socket is down. Finishes nudge the leaderboard to
// refresh (at most every 15 s) via the 'agora:leaderboard-refresh' DOM event.
import {connectRealtime, disconnectRealtime} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  isCounts,
  isRealtimeMsg,
  REALTIME_FEED_GAP_MS,
  REALTIME_LB_NUDGE_MS,
  REALTIME_PING_MIN_SECONDS,
  REALTIME_PING_MS,
  type RealtimeCounts,
  RealtimeEndpoint,
  type RealtimeFinishMsg,
  type RealtimeMsg,
  type RealtimePingRsp,
  type RealtimePrivacyRsp,
  type RealtimeState,
} from '../../shared/features/realtime.ts'
import {pluralLocale} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'realtime'
/** How long one feed item stays visible (less than the gap so items never overlap). */
const FEED_SHOW_MS = 3_600
/** Pending feed items kept while throttled; older ones are dropped. */
const FEED_QUEUE_MAX = 4
/** Feed items remembered for the "Live" modal. */
const HISTORY_MAX = 20

type Conn = 'connecting' | 'live' | 'offline'
type FeedItem = {text: string; at: number}

let ctxRef: FeatureCtx | null = null
let info: RealtimeState | null = null
let counts: RealtimeCounts | null = null
let conn: Conn = 'connecting'
let channel: string | null = null

let tickerEl: HTMLButtonElement | null = null
let dotEl: HTMLElement | null = null
let textEl: HTMLElement | null = null
let feedEl: HTMLElement | null = null

const queue: FeedItem[] = []
const history: FeedItem[] = []
let feedBusyUntil = 0
let feedTimer: ReturnType<typeof setTimeout> | undefined
let hideTimer: ReturnType<typeof setTimeout> | undefined

let lastNudge = 0
let nudgeTimer: ReturnType<typeof setTimeout> | undefined

let pingTimer: ReturnType<typeof setInterval> | undefined
let lastPing = 0
let pinging = false

let modalBody: HTMLElement | null = null

// ------------------------------------------------------------------ helpers

function isState(v: unknown): v is RealtimeState {
  if (typeof v !== 'object' || v === null) return false
  const s = v as Partial<RealtimeState>
  return (
    typeof s.channel === 'string' &&
    /^[A-Za-z0-9_]+$/.test(s.channel) &&
    typeof s.postDay === 'number' &&
    typeof s.live === 'boolean' &&
    typeof s.hidden === 'boolean' &&
    typeof s.signedIn === 'boolean' &&
    (s.me === null || typeof s.me === 'string') &&
    isCounts(s.counts)
  )
}

const num = (n: number): string => n.toLocaleString('en-US')
function timeAgo(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  return `${Math.round(m / 60)}h ago`
}

/** Applies counts only if they are at least as fresh as what we show. */
function applyCounts(next: RealtimeCounts): void {
  if (counts && next.at < counts.at) return
  const changed =
    !counts ||
    counts.answersLastHour !== next.answersLastHour ||
    counts.finishes !== next.finishes ||
    counts.here !== next.here
  counts = next
  renderTicker(changed)
}

function tickerParts(c: RealtimeCounts, live: boolean): string[] {
  const parts: string[] = []
  if (live && c.answersLastHour !== null) {
    parts.push(`${pluralLocale(c.answersLastHour, 'answer')} in the last hour`)
  }
  parts.push(pluralLocale(c.finishes, 'finish', 'finishes'))
  if (!live && c.finishesLastHour > 0) {
    parts.push(`${num(c.finishesLastHour)} in the last hour`)
  }
  if (c.here !== null && c.here > 0) parts.push(`${num(c.here)} here now`)
  return parts
}

function renderTicker(bump = false): void {
  if (!tickerEl || !dotEl || !textEl) return
  if (!info || !counts) {
    tickerEl.hidden = true
    return
  }
  tickerEl.hidden = false
  const text = tickerParts(counts, info.live).join(' · ')
  textEl.textContent = text
  dotEl.dataset.conn = conn
  const connLabel =
    conn === 'live'
      ? 'Live'
      : conn === 'connecting'
        ? 'Connecting'
        : 'Updates every minute'
  tickerEl.setAttribute('aria-label', `${connLabel}: ${text}. Open live feed.`)
  tickerEl.title = connLabel
  if (bump && !reduceMotion()) {
    textEl.classList.remove('f-realtime-bump')
    // Force reflow so the animation restarts.
    void textEl.offsetWidth
    textEl.classList.add('f-realtime-bump')
  }
  renderModal()
}

// ------------------------------------------------------------------ feed

function finishText(m: RealtimeFinishMsg): string {
  const who = m.who ? `u/${m.who}` : 'A citizen'
  const score = `${num(m.found)}/${num(m.tiles)}`
  if (m.status === 'won') return `${who} just found ${score} 🏛️`
  return `${who} just found ${score}`
}

function enqueue(item: FeedItem): void {
  history.unshift(item)
  if (history.length > HISTORY_MAX) history.length = HISTORY_MAX
  queue.push(item)
  while (queue.length > FEED_QUEUE_MAX) queue.shift()
  renderModal()
  pump()
}

function pump(): void {
  if (feedTimer !== undefined) return
  const wait = feedBusyUntil - Date.now()
  if (wait > 0) {
    feedTimer = setTimeout(() => {
      feedTimer = undefined
      pump()
    }, wait)
    return
  }
  const next = queue.shift()
  if (!next || !feedEl) return
  feedBusyUntil = Date.now() + REALTIME_FEED_GAP_MS
  showFeed(next)
  if (queue.length > 0) pump()
}

function showFeed(item: FeedItem): void {
  if (!feedEl) return
  clear(feedEl)
  const el = h('p', {class: 'f-realtime-feed-item', text: item.text})
  if (reduceMotion()) el.classList.add('f-realtime-still')
  feedEl.append(el)
  feedEl.hidden = false
  if (hideTimer !== undefined) clearTimeout(hideTimer)
  hideTimer = setTimeout(() => {
    hideTimer = undefined
    if (!feedEl) return
    if (reduceMotion()) {
      feedEl.hidden = true
      clear(feedEl)
      return
    }
    el.classList.add('f-realtime-out')
    setTimeout(() => {
      if (el.isConnected && feedEl && feedEl.lastChild === el) {
        feedEl.hidden = true
        clear(feedEl)
      }
    }, 250)
  }, FEED_SHOW_MS)
}

/** Asks the leaderboard to refetch, at most once per REALTIME_LB_NUDGE_MS (trailing). */
function nudgeLeaderboard(): void {
  const wait = lastNudge + REALTIME_LB_NUDGE_MS - Date.now()
  if (wait <= 0) {
    lastNudge = Date.now()
    document.dispatchEvent(new CustomEvent('agora:leaderboard-refresh'))
    return
  }
  if (nudgeTimer !== undefined) return
  nudgeTimer = setTimeout(() => {
    nudgeTimer = undefined
    nudgeLeaderboard()
  }, wait)
}

// ------------------------------------------------------------------ realtime

function onMessage(data: unknown): void {
  if (!isRealtimeMsg(data) || !info) return
  const msg: RealtimeMsg = data
  if (msg.postDay !== info.postDay) return
  applyCounts(msg.counts)
  if (msg.t !== 'finish') return
  nudgeLeaderboard()
  if (info.me && msg.self === info.me) return
  if (msg.tiles <= 0) return
  enqueue({text: finishText(msg), at: Date.now()})
}

function setConn(next: Conn): void {
  conn = next
  renderTicker()
}

function connect(name: string): void {
  if (channel === name) return
  if (channel) {
    try {
      disconnectRealtime(channel)
    } catch (err) {
      console.error('realtime: disconnect failed', err)
    }
  }
  channel = name
  setConn('connecting')
  try {
    connectRealtime({
      channel: name,
      onConnect: () => setConn('live'),
      onDisconnect: () => setConn('offline'),
      onMessage: onMessage,
    })
  } catch (err) {
    // Outside Reddit (local preview) or realtime unavailable: the heartbeat keeps counts fresh.
    console.error('realtime: connect failed', err)
    setConn('offline')
  }
  // If no subscription confirmation arrives, say so honestly instead of "Live".
  setTimeout(() => {
    if (channel === name && conn === 'connecting') setConn('offline')
  }, 10_000)
}

// ------------------------------------------------------------------ heartbeat

async function ping(force = false): Promise<void> {
  const ctx = ctxRef
  if (!ctx || !info || pinging) return
  if (document.visibilityState === 'hidden') return
  const minGap = REALTIME_PING_MIN_SECONDS * 1000 + 500
  if (!force && Date.now() - lastPing < REALTIME_PING_MS - 1000) return
  if (Date.now() - lastPing < minGap) return
  pinging = true
  lastPing = Date.now()
  const rsp = await ctx.post<RealtimePingRsp>(RealtimeEndpoint.Ping)
  pinging = false
  if (rsp.ok && isCounts(rsp.data.counts)) applyCounts(rsp.data.counts)
}

function startHeartbeat(): void {
  if (pingTimer !== undefined) return
  pingTimer = setInterval(() => void ping(), REALTIME_PING_MS)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void ping(true)
  })
}

// ------------------------------------------------------------------ modal

function renderModal(): void {
  const body = modalBody
  if (!body?.isConnected) {
    modalBody = null
    return
  }
  clear(body)
  const c = counts
  const s = info
  if (!c || !s) {
    body.append(h('p', {class: 'muted', text: 'Live numbers are loading…'}))
    return
  }
  const statusText =
    conn === 'live'
      ? 'Connected. Numbers update as they happen.'
      : conn === 'connecting'
        ? 'Connecting to the live channel…'
        : 'Live updates are unavailable right now; numbers refresh about once a minute.'
  body.append(
    h(
      'p',
      {class: 'f-realtime-status'},
      h('span', {
        class: 'f-realtime-dot',
        attrs: {'aria-hidden': 'true', 'data-conn': conn},
      }),
      h('span', {text: statusText}),
    ),
  )

  const stats = h('div', {class: 'f-realtime-stats', attrs: {role: 'list'}})
  const stat = (value: string, label: string): HTMLElement =>
    h(
      'div',
      {class: 'f-realtime-stat', attrs: {role: 'listitem'}},
      h('span', {class: 'f-realtime-stat-value', text: value}),
      h('span', {class: 'f-realtime-stat-label', text: label}),
    )
  if (s.live && c.answersLastHour !== null) {
    stats.append(stat(num(c.answersLastHour), 'answers, last hour'))
  }
  stats.append(stat(num(c.finishes), 'finished this board'))
  stats.append(stat(num(c.finishesLastHour), 'finished, last hour'))
  if (c.here !== null) stats.append(stat(num(c.here), 'here now'))
  body.append(stats)

  body.append(
    h(
      'p',
      {class: 'muted f-realtime-note'},
      '“Here now” counts signed-in players with this post open in the last two minutes. ',
      s.live
        ? 'Answers count each player once, at their latest answer.'
        : 'Answers for this day are closed.',
    ),
  )

  body.append(h('h3', {class: 'f-realtime-h', text: 'Recent finishes'}))
  if (history.length === 0) {
    body.append(
      h('p', {
        class: 'muted',
        text: 'Nobody has finished since you opened the post. Finishes appear here as they happen.',
      }),
    )
  } else {
    const list = h('ul', {class: 'f-realtime-history'})
    for (const item of history) {
      list.append(
        h(
          'li',
          {},
          h('span', {text: item.text}),
          h('span', {class: 'muted', text: timeAgo(item.at)}),
        ),
      )
    }
    body.append(list)
  }

  body.append(privacyControl(s))
}

function privacyControl(s: RealtimeState): HTMLElement {
  const wrap = h('div', {class: 'f-realtime-privacy'})
  if (!s.signedIn) {
    wrap.append(
      h('p', {
        class: 'muted',
        text: 'Players who are not logged in never appear by name.',
      }),
    )
    return wrap
  }
  const id = 'f-realtime-hide'
  const box = h('input', {
    attrs: {type: 'checkbox', id, class: 'f-realtime-check'},
  })
  box.checked = s.hidden
  const msg = h('p', {
    class: 'muted f-realtime-note',
    attrs: {'aria-live': 'polite'},
  })
  box.addEventListener('change', async () => {
    const want = box.checked
    box.disabled = true
    const rsp = await ctxRef?.post<RealtimePrivacyRsp>(
      RealtimeEndpoint.Privacy,
      {hidden: want},
    )
    box.disabled = false
    if (rsp?.ok && info) {
      info = {...info, hidden: rsp.data.hidden}
      box.checked = rsp.data.hidden
      msg.textContent = rsp.data.hidden
        ? 'Your finishes will show as “A citizen”.'
        : 'Your username will show when you finish.'
    } else {
      box.checked = !want
      msg.textContent = rsp && !rsp.ok ? rsp.error.error : 'Couldn’t save.'
    }
  })
  wrap.append(
    h(
      'label',
      {class: 'f-realtime-toggle', attrs: {for: id}},
      box,
      h('span', {text: 'Hide my username in the live feed'}),
    ),
    msg,
  )
  return wrap
}

function openLiveModal(): void {
  const ctx = ctxRef
  if (!ctx) return
  const body = h('div', {class: 'stack f-realtime-modal'})
  modalBody = body
  renderModal()
  ctx.openModal('Live in the Agora', body, {
    onClose: () => {
      modalBody = null
    },
  })
  void ping(true)
}

// ------------------------------------------------------------------ lifecycle

function build(ctx: FeatureCtx): void {
  if (tickerEl) return
  dotEl = h('span', {class: 'f-realtime-dot', attrs: {'aria-hidden': 'true'}})
  textEl = h('span', {class: 'f-realtime-text'})
  tickerEl = h(
    'button',
    {class: 'f-realtime-ticker', attrs: {type: 'button'}},
    dotEl,
    textEl,
  )
  tickerEl.hidden = true
  tickerEl.addEventListener('click', openLiveModal)
  // An overlay under the ticker (no layout shift while playing) and deliberately not a live
  // region: other players' finishes would interrupt screen-reader users every few seconds.
  // The same items are listed in the "Live" modal.
  feedEl = h('div', {class: 'f-realtime-feed'})
  feedEl.hidden = true
  ctx.slots.header.append(h('div', {class: 'f-realtime'}, tickerEl, feedEl))
}

function sync(state: StateRsp, ctx: FeatureCtx): void {
  const raw = state.extras?.[ID]
  if (!isState(raw)) {
    // Feature unavailable for this load (server error): keep the last good view if any.
    if (!info && tickerEl) tickerEl.hidden = true
    return
  }
  const dayChanged = info !== null && info.postDay !== raw.postDay
  info = raw
  if (dayChanged) counts = null
  applyCounts(raw.counts)
  build(ctx)
  connect(raw.channel)
  const first = pingTimer === undefined
  startHeartbeat()
  // The heartbeat is the only thing that records presence: send the first one right away.
  if (first) void ping(true)
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    build(ctx)
    const s = ctx.state()
    if (s) sync(s, ctx)
  },
  onState(state, ctx) {
    ctxRef = ctx
    sync(state, ctx)
  },
})

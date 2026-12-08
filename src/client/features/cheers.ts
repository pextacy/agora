// Feature "cheers": a small cheer bar in the footer slot (👏 🔥 🏛️ 🫒 with today's counts).
// A cheer floats up across the screen for everyone viewing the post, delivered over the post's
// own Devvit realtime channel (agora_cheers_<postDay>). Reduced motion (or the "floating cheers"
// toggle off): no floats, the counter just updates. One cheer per 5 s (server-enforced; the
// client mirrors the cooldown). Server: src/server/features/cheers.ts.
import {
  connectRealtime,
  disconnectRealtime,
  showLoginPrompt,
} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  CHEER_EMOJI,
  CHEER_KINDS,
  CHEER_LABEL,
  CHEERS_POLL_MS,
  type CheerCounts,
  type CheerKind,
  type CheerSendRsp,
  type CheersCountsRsp,
  CheersEndpoint,
  type CheersState,
  emptyCheerCounts,
  isCheerCounts,
  isCheerMsg,
  isCheersState,
  mergeCheerCounts,
} from '../../shared/features/cheers.ts'
import {announce, h} from '../dom.ts'
import {loadLocal, reduceMotion, saveLocal} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'cheers'
const FLOATS_KEY = 'f:cheers:floats'
/** Floating emoji on screen at once; extra cheers only bump the counter. */
const FLOATS_MAX = 14
/** Float animation length (keep in sync with cheers.css). */
const FLOAT_MS = 2_400
/** How long the count highlight stays after a bump. */
const BUMP_MS = 700

type Conn = 'connecting' | 'live' | 'offline'

let ctxRef: FeatureCtx | null = null
let info: CheersState | null = null
let counts: CheerCounts = emptyCheerCounts()
let mine = 0
/** Client epoch ms when the next cheer is allowed. */
let cooldownUntil = 0
let cooldownTimer: ReturnType<typeof setTimeout> | undefined
let busy = false
let channel: string | null = null
let conn: Conn = 'connecting'
let pollTimer: ReturnType<typeof setInterval> | undefined
let floatsOn = loadLocal<boolean>(FLOATS_KEY, true) !== false

/** Random per-tab nonce: our own echo from the channel is skipped (we already floated it). */
const nonce = makeNonce()

let root: HTMLElement | null = null
let layer: HTMLElement | null = null
let statusEl: HTMLElement | null = null
let coolEl: HTMLElement | null = null
let coolFill: HTMLElement | null = null
let toggleEl: HTMLButtonElement | null = null
const buttons = new Map<CheerKind, HTMLButtonElement>()
const countEls = new Map<CheerKind, HTMLElement>()
const bumpTimers = new Map<CheerKind, ReturnType<typeof setTimeout>>()

// ------------------------------------------------------------------ helpers

function makeNonce(): string {
  let out = ''
  for (let i = 0; i < 3; i++) {
    out += Math.floor(Math.random() * 0x100000000)
      .toString(36)
      .padStart(7, '0')
  }
  return out.slice(0, 20)
}

const num = (n: number): string => n.toLocaleString('en-US')

function signedIn(ctx: FeatureCtx): boolean {
  if (info) return info.signedIn
  return ctx.state()?.username != null
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to send cheers.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('cheers: showLoginPrompt failed', err)
  }
}

const coolingDown = (): boolean => Date.now() < cooldownUntil

// ------------------------------------------------------------------ rendering

function buttonLabel(kind: CheerKind): string {
  const n = counts[kind]
  return `Send ${CHEER_LABEL[kind]} cheer (${num(n)} today)`
}

function renderCounts(): void {
  for (const kind of CHEER_KINDS) {
    const c = countEls.get(kind)
    if (c) c.textContent = num(counts[kind])
    buttons.get(kind)?.setAttribute('aria-label', buttonLabel(kind))
  }
  if (statusEl) {
    const total = counts.total
    const parts = [
      total === 0
        ? 'Be the first to cheer today'
        : `${num(total)} ${total === 1 ? 'cheer' : 'cheers'} today`,
    ]
    if (mine > 0) parts.push(`you sent ${num(mine)}`)
    statusEl.textContent = parts.join(' · ')
  }
}

function renderCooldown(): void {
  const cooling = coolingDown() || busy
  for (const b of buttons.values()) {
    // aria-disabled (not disabled) keeps keyboard focus on the button during the cooldown.
    b.setAttribute('aria-disabled', String(cooling))
    b.classList.toggle('is-cooling', cooling)
  }
  if (!coolEl || !coolFill) return
  const left = cooldownUntil - Date.now()
  if (left <= 0) {
    coolEl.hidden = true
    return
  }
  coolEl.hidden = false
  const fill = coolFill
  if (reduceMotion()) {
    fill.style.transition = 'none'
    fill.style.transform = 'scaleX(1)'
    return
  }
  // Drain the bar over the remaining cooldown.
  fill.style.transition = 'none'
  fill.style.transform = 'scaleX(1)'
  void fill.offsetWidth
  fill.style.transition = `transform ${left}ms linear`
  fill.style.transform = 'scaleX(0)'
}

function startCooldown(ms: number): void {
  cooldownUntil = Math.max(cooldownUntil, Date.now() + Math.max(0, ms))
  if (cooldownTimer !== undefined) clearTimeout(cooldownTimer)
  if (cooldownUntil > Date.now()) {
    cooldownTimer = setTimeout(
      () => {
        cooldownTimer = undefined
        renderCooldown()
      },
      cooldownUntil - Date.now() + 30,
    )
  }
  renderCooldown()
}

function renderToggle(): void {
  if (!toggleEl) return
  toggleEl.setAttribute('aria-pressed', String(floatsOn))
  toggleEl.textContent = floatsOn ? 'Floating: on' : 'Floating: off'
  toggleEl.title = floatsOn
    ? 'Hide cheers floating across the screen'
    : 'Show cheers floating across the screen'
}

function bump(kind: CheerKind): void {
  const el = countEls.get(kind)?.parentElement
  if (!el) return
  el.classList.remove('f-cheers-bump')
  void el.offsetWidth
  el.classList.add('f-cheers-bump')
  const prev = bumpTimers.get(kind)
  if (prev !== undefined) clearTimeout(prev)
  bumpTimers.set(
    kind,
    setTimeout(() => {
      el.classList.remove('f-cheers-bump')
      bumpTimers.delete(kind)
    }, BUMP_MS),
  )
}

/** Floats one emoji up the screen (skipped in reduced motion / floats off / too many). */
function float(kind: CheerKind): void {
  bump(kind)
  if (!floatsOn || reduceMotion() || !layer) return
  if (document.visibilityState === 'hidden') return
  if (layer.childElementCount >= FLOATS_MAX) return
  const el = h('span', {class: 'f-cheers-float', text: CHEER_EMOJI[kind]})
  el.style.left = `${6 + Math.random() * 82}%`
  el.style.setProperty(
    '--f-cheers-drift',
    `${Math.round(Math.random() * 60 - 30)}px`,
  )
  el.style.setProperty(
    '--f-cheers-tilt',
    `${Math.round(Math.random() * 30 - 15)}deg`,
  )
  let gone = false
  const remove = () => {
    if (gone) return
    gone = true
    el.remove()
  }
  el.addEventListener('animationend', remove)
  setTimeout(remove, FLOAT_MS + 400)
  layer.append(el)
}

function applyCounts(next: CheerCounts): void {
  counts = mergeCheerCounts(counts, next)
  renderCounts()
}

// ------------------------------------------------------------------ actions

async function send(kind: CheerKind): Promise<void> {
  const ctx = ctxRef
  if (!ctx || !info) return
  if (!signedIn(ctx)) {
    promptLogin(ctx)
    return
  }
  if (busy) return
  if (coolingDown()) {
    const secs = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 1000))
    ctx.toast(`Next cheer in ${secs}s.`)
    return
  }
  busy = true
  renderCooldown()
  // Optimistic: float right away; the server's counts follow.
  float(kind)
  const day = info.postDay
  const rsp = await ctx.post<CheerSendRsp>(CheersEndpoint.Send, {
    kind,
    from: nonce,
  })
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    if (rsp.error.code === 'rate_limited') startCooldown(1_000)
    renderCooldown()
    return
  }
  if (info?.postDay !== day) return
  if (isCheerCounts(rsp.data.counts)) applyCounts(rsp.data.counts)
  if (typeof rsp.data.mine === 'number') mine = Math.max(mine, rsp.data.mine)
  renderCounts()
  startCooldown(rsp.data.cooldownMs)
  announce(`You sent a ${CHEER_LABEL[kind]} cheer.`)
  if (!rsp.data.delivered)
    ctx.toast('Cheer counted, but live delivery is down.')
}

function toggleFloats(): void {
  floatsOn = !floatsOn
  saveLocal(FLOATS_KEY, floatsOn)
  if (!floatsOn && layer) layer.replaceChildren()
  renderToggle()
  announce(floatsOn ? 'Floating cheers on.' : 'Floating cheers off.')
}

// ------------------------------------------------------------------ realtime

function onMessage(data: unknown): void {
  if (!isCheerMsg(data) || !info || data.postDay !== info.postDay) return
  applyCounts(data.counts)
  // Our own cheer already floated when we sent it.
  if (data.from !== '' && data.from === nonce) return
  float(data.kind)
}

async function poll(): Promise<void> {
  const ctx = ctxRef
  if (!ctx || !info || conn === 'live') return
  if (document.visibilityState === 'hidden') return
  const day = info.postDay
  const rsp = await ctx.get<CheersCountsRsp>(CheersEndpoint.Counts)
  if (!rsp.ok || info?.postDay !== day || rsp.data.postDay !== day) return
  if (isCheerCounts(rsp.data.counts)) applyCounts(rsp.data.counts)
}

function setConn(next: Conn): void {
  conn = next
  root?.setAttribute('data-conn', next)
  if (next === 'offline' && pollTimer === undefined) {
    pollTimer = setInterval(() => void poll(), CHEERS_POLL_MS)
  } else if (next === 'live' && pollTimer !== undefined) {
    clearInterval(pollTimer)
    pollTimer = undefined
  }
}

function connect(name: string): void {
  if (channel === name) return
  if (channel) {
    try {
      disconnectRealtime(channel)
    } catch (err) {
      console.error('cheers: disconnect failed', err)
    }
  }
  channel = name
  setConn('connecting')
  try {
    connectRealtime({
      channel: name,
      onConnect: () => setConn('live'),
      onDisconnect: () => setConn('offline'),
      onMessage,
    })
  } catch (err) {
    // Outside Reddit (local preview) or realtime unavailable: fall back to polling.
    console.error('cheers: connect failed', err)
    setConn('offline')
  }
  setTimeout(() => {
    if (channel === name && conn === 'connecting') setConn('offline')
  }, 10_000)
}

// ------------------------------------------------------------------ lifecycle

function build(ctx: FeatureCtx): void {
  if (root) return
  const row = h('div', {
    class: 'f-cheers-row',
    attrs: {role: 'group', 'aria-label': 'Send a cheer'},
  })
  for (const kind of CHEER_KINDS) {
    const count = h('span', {class: 'f-cheers-count', text: '0'})
    countEls.set(kind, count)
    const btn = h(
      'button',
      {
        class: 'btn f-cheers-btn',
        attrs: {
          type: 'button',
          'data-kind': kind,
          'aria-label': buttonLabel(kind),
        },
      },
      h('span', {
        class: 'f-cheers-emoji',
        text: CHEER_EMOJI[kind],
        attrs: {'aria-hidden': 'true'},
      }),
      count,
    )
    btn.title = CHEER_LABEL[kind]
    btn.addEventListener('click', () => void send(kind))
    buttons.set(kind, btn)
    row.append(btn)
  }
  statusEl = h('p', {class: 'f-cheers-status muted'})
  coolFill = h('span', {class: 'f-cheers-cool-fill'})
  coolEl = h(
    'div',
    {class: 'f-cheers-cool', attrs: {'aria-hidden': 'true'}},
    coolFill,
  )
  coolEl.hidden = true
  toggleEl = h('button', {
    class: 'f-cheers-toggle',
    attrs: {type: 'button', 'aria-label': 'Floating cheers'},
  })
  toggleEl.addEventListener('click', toggleFloats)
  root = h(
    'section',
    {class: 'card f-cheers', attrs: {'aria-label': 'Cheers'}},
    h(
      'div',
      {class: 'f-cheers-head'},
      h('h2', {class: 'card-sub f-cheers-title', text: 'Cheer the agora'}),
      toggleEl,
    ),
    row,
    coolEl,
    statusEl,
  )
  root.hidden = true
  ctx.slots.footer.append(root)
  // Decorative overlay: not a live region (other players' cheers would interrupt readers).
  layer = h('div', {class: 'f-cheers-layer', attrs: {'aria-hidden': 'true'}})
  document.body.append(layer)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void poll()
    else layer?.replaceChildren()
  })
  renderToggle()
}

function sync(state: StateRsp, ctx: FeatureCtx): void {
  const raw = state.extras?.[ID]
  if (!isCheersState(raw)) {
    // Feature unavailable for this load: keep the last good view, if any.
    if (!info && root) root.hidden = true
    return
  }
  build(ctx)
  const dayChanged = info === null || info.postDay !== raw.postDay
  info = raw
  if (dayChanged) {
    counts = emptyCheerCounts()
    mine = 0
    layer?.replaceChildren()
  }
  applyCounts(raw.counts)
  mine = dayChanged ? raw.mine : Math.max(mine, raw.mine)
  if (raw.cooldownMs > 0) startCooldown(raw.cooldownMs)
  if (root) root.hidden = false
  renderCounts()
  renderCooldown()
  connect(raw.channel)
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    const s = ctx.state()
    if (s) sync(s, ctx)
  },
  onState(state, ctx) {
    ctxRef = ctx
    sync(state, ctx)
  },
})

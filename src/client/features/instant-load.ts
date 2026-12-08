// Feature "instant-load": paints a lightweight "last seen" preview of this post (day, prompt,
// progress) in the header slot the moment the bundle runs, before the first api/state response
// arrives, then removes it once fresh state is rendered. Previews are a stripped snapshot (no
// username, answer text, tile labels or extras), keyed per post + hashed user id, version-keyed,
// size-capped and expire after 6h (see src/shared/features/instant-load.ts).
// Also shows a "You are offline" banner from navigator.onLine / online / offline events and
// queues a refresh for when the connection returns (confirmed with a tiny server ping first).
// A hub panel lets the player turn the preview off and clear saved previews.
import {context} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  agoText,
  CACHE_MAX_AGE_MS,
  CACHE_VERSION,
  type CacheFile,
  cacheKey,
  emptyCache,
  entryKey,
  INSTANT_LOAD_ID,
  InstantLoadEndpoint,
  type InstantLoadExtras,
  type PingRsp,
  parseCache,
  previewSummary,
  putEntry,
  type Snapshot,
  snapshotOf,
} from '../../shared/features/instant-load.ts'
import {h, prefersReducedMotion} from '../dom.ts'
import {loadLocal, saveLocal} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, featureApi, registerFeature} from './registry.ts'

const ID = INSTANT_LOAD_ID
/** saveLocal/loadLocal key (stored as 'agora:f:instant-load:prefs'; not a cache version key). */
const PREFS_KEY = 'f:instant-load:prefs'
/** Matches only versioned cache keys (CACHE_KEY_PREFIX + 'v<n>'), so stale versions can be purged without touching prefs. */
const VERSION_KEY_RE = /^agora:f:instant-load:v\d+$/
/** Backoff between reconnect probes while the server stays unreachable. */
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000]
/** Clamp for a server-provided max age. */
const MIN_AGE_MS = 60_000
const MAX_AGE_MS = 24 * 60 * 60 * 1000

type Prefs = {preview: boolean}
type NetPhase = 'online' | 'offline' | 'reconnecting' | 'unreachable'

let ctxRef: FeatureCtx | null = null
let maxAgeMs = CACHE_MAX_AGE_MS
/** False after the server announced a different cache version (we neither read nor write). */
let cacheUsable = true
let previewEl: HTMLElement | null = null
let previewSavedAt = 0
let offlineEl: HTMLElement | null = null
let phase: NetPhase = 'online'
/** A state refresh is owed once the connection is back. */
let refreshQueued = false
let reconnecting = false
let retryIndex = 0
let retryTimer: ReturnType<typeof setTimeout> | undefined
let errorObserver: MutationObserver | null = null

// ------------------------------------------------------------------ environment

/** Devvit's client context is undefined outside a Reddit web view (local dev, tests). */
function devvitContext(): {postId?: string; userId?: string} | undefined {
  try {
    return (
      (context as unknown as {postId?: string; userId?: string} | undefined) ??
      undefined
    )
  } catch {
    return undefined
  }
}

function currentEntryKey(): string | null {
  const c = devvitContext()
  const postId = c?.postId
  if (typeof postId !== 'string' || postId.length === 0 || postId.length > 40)
    return null
  return entryKey(postId, c?.userId ?? null)
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

function prefs(): Prefs {
  const p = loadLocal<Partial<Prefs> | null>(PREFS_KEY, null)
  return {preview: p?.preview !== false}
}

function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false
}

function reduceMotion(): boolean {
  return prefersReducedMotion()
}

// ------------------------------------------------------------------ cache

function readCache(): CacheFile {
  const s = storage()
  if (!s || !cacheUsable) return emptyCache()
  try {
    return parseCache(s.getItem(cacheKey()), Date.now(), maxAgeMs)
  } catch {
    return emptyCache()
  }
}

/** Removes caches written by other schema versions. */
function purgeOtherVersions(): void {
  const s = storage()
  if (!s) return
  try {
    const stale: string[] = []
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i)
      if (k && k !== cacheKey() && VERSION_KEY_RE.test(k)) stale.push(k)
    }
    for (const k of stale) s.removeItem(k)
  } catch {
    // Storage unavailable; nothing to purge.
  }
}

function clearCache(): void {
  const s = storage()
  if (!s) return
  try {
    const keys: string[] = []
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i)
      if (k && VERSION_KEY_RE.test(k)) keys.push(k)
    }
    for (const k of keys) s.removeItem(k)
  } catch {
    // ignore
  }
}

function saveSnapshot(state: StateRsp | null): void {
  if (!state || !cacheUsable || !prefs().preview) return
  const key = currentEntryKey()
  const s = storage()
  if (!key || !s) return
  try {
    const {json, cache} = putEntry(
      readCache(),
      key,
      snapshotOf(state),
      Date.now(),
      {
        maxAgeMs,
      },
    )
    if (Object.keys(cache.entries).length === 0) s.removeItem(cacheKey())
    else s.setItem(cacheKey(), json)
  } catch (err) {
    // Quota exceeded or storage blocked: drop our cache rather than keep a broken one.
    try {
      s.removeItem(cacheKey())
    } catch {
      // ignore
    }
    console.warn('instant-load: could not save preview', err)
  }
}

function cachedCount(): number {
  return Object.keys(readCache().entries).length
}

// ------------------------------------------------------------------ preview banner

function previewPrompt(s: Snapshot): string {
  return s.guess?.prompt || s.ask.prompt
}

function buildPreview(snap: Snapshot, savedAt: number): HTMLElement {
  const ago = agoText(Date.now() - savedAt)
  const summary = previewSummary(snap)
  const prompt = previewPrompt(snap)
  return h(
    'section',
    {
      class: `card f-instant-load-preview${reduceMotion() ? ' is-still' : ''}`,
      attrs: {
        role: 'status',
        'aria-live': 'polite',
        'aria-busy': 'true',
        'aria-label': `Last seen ${ago}: Day ${snap.day}. Loading the latest game.`,
      },
    },
    h(
      'div',
      {class: 'f-instant-load-head'},
      h('span', {class: 'badge f-instant-load-day', text: `Day ${snap.day}`}),
      h('span', {
        class: 'muted f-instant-load-when',
        text: `Last seen ${ago} · updating…`,
      }),
    ),
    prompt ? h('p', {class: 'f-instant-load-prompt', text: prompt}) : null,
    summary
      ? h('p', {class: 'muted f-instant-load-summary', text: summary})
      : null,
    h(
      'div',
      {class: 'f-instant-load-bars', attrs: {'aria-hidden': 'true'}},
      h('span', {class: 'skeleton'}),
      h('span', {class: 'skeleton is-short'}),
    ),
  )
}

/** Paints the cached preview (if any) into the header slot; runs at import time. */
function showPreview(): void {
  if (previewEl || ctxRef || !prefs().preview) return
  const key = currentEntryKey()
  const slot = document.getElementById('slot-header')
  if (!key || !slot) return
  purgeOtherVersions()
  const entry = readCache().entries[key]
  if (!entry) return
  previewSavedAt = entry.savedAt
  previewEl = buildPreview(entry.snap, entry.savedAt)
  slot.prepend(previewEl)
  // Echo the cached day in the header until the core renders the real one.
  const label = document.getElementById('day-label')
  if (label && label.textContent?.trim() === 'Day …')
    label.textContent = `Day ${entry.snap.day}`
  watchBootError()
}

/** If the first load fails (error box shown before mount), mark the preview as stale. */
function watchBootError(): void {
  const box = document.getElementById('error')
  if (!box || typeof MutationObserver === 'undefined') return
  const check = () => {
    if (ctxRef || !previewEl) return
    if (!box.classList.contains('hidden')) markPreviewStale()
  }
  errorObserver = new MutationObserver(check)
  errorObserver.observe(box, {attributes: true, attributeFilter: ['class']})
  check()
}

function markPreviewStale(): void {
  if (!previewEl) return
  previewEl.setAttribute('aria-busy', 'false')
  previewEl.classList.add('is-stale')
  previewEl.querySelector('.f-instant-load-bars')?.remove()
  const when = previewEl.querySelector('.f-instant-load-when')
  const text = `Couldn’t refresh. Showing what you saw ${agoText(Date.now() - previewSavedAt)}`
  if (when) when.textContent = text
  previewEl.setAttribute('aria-label', text)
  if (!isOnline()) refreshQueued = true
}

function removePreview(): void {
  errorObserver?.disconnect()
  errorObserver = null
  const el = previewEl
  previewEl = null
  if (!el) return
  if (reduceMotion()) {
    el.remove()
    return
  }
  el.classList.add('is-leaving')
  setTimeout(() => el.remove(), 180)
}

// ------------------------------------------------------------------ offline banner

function bannerText(p: NetPhase): string {
  switch (p) {
    case 'offline':
      return 'You are offline. Showing the last loaded game. It will refresh when you reconnect.'
    case 'reconnecting':
      return 'Back online. Refreshing…'
    case 'unreachable':
      return 'Can’t reach Reddit right now. Retrying…'
    default:
      return ''
  }
}

function renderBanner(): void {
  const slot = document.getElementById('slot-header')
  if (!slot) return
  if (phase === 'online') {
    offlineEl?.remove()
    offlineEl = null
    return
  }
  if (!offlineEl) {
    offlineEl = h('div', {
      class: 'f-instant-load-offline',
      attrs: {role: 'status', 'aria-live': 'polite'},
    })
    slot.prepend(offlineEl)
  }
  offlineEl.dataset.phase = phase
  offlineEl.replaceChildren(
    h('span', {class: 'f-instant-load-offline-text', text: bannerText(phase)}),
    ...(phase === 'reconnecting'
      ? []
      : [
          h('button', {
            class: 'btn btn-ghost f-instant-load-retry',
            text: 'Try now',
            attrs: {type: 'button', 'aria-label': 'Try to reconnect now'},
            on: {click: () => void reconnect(true)},
          }),
        ]),
  )
}

function setPhase(p: NetPhase): void {
  if (phase === p) return
  phase = p
  renderBanner()
}

function clearRetry(): void {
  if (retryTimer !== undefined) clearTimeout(retryTimer)
  retryTimer = undefined
}

function scheduleRetry(): void {
  clearRetry()
  const delay =
    RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)]
  retryIndex++
  retryTimer = setTimeout(() => void reconnect(false), delay)
}

/** Before the first successful load the core shows an error box with a retry button. */
function retryBoot(): void {
  const box = document.getElementById('error')
  if (!box || box.classList.contains('hidden')) return
  box.querySelector<HTMLButtonElement>('button')?.click()
}

/**
 * Confirms the server is reachable (any HTTP response counts; status 0 is a network error), then
 * runs the queued refresh. Unreachable → banner + exponential-ish backoff retries.
 */
async function reconnect(manual: boolean): Promise<void> {
  if (reconnecting) return
  if (!isOnline() && !manual) {
    setPhase('offline')
    return
  }
  reconnecting = true
  clearRetry()
  setPhase('reconnecting')
  try {
    const rsp = await featureApi().get<PingRsp>(InstantLoadEndpoint.Ping)
    const reachable = rsp.ok || rsp.error.status > 0
    if (!reachable) {
      setPhase(isOnline() ? 'unreachable' : 'offline')
      if (isOnline()) scheduleRetry()
      return
    }
    retryIndex = 0
    const owed = refreshQueued
    refreshQueued = false
    setPhase('online')
    if (ctxRef) {
      if (owed || manual) await ctxRef.refresh()
      ctxRef.toast('Back online.')
    } else {
      retryBoot()
    }
  } catch (err) {
    console.error('instant-load reconnect failed', err)
    setPhase(isOnline() ? 'unreachable' : 'offline')
    if (isOnline()) scheduleRetry()
  } finally {
    reconnecting = false
  }
}

function onOffline(): void {
  clearRetry()
  refreshQueued = true
  setPhase('offline')
}

function onOnline(): void {
  retryIndex = 0
  if (phase === 'online' && !refreshQueued) return
  void reconnect(false)
}

function onVisible(): void {
  if (document.visibilityState !== 'visible') return
  if (!isOnline()) {
    onOffline()
    return
  }
  if (refreshQueued && !reconnecting) void reconnect(false)
}

function initNetwork(): void {
  if (typeof window === 'undefined') return
  window.addEventListener('offline', onOffline)
  window.addEventListener('online', onOnline)
  document.addEventListener('visibilitychange', onVisible)
  if (!isOnline()) onOffline()
}

// ------------------------------------------------------------------ hub panel

function openPanel(ctx: FeatureCtx): void {
  const count = h('span', {class: 'f-instant-load-count'})
  const status = h('p', {
    class: 'muted f-instant-load-status',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const refreshCount = () => {
    const n = cachedCount()
    count.textContent = `${n} saved ${n === 1 ? 'preview' : 'previews'} on this device (kept up to ${Math.round(maxAgeMs / 3_600_000)}h).`
  }
  const toggle = h('input', {
    attrs: {type: 'checkbox', id: 'f-instant-load-toggle'},
    on: {
      change: () => {
        const on = toggle.checked
        saveLocal(PREFS_KEY, {preview: on} satisfies Prefs)
        if (on) saveSnapshot(ctx.state())
        else clearCache()
        refreshCount()
        status.textContent = on
          ? 'Previews on: this post will open instantly next time.'
          : 'Previews off and cleared.'
      },
    },
  })
  toggle.checked = prefs().preview
  const clearBtn = h('button', {
    class: 'btn btn-ghost',
    text: 'Clear saved previews',
    attrs: {type: 'button'},
    on: {
      click: () => {
        clearCache()
        refreshCount()
        status.textContent = 'Saved previews cleared.'
      },
    },
  })
  const net = h('p', {
    class: `f-instant-load-net${isOnline() ? '' : ' is-offline'}`,
    text: isOnline() ? 'Connected' : 'Offline: will refresh when you reconnect',
  })
  refreshCount()
  ctx.openModal(
    'Instant load & offline',
    h(
      'div',
      {class: 'stack f-instant-load-panel'},
      net,
      h(
        'p',
        {class: 'muted'},
        'Agora keeps a small summary of each post you open (day, prompt, progress; never answers or the board) to show while the game loads.',
      ),
      h(
        'label',
        {class: 'f-instant-load-switch', attrs: {for: 'f-instant-load-toggle'}},
        toggle,
        h('span', {text: 'Show a “last seen” preview while loading'}),
      ),
      count,
      h('div', {class: 'row f-instant-load-actions'}, clearBtn),
      status,
    ),
  )
}

registerHubItem({
  id: ID,
  category: 'settings',
  icon: '⚡',
  label: 'Instant load',
  description: 'Offline & preview cache',
  badge: () => (isOnline() ? null : 'offline'),
  open: openPanel,
})

// ------------------------------------------------------------------ lifecycle

function applyExtras(ctx: FeatureCtx): void {
  const ex = ctx.extras<InstantLoadExtras>(ID)
  if (!ex || typeof ex !== 'object') return
  if (typeof ex.maxAgeMs === 'number' && Number.isFinite(ex.maxAgeMs))
    maxAgeMs = Math.min(MAX_AGE_MS, Math.max(MIN_AGE_MS, ex.maxAgeMs))
  if (typeof ex.v === 'number' && ex.v !== CACHE_VERSION && cacheUsable) {
    // The server expects a different cache schema: this bundle's previews are obsolete.
    clearCache()
    cacheUsable = false
  }
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    removePreview()
    if (!isOnline()) onOffline()
  },
  onState(state, ctx) {
    applyExtras(ctx)
    if (previewEl) removePreview()
    saveSnapshot(state)
  },
  onGuess(_rsp, ctx) {
    saveSnapshot(ctx.state())
  },
  onAnswer(_rsp, ctx) {
    saveSnapshot(ctx.state())
  },
})

// Runs at import time (the bundle is a module script at the end of <body>, so the DOM exists),
// i.e. before the core's first api/state request resolves.
try {
  if (typeof document !== 'undefined') {
    showPreview()
    initNetwork()
  }
} catch (err) {
  console.error('instant-load init failed', err)
}

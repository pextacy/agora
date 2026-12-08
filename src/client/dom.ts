export type Child = Node | string | null | undefined | false

export type Props = {
  class?: string
  text?: string
  attrs?: Record<string, string>
  on?: {
    [E in keyof HTMLElementEventMap]?: (ev: HTMLElementEventMap[E]) => void
  }
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props?: Props,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  if (props?.class) el.className = props.class
  if (props?.text !== undefined) el.textContent = props.text
  if (props?.attrs) {
    for (const [name, value] of Object.entries(props.attrs)) {
      el.setAttribute(name, value)
    }
  }
  if (props?.on) {
    for (const [type, listener] of Object.entries(props.on)) {
      if (listener) el.addEventListener(type, listener as EventListener)
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    el.append(child)
  }
  return el
}

export function $(id: string): HTMLElement {
  const el = document.getElementById(id)
  if (!el) throw Error(`missing #${id}`)
  return el
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild)
}

/** Pending toasts; each is shown for its full duration, in order. */
const toastQueue: {message: string; ms: number}[] = []
let toastCurrent: string | null = null
let toastTimer: ReturnType<typeof setTimeout> | undefined
/** Short gap between two queued toasts so a change of message is noticeable. */
const toastGapMs = 180
/** Toasts waiting beyond this are dropped (oldest first) so the queue never lags far behind. */
const toastQueueMax = 4

function showNextToast(el: HTMLElement): void {
  const next = toastQueue.shift()
  if (!next) {
    toastCurrent = null
    toastTimer = undefined
    return
  }
  toastCurrent = next.message
  el.classList.add('toast')
  el.textContent = next.message
  el.classList.add('is-visible')
  toastTimer = setTimeout(() => {
    if (toastQueue.length === 0) {
      el.classList.remove('is-visible')
      toastCurrent = null
      toastTimer = undefined
      return
    }
    el.classList.remove('is-visible')
    toastTimer = setTimeout(() => showNextToast(el), toastGapMs)
  }, next.ms)
}

/**
 * Shows a short message. Messages arriving while one is visible are queued (each gets its
 * full duration); an exact duplicate of the visible or a queued message is dropped.
 */
export function toast(message: string, ms: number = 2600): void {
  const el = document.getElementById('toast')
  if (!el) {
    console.warn(message)
    return
  }
  if (message === toastCurrent || toastQueue.some(t => t.message === message))
    return
  toastQueue.push({message, ms: Math.max(1200, ms)})
  while (toastQueue.length > toastQueueMax) toastQueue.shift()
  if (toastTimer === undefined) showNextToast(el)
}

export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return '<1m'
  const totalMin = Math.floor(ms / 60_000)
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`
}

/**
 * Speaks text through a live region. Clears it first so repeating the same message is still
 * announced. A missing element is a no-op.
 */
export function announceIn(
  el: HTMLElement | null | undefined,
  text: string,
): void {
  if (!el) return
  el.textContent = ''
  setTimeout(() => {
    el.textContent = text
  }, 60)
}

/** Announces text through the page's shared #sr-status live region. */
export function announce(text: string): void {
  announceIn(document.getElementById('sr-status'), text)
}

/** In-game Motion setting (data-motion on <html>) wins; otherwise the OS preference. */
export function prefersReducedMotion(): boolean {
  const motion =
    typeof document === 'undefined'
      ? undefined
      : document.documentElement.dataset.motion
  if (motion === 'reduced') return true
  if (motion === 'full') return false
  return (
    typeof matchMedia === 'function' &&
    matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

export function vibrate(pattern: number | number[]): void {
  try {
    if (typeof navigator.vibrate === 'function') navigator.vibrate(pattern)
  } catch {
    // Unsupported or blocked; ignore.
  }
}

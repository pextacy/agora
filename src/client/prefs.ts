// Player preferences kept in localStorage (per device). Feature modules add their own keys.
import {prefersReducedMotion} from './dom.ts'

export type Prefs = {
  /** 'system' follows prefers-reduced-motion. */
  motion: 'system' | 'reduced' | 'full'
  sound: boolean
  haptics: boolean
  /** Colour-blind friendly palette + share emoji. */
  colorblind: boolean
  theme: 'system' | 'light' | 'dark'
  highContrast: boolean
  /** Free-form per-feature storage. */
  [key: string]: unknown
}

const KEY = 'agora:prefs:v1'
const defaults: Prefs = {
  motion: 'system',
  sound: false,
  haptics: true,
  colorblind: false,
  theme: 'system',
  highContrast: false,
}
type Listener = (p: Prefs) => void
const listeners = new Set<Listener>()
let cache: Prefs | null = null

export function getPrefs(): Prefs {
  if (cache) return cache
  try {
    const raw = localStorage.getItem(KEY)
    cache = {...defaults, ...(raw ? (JSON.parse(raw) as Partial<Prefs>) : {})}
  } catch {
    cache = {...defaults}
  }
  return cache
}

/** In-app Motion preference: 'reduced' always, 'system' follows the OS setting. */
export function reduceMotion(): boolean {
  const m = getPrefs().motion
  return m === 'reduced' || (m === 'system' && prefersReducedMotion())
}

export function setPrefs(patch: Partial<Prefs>): Prefs {
  cache = {...getPrefs(), ...patch}
  try {
    localStorage.setItem(KEY, JSON.stringify(cache))
  } catch {
    // Storage may be unavailable (private mode); prefs then last for this view only.
  }
  applyPrefsToDocument(cache)
  for (const fn of listeners) fn(cache)
  return cache
}

export function onPrefsChange(fn: Listener): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Reflects prefs as data attributes on <html> so CSS can react (data-theme, data-motion...). */
export function applyPrefsToDocument(p: Prefs = getPrefs()): void {
  const root = document.documentElement
  root.dataset.theme = p.theme
  root.dataset.motion = p.motion
  root.dataset.colorblind = String(p.colorblind)
  root.dataset.contrast = p.highContrast ? 'high' : 'normal'
}

/** Per-device small JSON storage for features (namespaced). */
export function loadLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(`agora:${key}`)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
export function saveLocal(key: string, value: unknown): void {
  try {
    localStorage.setItem(`agora:${key}`, JSON.stringify(value))
  } catch {
    // ignore
  }
}

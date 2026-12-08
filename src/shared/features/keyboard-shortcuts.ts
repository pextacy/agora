// Keyboard shortcuts (feature "keyboard-shortcuts"): one global key map for the game view and
// the cheat sheet that lists it. The help feature already handled "/" and "?"; this map takes
// those over (same behaviour for "/") and adds the rest, so there is a single listener.

export type ShortcutAction =
  | 'focus-input'
  | 'sheet'
  | 'hub'
  | 'leaderboard'
  | 'settings'
  | 'help'

export type Shortcut = {
  /** Keys shown on the sheet. */
  keys: readonly string[]
  label: string
  /** null for keys handled elsewhere (Esc closes dialogs in modal.ts). */
  action: ShortcutAction | null
}

export const SHORTCUTS: readonly Shortcut[] = [
  {keys: ['/'], label: 'Jump to the guess box', action: 'focus-input'},
  {keys: ['m'], label: 'Open the menu', action: 'hub'},
  {keys: ['l'], label: 'Go to the leaderboard', action: 'leaderboard'},
  {keys: ['s'], label: 'Open settings', action: 'settings'},
  {keys: ['h'], label: 'How to play', action: 'help'},
  {keys: ['?'], label: 'Show these shortcuts', action: 'sheet'},
  {keys: ['Esc'], label: 'Close a dialog', action: null},
  {keys: ['Enter'], label: 'Submit a guess or answer', action: null},
]

const KEY_TO_ACTION: Record<string, ShortcutAction> = {
  '/': 'focus-input',
  '?': 'sheet',
  m: 'hub',
  l: 'leaderboard',
  s: 'settings',
  h: 'help',
}

/** Input types that take typed text (checkboxes and buttons do not). */
const TEXT_INPUTS = new Set([
  '',
  'text',
  'search',
  'email',
  'url',
  'tel',
  'password',
  'number',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
])

export type KeyInfo = {
  key: string
  ctrlKey?: boolean
  metaKey?: boolean
  altKey?: boolean
  repeat?: boolean
  /** Upper-case tag of the event target, e.g. 'INPUT'. */
  targetTag?: string
  /** Lower-case type attribute of an INPUT target. */
  targetType?: string
  targetEditable?: boolean
}

export function isTypingTarget(k: KeyInfo): boolean {
  if (k.targetEditable) return true
  const tag = k.targetTag ?? ''
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true
  return tag === 'INPUT' && TEXT_INPUTS.has((k.targetType ?? '').toLowerCase())
}

/** The action for a key press, or null when the press should be left alone. */
export function actionFor(k: KeyInfo): ShortcutAction | null {
  if (k.ctrlKey || k.metaKey || k.altKey || k.repeat) return null
  if (isTypingTarget(k)) return null
  const key = k.key.length === 1 ? k.key.toLowerCase() : k.key
  return KEY_TO_ACTION[key] ?? null
}

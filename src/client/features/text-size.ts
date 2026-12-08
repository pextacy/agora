// Feature "text-size": S / M / L / XL scale for the game view, saved per device in prefs and
// reflected as html[data-text-size]; text-size.css maps it to a zoom on <body>. The picker
// lives in the Settings modal (settings.ts).
import {
  parseTextSize,
  TEXT_SIZE_PREF,
  type TextSize,
} from '../../shared/features/text-size.ts'
import {getPrefs, onPrefsChange, setPrefs} from '../prefs.ts'
import {registerFeature} from './registry.ts'

export function currentTextSize(): TextSize {
  return parseTextSize(getPrefs()[TEXT_SIZE_PREF])
}

export function setTextSize(size: TextSize): void {
  setPrefs({[TEXT_SIZE_PREF]: parseTextSize(size)})
}

function apply(): void {
  document.documentElement.dataset.textSize = currentTextSize()
}

let started = false
function start(): void {
  if (started) return
  started = true
  apply()
  onPrefsChange(apply)
}

// Applied at import so the first paint already has the chosen size.
try {
  start()
} catch (err) {
  console.error('text-size: apply failed', err)
}

registerFeature({id: 'text-size', mount: start})

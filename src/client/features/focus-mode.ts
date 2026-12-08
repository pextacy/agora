// Feature "focus-mode" (Classic mode): one per-device switch, in Settings, that hides every
// secondary card in the main-screen slots so only the board, ask box, results and leaderboard
// remain. It is CSS only (html[data-classic], see focus-mode.css), so cards stay mounted and
// come back instantly. A one-line bar at the bottom says the mode is on and turns it off.
import {CLASSIC_PREF, parseClassic} from '../../shared/features/focus-mode.ts'
import {h} from '../dom.ts'
import {getPrefs, onPrefsChange, setPrefs} from '../prefs.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'focus-mode'
const C = `f-${ID}`

export function classicOn(): boolean {
  return parseClassic(getPrefs()[CLASSIC_PREF])
}

export function setClassic(on: boolean): void {
  setPrefs({[CLASSIC_PREF]: on})
}

function apply(): void {
  document.documentElement.dataset.classic = classicOn() ? 'on' : 'off'
}

let started = false
function start(): void {
  if (started) return
  started = true
  apply()
  onPrefsChange(apply)
}

try {
  start()
} catch (err) {
  console.error('focus-mode: apply failed', err)
}

function bar(ctx: FeatureCtx): HTMLElement {
  const off = h('button', {
    class: `btn btn-ghost ${C}-off`,
    text: 'Show extras',
    attrs: {type: 'button'},
  })
  off.addEventListener('click', () => {
    setClassic(false)
    ctx.toast('Classic mode off')
  })
  return h(
    'div',
    {class: `${C}-bar`},
    h('span', {
      class: `${C}-text muted`,
      text: 'Classic mode: extras are hidden.',
    }),
    off,
  )
}

let mounted = false
registerFeature({
  id: ID,
  mount(ctx) {
    start()
    if (mounted) return
    mounted = true
    ctx.slots.footer.append(bar(ctx))
  },
})

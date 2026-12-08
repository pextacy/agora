// Feature "feature-toggles": moderators switch hub features off for the whole subreddit.
// - Every player: switched-off ids (StateRsp.extras) are removed from the "✦ More" hub, and any
//   card in the main-screen slots owned by one of them (by the f-<id> class naming rule) gets
//   a hiding class. A MutationObserver re-applies it when features re-render their cards.
// - Mods: a "Feature switches" hub panel listing every hub item with an on/off switch.
import {
  classOwner,
  FeatureTogglesEndpoint,
  type FeatureTogglesExtras,
  type FeatureTogglesRsp,
  isSwitchable,
} from '../../shared/features/feature-toggles.ts'
import {
  HUB_CATEGORIES,
  isHubCategory,
} from '../../shared/features/hub-organise.ts'
import {h} from '../dom.ts'
import {hubItems, registerHubItem, setHubSwitchedOff} from './hub.ts'
import {allFeatures, type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'feature-toggles'
const C = `f-${ID}`
const OFF_CLASS = `${C}-off`

let disabled = new Set<string>()
let isMod = false
let slotRoots: HTMLElement[] = []
let observer: MutationObserver | null = null

function isExtras(v: unknown): v is FeatureTogglesExtras {
  if (!v || typeof v !== 'object') return false
  const o = v as Partial<FeatureTogglesExtras>
  return (
    Array.isArray(o.disabled) &&
    o.disabled.every(x => typeof x === 'string') &&
    typeof o.isMod === 'boolean'
  )
}

function knownIds(): string[] {
  const ids = new Set<string>()
  for (const f of allFeatures()) ids.add(f.id)
  for (const i of hubItems()) ids.add(i.id)
  return [...ids]
}

/** Adds / removes the hiding class on every slot element owned by a switched-off feature. */
function applyHiding(): void {
  if (slotRoots.length === 0) return
  observer?.disconnect()
  const ids = knownIds()
  for (const root of slotRoots) {
    for (const el of root.querySelectorAll<HTMLElement>('[class*="f-"]')) {
      let off = false
      if (disabled.size > 0) {
        for (const cls of el.classList) {
          const owner = classOwner(cls, ids)
          if (owner && owner !== ID && disabled.has(owner)) {
            off = true
            break
          }
        }
      }
      el.classList.toggle(OFF_CLASS, off)
    }
  }
  observe()
}

function observe(): void {
  if (!observer) return
  for (const root of slotRoots)
    observer.observe(root, {childList: true, subtree: true})
}

function setDisabled(ids: readonly string[]): void {
  disabled = new Set(ids)
  setHubSwitchedOff(disabled)
  applyHiding()
}

// ------------------------------------------------------------------ mod panel

function openPanel(ctx: FeatureCtx): void {
  const status = h('p', {
    class: `${C}-status muted`,
    attrs: {role: 'status', 'aria-live': 'polite', tabindex: '-1'},
  })
  const list = h('div', {class: `${C}-list`})
  const inputs: HTMLInputElement[] = []
  const switchable = hubItems().filter(i => isSwitchable(i.id))
  let busy = false

  const setBusy = (on: boolean): void => {
    busy = on
    for (const i of inputs) i.disabled = on
    reset.disabled = on
  }

  const sync = (): void => {
    for (const i of inputs) {
      const on = !disabled.has(i.value)
      i.checked = on
      i.setAttribute('aria-checked', String(on))
    }
    const n = switchable.filter(i => disabled.has(i.id)).length
    reset.hidden = n === 0
    status.textContent =
      n === 0
        ? 'Every feature is on.'
        : `${n} ${n === 1 ? 'feature is' : 'features are'} switched off.`
  }

  const send = async (
    path: string,
    body: unknown,
    failText: string,
  ): Promise<void> => {
    if (busy) return
    // Disabling the focused control drops focus: remember it and put it back afterwards.
    const focused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    setBusy(true)
    const rsp = await ctx.post<FeatureTogglesRsp>(path, body)
    setBusy(false)
    if (rsp.ok && Array.isArray(rsp.data.disabled)) {
      setDisabled(rsp.data.disabled)
    } else {
      ctx.toast(rsp.ok ? failText : rsp.error.error)
    }
    sync()
    if (focused?.isConnected && (inputs as HTMLElement[]).includes(focused)) {
      focused.focus()
    } else if (focused === reset) {
      ;(reset.hidden ? status : reset).focus()
    }
  }

  for (const cat of HUB_CATEGORIES) {
    const group = switchable.filter(
      i => (isHubCategory(i.category) ? i.category : 'more') === cat.id,
    )
    if (group.length === 0) continue
    const rows = group.map(item => {
      const inputId = `${C}-${item.id}`
      const input = h('input', {
        class: 'f-settings-switch-input',
        attrs: {type: 'checkbox', role: 'switch', id: inputId, value: item.id},
      })
      inputs.push(input)
      input.addEventListener('change', () => {
        void send(
          FeatureTogglesEndpoint.Set,
          {id: item.id, enabled: input.checked},
          'Couldn’t save that switch.',
        )
      })
      return h(
        'div',
        {class: `${C}-row`},
        h(
          'label',
          {class: `${C}-name`, attrs: {for: inputId}},
          h('span', {text: item.label}),
        ),
        h(
          'span',
          {class: 'f-settings-switch'},
          input,
          h('span', {
            class: 'f-settings-switch-track',
            attrs: {'aria-hidden': 'true'},
          }),
        ),
      )
    })
    list.append(
      h(
        'fieldset',
        {class: `${C}-group`},
        h('legend', {class: `${C}-legend`, text: cat.label}),
        ...rows,
      ),
    )
  }

  const reset = h('button', {
    class: 'btn btn-ghost',
    text: 'Switch everything back on',
    attrs: {type: 'button'},
  })
  reset.addEventListener('click', () => {
    void send(FeatureTogglesEndpoint.Reset, {}, 'Couldn’t reset.')
  })

  sync()
  ctx.openModal(
    'Feature switches',
    h(
      'div',
      {class: `${C} stack`},
      h('p', {
        class: `${C}-intro`,
        text: 'Switched-off features leave the menu and the main screen for everyone here. Their data is kept.',
      }),
      status,
      list,
      reset,
    ),
    {wide: true},
  )
}

registerHubItem({
  id: ID,
  category: 'mod',
  icon: '',
  label: 'Feature switches',
  description: 'Turn features off for everyone',
  visible: () => isMod,
  open: openPanel,
})

let mounted = false
registerFeature({
  id: ID,
  mount(ctx) {
    if (mounted) return
    mounted = true
    const s = ctx.slots
    slotRoots = [s.header, s.guessExtra, s.resultsExtra, s.askExtra, s.footer]
    observer = new MutationObserver(() => {
      if (disabled.size > 0) applyHiding()
    })
    applyHiding()
  },
  onState(_state, ctx) {
    const raw = ctx.extras<unknown>(ID)
    const x = isExtras(raw) ? raw : {disabled: [], isMod: false}
    isMod = x.isMod
    setDisabled(x.disabled)
  },
})

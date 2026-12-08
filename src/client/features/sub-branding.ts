// Feature "sub-branding": applies the moderators' accent colour (CSS variables on <html>, mapped
// onto the --terra tokens by sub-branding.css for light and dark) and the subtitle under the game
// title. Moderators edit both from the "✦ More" hub; changes preview live on the page and are
// reverted if the panel closes without saving. Server: src/server/features/sub-branding.ts.
import {
  ACCENT_IDS,
  ACCENTS,
  type AccentId,
  cleanSubtitle,
  DEFAULT_ACCENT,
  isSubBrandingExtras,
  SUBTITLE_MAX,
  SubBrandingEndpoint,
  type SubBrandingSaveReq,
  type SubBrandingSaveRsp,
  type SubBrandingView,
  subtitleError,
} from '../../shared/features/sub-branding.ts'
import {h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'sub-branding'
const C = 'f-sub-branding'
const DEFAULT_VIEW: SubBrandingView = {accent: DEFAULT_ACCENT, subtitle: ''}

/** What the server says is saved. */
let saved: SubBrandingView = {...DEFAULT_VIEW}
let isMod = false
/** True while the editor previews unsaved choices (state refreshes must not undo them). */
let previewing = false

const VARS = ['accent', 'ink', 'wash'] as const

/** Writes the accent as CSS variables and the subtitle under the title. */
export function applyBranding(v: SubBrandingView): void {
  const root = document.documentElement
  const def = ACCENTS[v.accent]
  if (v.accent === DEFAULT_ACCENT) {
    delete root.dataset.subAccent
    for (const t of ['l', 'd'])
      for (const k of VARS) root.style.removeProperty(`--${C}-${t}-${k}`)
  } else {
    root.dataset.subAccent = v.accent
    for (const k of VARS) {
      root.style.setProperty(`--${C}-l-${k}`, def.light[k])
      root.style.setProperty(`--${C}-d-${k}`, def.dark[k])
    }
  }
  const brand = document.querySelector('#top .brand')
  if (!brand) return
  let sub = brand.querySelector<HTMLElement>(`.${C}-subtitle`)
  if (!v.subtitle) {
    sub?.remove()
    brand.classList.remove(`${C}-has-sub`)
    return
  }
  if (!sub) {
    sub = h('span', {class: `${C}-subtitle`})
    brand.append(sub)
  }
  sub.textContent = v.subtitle
  brand.classList.add(`${C}-has-sub`)
}

/** The state payload last adopted (identity): a local re-emit must not undo a fresh save. */
let lastRaw: unknown

function read(ctx: FeatureCtx): void {
  const raw = ctx.extras<unknown>(ID)
  if (raw === lastRaw) return
  lastRaw = raw
  if (isSubBrandingExtras(raw)) {
    saved = {accent: raw.accent, subtitle: raw.subtitle}
    isMod = raw.isMod
  } else {
    saved = {...DEFAULT_VIEW}
    isMod = false
  }
}

// ------------------------------------------------------------------ mod panel

function swatch(id: AccentId): HTMLElement {
  const d = ACCENTS[id]
  const half = (color: string) => {
    const el = h('span', {class: `${C}-half`})
    el.style.background = color
    return el
  }
  return h(
    'span',
    {class: `${C}-swatch`, attrs: {'aria-hidden': 'true'}},
    half(d.light.accent),
    half(d.dark.accent),
  )
}

function openPanel(ctx: FeatureCtx): void {
  let choice: SubBrandingView = {...saved}
  let committed = false
  const errId = `${C}-err`
  const options = ACCENT_IDS.map(id => {
    const input = h('input', {
      class: `${C}-radio`,
      attrs: {type: 'radio', name: `${C}-accent`, value: id},
    })
    input.checked = id === choice.accent
    input.addEventListener('change', () => {
      if (!input.checked) return
      choice = {...choice, accent: id}
      applyBranding(choice)
    })
    return h(
      'label',
      {class: `${C}-option`},
      input,
      swatch(id),
      h('span', {class: `${C}-name`, text: ACCENTS[id].label}),
    )
  })
  const subtitle = h('input', {
    class: `ask-input ${C}-input`,
    attrs: {
      id: `${C}-subtitle`,
      type: 'text',
      maxlength: String(SUBTITLE_MAX + 20),
      autocomplete: 'off',
      placeholder: 'The daily vote of our community',
      'aria-describedby': `${C}-count ${errId}`,
    },
  })
  subtitle.value = choice.subtitle
  const count = h('span', {
    class: `muted ${C}-count`,
    attrs: {id: `${C}-count`},
  })
  const error = h('p', {
    class: `${C}-err`,
    attrs: {id: errId, role: 'alert', 'aria-live': 'assertive'},
  })
  const onSubtitle = () => {
    const clean = cleanSubtitle(subtitle.value)
    count.textContent = `${[...clean].length} / ${SUBTITLE_MAX}`
    count.classList.toggle('is-over', [...clean].length > SUBTITLE_MAX)
    choice = {...choice, subtitle: clean}
    applyBranding(choice)
  }
  subtitle.addEventListener('input', onSubtitle)
  previewing = true
  onSubtitle()

  const save = h('button', {
    class: 'btn btn-primary',
    text: 'Save look',
    attrs: {type: 'submit'},
  })
  const reset = h('button', {
    class: 'btn btn-ghost',
    text: 'Use default',
    attrs: {type: 'button'},
  })
  reset.addEventListener('click', () => {
    subtitle.value = ''
    for (const o of options) {
      const r = o.querySelector('input')
      if (r) r.checked = r.value === DEFAULT_ACCENT
    }
    choice = {...DEFAULT_VIEW}
    onSubtitle()
  })

  let busy = false
  let closed = false
  let close: () => void = () => {}
  const form = h(
    'form',
    {class: `stack ${C}-panel`, attrs: {novalidate: ''}},
    h('p', {
      class: `muted ${C}-small`,
      text: 'Changes show on this page as you pick them. Everyone sees them after you save.',
    }),
    h(
      'fieldset',
      {class: `${C}-fieldset`},
      h('legend', {class: `${C}-label`, text: 'Accent colour'}),
      h('div', {class: `${C}-grid`}, ...options),
    ),
    h(
      'div',
      {class: `${C}-label-row`},
      h('label', {
        class: `${C}-label`,
        text: 'Subtitle (optional)',
        attrs: {for: `${C}-subtitle`},
      }),
      count,
    ),
    subtitle,
    error,
    h('div', {class: `row ${C}-actions`}, save, reset),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (busy) return
    const shape = subtitleError(choice.subtitle)
    if (shape) {
      error.textContent = shape
      subtitle.focus()
      return
    }
    error.textContent = ''
    busy = true
    save.disabled = true
    save.textContent = 'Saving…'
    const body: SubBrandingSaveReq = {...choice}
    void ctx
      .post<SubBrandingSaveRsp>(SubBrandingEndpoint.Save, body)
      .then(rsp => {
        busy = false
        save.disabled = false
        save.textContent = 'Save look'
        if (!rsp.ok) {
          error.textContent = rsp.error.error
          // Closed while saving: the preview was kept for the save; drop it now.
          if (closed) {
            applyBranding(saved)
            ctx.toast(rsp.error.error)
          }
          return
        }
        saved = rsp.data.branding
        committed = true
        ctx.toast('Look saved.')
        if (closed) applyBranding(saved)
        else close()
      })
  })
  close = ctx.openModal('Community look', form, {
    onClose: () => {
      closed = true
      previewing = false
      // Unsaved preview goes away with the panel (unless a save is still in flight).
      if (!committed && !busy) applyBranding(saved)
    },
  })
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  icon: '',
  label: 'Branding',
  category: 'mod',
  description: 'Accent colour and subtitle',
  visible: () => isMod,
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  mount(ctx) {
    read(ctx)
    applyBranding(saved)
  },
  onState(_state, ctx) {
    read(ctx)
    if (!previewing) applyBranding(saved)
  },
})

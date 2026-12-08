// Feature "faq": "FAQ and house rules" hub panel. Players read the questions as a list of
// expandable entries; moderators get an Edit button that swaps the list for a small editor
// (add, remove, save, restore defaults). Server: src/server/features/faq.ts.
import {
  FAQ_A_MAX,
  FAQ_MAX_ENTRIES,
  FAQ_Q_MAX,
  FaqEndpoint,
  type FaqEntry,
  type FaqRsp,
  validateFaq,
} from '../../shared/features/faq.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'faq'
const C = `f-${ID}`
/** Last list loaded, shown again if a later load fails. */
let cache: FaqRsp | null = null

function entryList(entries: readonly FaqEntry[]): HTMLElement {
  return h(
    'div',
    {class: `${C}-list`},
    ...entries.map((e, i) =>
      h(
        'details',
        {class: `${C}-item`, ...(i === 0 ? {attrs: {open: ''}} : {})},
        h('summary', {class: `${C}-q`, text: e.q}),
        // pre-line keeps the moderator's line breaks without any markup.
        h('p', {class: `${C}-a`, text: e.a}),
      ),
    ),
  )
}

function readView(
  ctx: FeatureCtx,
  body: HTMLElement,
  data: FaqRsp,
  focus = false,
): void {
  clear(body)
  body.append(
    h('p', {
      class: `muted ${C}-intro`,
      attrs: {tabindex: '-1'},
      text: data.custom
        ? 'Written by the moderators of this community.'
        : 'How the game works.',
    }),
    entryList(data.entries),
  )
  if (data.isMod) {
    body.append(
      h(
        'div',
        {class: `row ${C}-actions`},
        h('button', {
          class: 'btn btn-ghost',
          text: 'Edit',
          attrs: {type: 'button', 'aria-label': 'Edit the FAQ'},
          on: {click: () => editView(ctx, body, data)},
        }),
      ),
    )
  }
  // Leaving the editor removes the focused control: land on Edit (or the intro line).
  if (focus) {
    const target =
      body.querySelector<HTMLElement>(`.${C}-actions button`) ??
      body.querySelector<HTMLElement>(`.${C}-intro`)
    target?.focus()
  }
}

type Row = {q: HTMLInputElement; a: HTMLTextAreaElement; el: HTMLElement}

function counter(
  field: HTMLInputElement | HTMLTextAreaElement,
  max: number,
): HTMLElement {
  const el = h('span', {
    class: `muted ${C}-count`,
    attrs: {'aria-hidden': 'true'},
  })
  const update = () => {
    const n = Array.from(field.value).length
    el.textContent = `${n}/${max}`
    el.classList.toggle('is-over', n > max)
  }
  field.addEventListener('input', update)
  update()
  return el
}

let rowSeq = 0

function editView(ctx: FeatureCtx, body: HTMLElement, data: FaqRsp): void {
  clear(body)
  const rows: Row[] = []
  const list = h('ol', {class: `${C}-edit-list`})
  const error = h('p', {class: `${C}-err`, attrs: {role: 'alert'}})
  const addBtn = h('button', {
    class: 'btn btn-ghost',
    text: '+ Add question',
    attrs: {type: 'button'},
  })
  const syncAdd = () => {
    addBtn.disabled = rows.length >= FAQ_MAX_ENTRIES
    rows.forEach((r, i) => {
      r.el.setAttribute('aria-label', `Entry ${i + 1}`)
    })
  }
  const addRow = (e: FaqEntry, focus: boolean) => {
    const n = ++rowSeq
    const q = h('input', {
      class: `ask-input ${C}-input`,
      attrs: {
        id: `${C}-q-${n}`,
        type: 'text',
        maxlength: String(FAQ_Q_MAX),
        autocomplete: 'off',
      },
    })
    q.value = e.q
    const a = h('textarea', {
      class: `ask-input ${C}-input ${C}-textarea`,
      attrs: {id: `${C}-a-${n}`, rows: '3', maxlength: String(FAQ_A_MAX)},
    })
    a.value = e.a
    const row: Row = {q, a, el: h('li')}
    const remove = h('button', {
      class: 'btn btn-ghost',
      text: 'Remove',
      attrs: {type: 'button', 'aria-label': 'Remove this question'},
      on: {
        click: () => {
          const i = rows.indexOf(row)
          if (i >= 0) rows.splice(i, 1)
          row.el.remove()
          syncAdd()
          addBtn.focus()
        },
      },
    })
    row.el.className = `stack ${C}-edit-row`
    row.el.append(
      h(
        'div',
        {class: `${C}-label-row`},
        h('label', {text: 'Question', attrs: {for: q.id}}),
        counter(q, FAQ_Q_MAX),
      ),
      q,
      h(
        'div',
        {class: `${C}-label-row`},
        h('label', {text: 'Answer', attrs: {for: a.id}}),
        counter(a, FAQ_A_MAX),
      ),
      a,
      h('div', {class: `row ${C}-row-actions`}, remove),
    )
    rows.push(row)
    list.append(row.el)
    syncAdd()
    if (focus) q.focus()
  }
  for (const e of data.entries) addRow(e, false)
  addBtn.addEventListener('click', () => addRow({q: '', a: ''}, true))

  let busy = false
  const send = async (path: string, payload: unknown, done: string) => {
    if (busy) return
    busy = true
    error.textContent = ''
    const rsp = await ctx.post<FaqRsp>(path, payload)
    busy = false
    if (!rsp.ok) {
      error.textContent = rsp.error.error
      return
    }
    cache = rsp.data
    readView(ctx, body, rsp.data, true)
    ctx.toast(done)
    announce(done)
  }
  const save = h('button', {
    class: 'btn btn-primary',
    text: 'Save',
    attrs: {type: 'submit'},
  })
  const reset = h('button', {
    class: 'btn btn-ghost',
    text: 'Restore defaults',
    attrs: {type: 'button'},
  })
  // Two taps instead of confirm(): dialogs can be blocked inside the Reddit web view.
  let armed = false
  reset.addEventListener('click', () => {
    if (!armed) {
      armed = true
      reset.textContent = 'Tap again to restore'
      return
    }
    void send(FaqEndpoint.Reset, {}, 'FAQ reset to the defaults.')
  })
  const cancel = h('button', {
    class: 'btn btn-ghost',
    text: 'Cancel',
    attrs: {type: 'button'},
    on: {click: () => readView(ctx, body, data, true)},
  })
  const form = h(
    'form',
    {class: `stack ${C}-form`, attrs: {novalidate: ''}},
    h('p', {
      class: `muted ${C}-intro`,
      text: `Plain text only. Up to ${FAQ_MAX_ENTRIES} questions. Line breaks in answers are kept.`,
    }),
    list,
    h('div', {class: 'row'}, addBtn),
    error,
    h('div', {class: `row ${C}-actions`}, save, cancel, reset),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const entries = rows.map(r => ({q: r.q.value, a: r.a.value}))
    const checked = validateFaq(entries)
    if (!checked.ok) {
      error.textContent = checked.error
      return
    }
    void send(FaqEndpoint.Save, {entries: checked.entries}, 'FAQ saved.')
  })
  body.append(form)
  rows[0]?.q.focus()
}

async function openPanel(ctx: FeatureCtx): Promise<void> {
  const body = h('div', {class: `stack ${C}`, attrs: {'aria-busy': 'true'}})
  body.append(h('p', {class: 'muted', text: 'Loading…'}))
  ctx.openModal('FAQ and house rules', body)
  const rsp = await ctx.get<FaqRsp>(FaqEndpoint.List)
  body.removeAttribute('aria-busy')
  if (rsp.ok) {
    cache = rsp.data
    readView(ctx, body, rsp.data)
    return
  }
  if (cache) {
    readView(ctx, body, cache)
    return
  }
  clear(body)
  body.append(
    h('p', {class: 'muted', text: 'Couldn’t load the FAQ.'}),
    h('button', {
      class: 'btn btn-ghost',
      text: 'Try again',
      attrs: {type: 'button'},
      on: {click: () => void openPanel(ctx)},
    }),
  )
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'FAQ',
  category: 'settings',
  description: 'House rules and how scoring works',
  open: ctx => void openPanel(ctx),
})

registerFeature({id: ID})

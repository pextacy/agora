// Feature "prompt-bank": moderators paste many prompts (one per line), check them, then queue the
// accepted ones in order. Opens from the "✦ More" hub. Server: src/server/features/prompt-bank.ts.
import {
  isPromptBankExtras,
  PROMPT_BANK_LINES_MAX,
  PROMPT_BANK_RAW_MAX,
  type PromptBankCheckRsp,
  PromptBankEndpoint,
  type PromptBankQueueRsp,
  type PromptBankReq,
  type PromptLineResult,
  splitPromptLines,
} from '../../shared/features/prompt-bank.ts'
import {plural} from '../../shared/util.ts'
import {announce, clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'prompt-bank'
const C = 'f-prompt-bank'

let isMod = false
let queueSize = 0

function resultRow(l: PromptLineResult): HTMLElement {
  const good = l.status === 'ok'
  const note = good
    ? l.position
      ? `Queued at position ${l.position}`
      : 'Ready'
    : l.reason
  return h(
    'li',
    {class: `${C}-row ${good ? 'is-ok' : 'is-bad'}`},
    h(
      'span',
      {class: `${C}-row-body`},
      h('span', {class: `${C}-row-text`, text: l.text}),
      h('span', {
        class: `${C}-row-note`,
        text: `Line ${l.line}. ${good ? '' : 'Skipped: '}${note}`,
      }),
    ),
  )
}

function openPanel(ctx: FeatureCtx): void {
  const input = h('textarea', {
    class: `ask-input ${C}-input`,
    attrs: {
      id: `${C}-input`,
      rows: '8',
      maxlength: String(PROMPT_BANK_RAW_MAX),
      placeholder:
        'Name something you always lose\nName a food that is better cold',
      'aria-describedby': `${C}-help ${C}-count`,
      spellcheck: 'true',
    },
  })
  const count = h('span', {
    class: `muted ${C}-count`,
    attrs: {id: `${C}-count`},
  })
  const summary = h('p', {
    class: `${C}-summary`,
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const list = h('ol', {
    class: `${C}-list`,
    attrs: {'aria-label': 'Checked prompts'},
  })
  const error = h('p', {class: `${C}-err`, attrs: {role: 'alert'}})
  const check = h('button', {
    class: 'btn btn-ghost',
    text: 'Check',
    attrs: {type: 'button'},
  })
  const queue = h('button', {
    class: 'btn btn-primary',
    text: 'Queue',
    attrs: {type: 'submit'},
  })
  queue.disabled = true
  /** The paste the current results belong to (queueing needs a fresh check). */
  let checkedText: string | null = null
  let ready = 0
  let busy = false

  const onInput = () => {
    const n = splitPromptLines(input.value).length
    count.textContent = `${plural(n, 'prompt', 'prompts')} (max ${PROMPT_BANK_LINES_MAX})`
    count.classList.toggle('is-over', n > PROMPT_BANK_LINES_MAX)
    if (checkedText !== null && input.value !== checkedText) {
      checkedText = null
      queue.disabled = true
      summary.textContent = 'Edited. Check again before queueing.'
    }
  }
  input.addEventListener('input', onInput)
  onInput()

  const show = (rsp: PromptBankCheckRsp, done: boolean) => {
    clear(list)
    list.append(...rsp.lines.map(resultRow))
    queueSize = rsp.queueSize
    const skipped = rsp.lines.length - rsp.accepted
    if (done) {
      summary.textContent = `Queued ${plural(rsp.accepted, 'prompt', 'prompts')}. ${skipped ? `${skipped} skipped. ` : ''}The queue now holds ${rsp.queueSize}.`
    } else {
      summary.textContent = `${rsp.accepted} of ${rsp.lines.length} ready to queue. The queue holds ${rsp.queueSize} now.`
    }
    announce(summary.textContent)
  }

  const send = async (path: string, done: boolean) => {
    if (busy) return
    error.textContent = ''
    busy = true
    check.disabled = true
    queue.disabled = true
    // Queue exactly the text that was checked; a check sends the current text.
    const text = done && checkedText !== null ? checkedText : input.value
    const body: PromptBankReq = {text}
    const rsp = done
      ? await ctx.post<PromptBankQueueRsp>(path, body)
      : await ctx.post<PromptBankCheckRsp>(path, body)
    busy = false
    check.disabled = false
    if (!rsp.ok) {
      error.textContent = rsp.error.error
      return
    }
    show(rsp.data, done)
    if (done) {
      checkedText = null
      ready = 0
      // Keep anything typed while the request was in flight.
      if (input.value === text) input.value = ''
      onInput()
      ctx.toast(`Queued ${plural(rsp.data.accepted, 'prompt', 'prompts')}.`)
    } else if (input.value !== text) {
      // Edited during the check: the result no longer matches the text.
      checkedText = null
      ready = 0
      queue.disabled = true
      summary.textContent = 'Edited. Check again before queueing.'
    } else {
      checkedText = text
      ready = rsp.data.accepted
      queue.textContent = ready
        ? `Queue ${plural(ready, 'prompt', 'prompts')}`
        : 'Queue'
      queue.disabled = ready === 0
    }
  }

  check.addEventListener(
    'click',
    () => void send(PromptBankEndpoint.Check, false),
  )
  const form = h(
    'form',
    {class: `stack ${C}-panel`, attrs: {novalidate: ''}},
    h('p', {
      class: `muted ${C}-small`,
      attrs: {id: `${C}-help`},
      text: 'One prompt per line. Each is checked against the filters, the queue and recent days, then added to the end of the queue in order.',
    }),
    h(
      'div',
      {class: `${C}-label-row`},
      h('label', {
        class: `${C}-label`,
        text: 'Prompts',
        attrs: {for: `${C}-input`},
      }),
      count,
    ),
    input,
    error,
    h('div', {class: `row ${C}-actions`}, check, queue),
    summary,
    list,
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (checkedText === null || ready === 0) return
    void send(PromptBankEndpoint.Queue, true)
  })
  ctx.openModal('Prompt bank', form, {wide: true})
  setTimeout(() => input.focus(), 0)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Prompt bank',
  category: 'mod',
  description: 'Queue many prompts at once',
  visible: () => isMod,
  badge: () => (isMod && queueSize > 0 ? String(queueSize) : null),
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const raw = ctx.extras<unknown>(ID)
    isMod = isPromptBankExtras(raw) && raw.isMod
    queueSize = isPromptBankExtras(raw) ? raw.queueSize : 0
  },
})

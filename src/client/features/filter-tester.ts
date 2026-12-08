// Feature "filter-tester": moderators type any text and see whether answers like it would be
// blocked, rule by rule (length, personal info, built-in word list, their own blocklist). Opens
// from the "✦ More" hub. Server: src/server/features/filter-tester.ts.
import {
  FILTER_TEST_MAX,
  type FilterRuleView,
  FilterTesterEndpoint,
  type FilterTestReq,
  type FilterTestRsp,
  isFilterTesterExtras,
} from '../../shared/features/filter-tester.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'filter-tester'
const C = 'f-filter-tester'

let isMod = false

const WORD: Record<FilterRuleView['result'], string> = {
  pass: 'Passes',
  block: 'Blocks',
  skip: 'Skipped',
}

function ruleRow(r: FilterRuleView): HTMLElement {
  return h(
    'li',
    {class: `${C}-rule is-${r.result}`},
    h(
      'span',
      {class: `${C}-rule-body`},
      h('span', {
        class: `${C}-rule-label`,
        text: `${r.label}: ${WORD[r.result]}`,
      }),
      h('span', {class: `${C}-rule-detail`, text: r.detail}),
    ),
  )
}

function renderResult(out: HTMLElement, rsp: FilterTestRsp): void {
  clear(out)
  const blocked = rsp.verdict === 'blocked'
  out.append(
    h('p', {
      class: `${C}-verdict ${blocked ? 'is-blocked' : 'is-allowed'}`,
      text: blocked ? 'Blocked as an answer' : 'Allowed as an answer',
    }),
    h('ul', {class: `${C}-rules`}, ...rsp.rules.map(ruleRow)),
    ...(rsp.cleaned
      ? [
          h(
            'dl',
            {class: `${C}-facts`},
            h('dt', {text: 'After cleanup'}),
            h('dd', {text: rsp.cleaned}),
            rsp.groupKey ? h('dt', {text: 'Groups with'}) : null,
            rsp.groupKey ? h('dd', {text: rsp.groupKey}) : null,
          ),
        ]
      : []),
  )
}

function openPanel(ctx: FeatureCtx): void {
  const input = h('input', {
    class: `ask-input ${C}-input`,
    attrs: {
      id: `${C}-input`,
      type: 'text',
      maxlength: String(FILTER_TEST_MAX),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      placeholder: 'Type an answer to test',
      'aria-describedby': `${C}-help`,
    },
  })
  const submit = h('button', {
    class: 'btn btn-primary',
    text: 'Test',
    attrs: {type: 'submit'},
  })
  const error = h('p', {class: `${C}-err`, attrs: {role: 'alert'}})
  const out = h('div', {
    class: `${C}-out`,
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  let busy = false
  const form = h(
    'form',
    {class: `stack ${C}-panel`, attrs: {novalidate: ''}},
    h('p', {
      class: `muted ${C}-small`,
      attrs: {id: `${C}-help`},
      text: 'Runs the same checks as player answers. Nothing you type here is saved.',
    }),
    h('label', {
      class: `${C}-label`,
      text: 'Text to test',
      attrs: {for: `${C}-input`},
    }),
    h('div', {class: `row ${C}-bar`}, input, submit),
    error,
    out,
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (busy) return
    const text = input.value
    if (!text.trim()) {
      error.textContent = 'Type something to test.'
      input.focus()
      return
    }
    error.textContent = ''
    busy = true
    submit.disabled = true
    const body: FilterTestReq = {text}
    void ctx.post<FilterTestRsp>(FilterTesterEndpoint.Test, body).then(rsp => {
      busy = false
      submit.disabled = false
      if (!rsp.ok) {
        clear(out)
        error.textContent = rsp.error.error
        return
      }
      renderResult(out, rsp.data)
    })
  })
  ctx.openModal('Filter tester', form)
  setTimeout(() => input.focus(), 0)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Filter tester',
  category: 'mod',
  description: 'See what the filter blocks',
  visible: () => isMod,
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const raw = ctx.extras<unknown>(ID)
    isMod = isFilterTesterExtras(raw) && raw.isMod
  },
})

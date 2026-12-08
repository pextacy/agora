// Feature "mod-export": mods-only hub panel to export a day's board as CSV (copy to clipboard or
// download through a data: link). Server: src/server/features/mod-export.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  csvDataUrl,
  isModExportExtras,
  MOD_EXPORT_ID,
  ModExportEndpoint,
  type ModExportRsp,
} from '../../shared/features/mod-export.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = MOD_EXPORT_ID
const C = 'f-mod-export'

let isMod = false

function pctText(v: number | null): string {
  return v === null ? 'No data' : `${v}%`
}

function preview(r: ModExportRsp): HTMLElement {
  const s = r.summary
  return h(
    'div',
    {class: `${C}-preview`},
    h('p', {class: `${C}-prompt`, text: `Day ${s.day}: “${s.prompt}”`}),
    h('p', {
      class: 'muted',
      text: `${s.totalAnswers} answers${s.seeded ? ' (seeded board)' : ''}. ${s.players} players, ${s.finishers} finished${s.finishRate === null ? '' : ` (${s.finishRate}%)`}.`,
    }),
    h(
      'div',
      {
        class: `${C}-table-wrap`,
        attrs: {tabindex: '0', role: 'region', 'aria-label': 'Board preview'},
      },
      h(
        'table',
        {class: `${C}-table`},
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            ...['#', 'Answer', 'Share', 'Answers', 'Found', 'Find rate'].map(
              t => h('th', {text: t, attrs: {scope: 'col'}}),
            ),
          ),
        ),
        h(
          'tbody',
          {},
          ...r.rows.map(row =>
            h(
              'tr',
              {},
              h('td', {text: String(row.rank)}),
              h('th', {text: row.label, attrs: {scope: 'row'}}),
              h('td', {text: `${row.share}%`}),
              h('td', {text: String(row.answers)}),
              h('td', {text: String(row.foundBy)}),
              h('td', {text: pctText(row.findRate)}),
            ),
          ),
        ),
      ),
    ),
  )
}

async function copy(ctx: FeatureCtx, out: HTMLElement, csv: string) {
  try {
    await navigator.clipboard.writeText(csv)
    ctx.toast('CSV copied.')
    return
  } catch {
    // Clipboard blocked in this web view: show the CSV selected for a manual copy.
  }
  out.querySelector(`.${C}-csv`)?.remove()
  const area = h('textarea', {
    class: `${C}-csv`,
    attrs: {readonly: '', rows: '6', 'aria-label': 'Board CSV'},
  })
  area.value = csv
  out.append(area)
  area.focus()
  area.select()
  ctx.toast('Copy the selected CSV.')
}

/** Id of the newest board request; older responses are dropped. */
let loadSeq = 0

async function load(
  ctx: FeatureCtx,
  day: number,
  out: HTMLElement,
  status: HTMLElement,
): Promise<void> {
  const mine = ++loadSeq
  status.textContent = 'Loading…'
  const res = await ctx.get<ModExportRsp>(
    `${ModExportEndpoint.Board}?day=${day}`,
  )
  // A newer day was requested meanwhile: its response wins.
  if (mine !== loadSeq) return
  clear(out)
  if (!res.ok) {
    if (res.error.code === 'login_required') showLoginPrompt()
    status.textContent = res.error.error
    return
  }
  const r = res.data
  status.textContent = `Day ${r.summary.day} ready: ${r.rows.length} tiles.`
  const actions = h(
    'div',
    {class: `${C}-actions`},
    h('button', {
      class: 'btn btn-primary',
      text: 'Copy CSV',
      attrs: {type: 'button'},
      on: {click: () => void copy(ctx, out, r.csv)},
    }),
    h('a', {
      class: 'btn btn-ghost',
      text: 'Download',
      attrs: {
        href: csvDataUrl(r.csv),
        download: r.filename,
        'aria-label': `Download ${r.filename}`,
      },
    }),
  )
  out.append(preview(r), actions)
}

function open(ctx: FeatureCtx): void {
  const s = ctx.state()
  if (!s?.username) {
    ctx.toast('Log in as a moderator to export boards.')
    showLoginPrompt()
    return
  }
  const max = s.currentDay
  const input = h('input', {
    class: `${C}-day`,
    attrs: {
      id: `${C}-day`,
      type: 'number',
      inputmode: 'numeric',
      min: '1',
      max: String(max),
      step: '1',
      value: String(Math.min(max, Math.max(1, s.day))),
    },
  })
  const status = h('p', {
    class: `${C}-status muted`,
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const out = h('div', {class: `${C}-out`})
  const form = h(
    'form',
    {class: `${C}-form`},
    h('label', {text: 'Board of day', attrs: {for: `${C}-day`}}),
    input,
    h('button', {
      class: 'btn btn-primary',
      text: 'Show',
      attrs: {type: 'submit'},
    }),
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const day = Number(input.value)
    if (!Number.isInteger(day) || day < 1 || day > max) {
      status.textContent = `Pick a day from 1 to ${max}.`
      return
    }
    void load(ctx, day, out, status)
  })
  const body = h(
    'div',
    {class: C},
    h('p', {
      class: 'muted',
      text: 'Tile totals only. No usernames or raw answers.',
    }),
    form,
    status,
    out,
  )
  ctx.openModal('Export board', body, {wide: true})
  void load(ctx, Number(input.value), out, status)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Export board',
  category: 'mod',
  description: 'Mods: a day of results as CSV',
  visible: () => isMod,
  open,
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const x = ctx.extras<unknown>(ID)
    isMod = isModExportExtras(x) && x.isMod
  },
})

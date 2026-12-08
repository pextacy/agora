// Feature "reports": after the game, a card under the results lets players report a revealed
// tile (one report per tile, with a reason). Moderators get a 🚩 toolbar panel with open
// reports (dismiss / remove now), the custom blocklist editor and recent actions.
// Server: src/server/features/reports.ts.
import type {StateRsp, TileView} from '../../shared/api.ts'
import {
  AUTO_HIDE_MIN_FINISHERS,
  AUTO_HIDE_MIN_REPORTS,
  AUTO_HIDE_MIN_SHARE,
  BLOCKLIST_ENTRY_MAX,
  BLOCKLIST_MAX_ENTRIES,
  type BlocklistRsp,
  REPORT_REASON_LABEL,
  REPORT_REASONS,
  REPORTER_MIN_ACCOUNT_DAYS,
  type ReportActionRsp,
  type ReportItem,
  type ReportLogEntry,
  type ReportReason,
  type ReportRsp,
  ReportsEndpoint,
  type ReportsExtras,
  type ReportsListRsp,
} from '../../shared/features/reports.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

const ID = 'reports'

let card: HTMLElement | null = null
let modBtn: HTMLButtonElement | null = null
let modBadge: HTMLElement | null = null
let extras: ReportsExtras | null = null
/** Ranks reported in this view since the last state load (server is the source of truth). */
const localReported = new Set<number>()

function reportedRanks(): Set<number> {
  return new Set([...(extras?.reportedRanks ?? []), ...localReported])
}

// ------------------------------------------------------------------ player card

function renderCard(state: StateRsp, ctx: FeatureCtx): void {
  if (!card) return
  clear(card)
  const g = state.guess
  const over = !!g && g.status !== 'playing'
  const hidden = extras?.hiddenByReports ?? 0
  if (!g || !over || (!extras?.canReport && hidden === 0)) {
    card.hidden = true
    return
  }
  card.hidden = false
  const done = reportedRanks()
  const revealed = g.tiles.filter(t => t.label !== null)
  card.append(
    h('h3', {class: 'card-title', text: 'Something off on this board?'}),
    h('p', {
      class: 'muted f-reports-help',
      text: `Report a tile that is offensive, hateful or shares personal info. Tiles reported by at least ${AUTO_HIDE_MIN_REPORTS} players (and ${Math.round(AUTO_HIDE_MIN_SHARE * 100)}% of today’s finishers) are hidden automatically; moderators review the rest.`,
    }),
  )
  if (hidden > 0) {
    card.append(
      h('p', {
        class: 'f-reports-hidden',
        text: `${plural(hidden, 'answer was', 'answers were')} hidden from this board after player reports.`,
      }),
    )
  }
  if (extras?.canReport && revealed.length > 0) {
    const count = revealed.filter(t => done.has(t.rank)).length
    const row = h(
      'div',
      {class: 'row f-reports-actions'},
      h('button', {
        class: 'btn btn-ghost f-reports-open',
        text: 'Report a tile',
        attrs: {type: 'button', 'aria-haspopup': 'dialog'},
        on: {click: () => openReportModal(ctx)},
      }),
    )
    if (count > 0)
      row.append(
        h('span', {
          class: 'muted f-reports-count',
          text: `You reported ${plural(count, 'tile', 'tiles')}.`,
        }),
      )
    card.append(row)
  }
}

function reportRow(
  tile: TileView,
  ctx: FeatureCtx,
  closeModal: () => void,
): HTMLElement {
  const li = h('li', {class: 'f-reports-tile'})
  const label = tile.label ?? 'Hidden answer'
  const head = h(
    'div',
    {class: 'f-reports-tile-head'},
    h('span', {class: 'f-reports-rank', text: `#${tile.rank}`}),
    h('span', {class: 'f-reports-label', text: label}),
    tile.share !== null
      ? h('span', {class: 'muted f-reports-share', text: `${tile.share}%`})
      : null,
  )
  li.append(head)

  const renderIdle = (): void => {
    for (const el of Array.from(li.children)) if (el !== head) el.remove()
    if (reportedRanks().has(tile.rank)) {
      head.append(h('span', {class: 'badge f-reports-done', text: 'Reported'}))
      return
    }
    const btn = h('button', {
      class: 'btn btn-ghost f-reports-tile-btn',
      text: 'Report',
      attrs: {type: 'button', 'aria-label': `Report “${label}”`},
      on: {click: () => renderForm()},
    })
    head.append(btn)
  }

  const renderForm = (): void => {
    head.querySelector('.f-reports-tile-btn')?.remove()
    const name = `f-reports-reason-${tile.rank}`
    const err = h('p', {class: 'f-reports-error', attrs: {role: 'alert'}})
    const fieldset = h(
      'fieldset',
      {class: 'f-reports-reasons'},
      h('legend', {text: `Why should “${label}” be removed?`}),
      ...REPORT_REASONS.map(r =>
        h(
          'label',
          {class: 'f-reports-reason'},
          h('input', {attrs: {type: 'radio', name, value: r}}),
          h('span', {text: REPORT_REASON_LABEL[r]}),
        ),
      ),
    )
    const send = h('button', {
      class: 'btn btn-primary',
      text: 'Send report',
      attrs: {type: 'button'},
    })
    const cancel = h('button', {
      class: 'btn btn-ghost',
      text: 'Cancel',
      attrs: {type: 'button'},
      on: {click: () => renderIdle()},
    })
    send.addEventListener('click', async () => {
      const picked = fieldset.querySelector<HTMLInputElement>(
        'input[type=radio]:checked',
      )
      const reason = picked?.value as ReportReason | undefined
      if (!reason) {
        err.textContent = 'Pick a reason first.'
        return
      }
      send.disabled = true
      cancel.disabled = true
      send.textContent = 'Sending…'
      const res = await ctx.post<ReportRsp>(ReportsEndpoint.Report, {
        rank: tile.rank,
        label,
        reason,
      })
      if (!res.ok) {
        send.disabled = false
        cancel.disabled = false
        send.textContent = 'Send report'
        err.textContent = res.error.error
        if (res.error.code === 'not_found') void ctx.refresh()
        return
      }
      localReported.add(tile.rank)
      if (res.data.hidden) {
        closeModal()
        ctx.toast(
          `Thanks. “${res.data.label}” has been hidden after reports from several players.`,
        )
        void ctx.refresh()
        return
      }
      ctx.toast(
        res.data.counted
          ? 'Thanks. Your report was sent to the moderators.'
          : 'You already reported this tile.',
      )
      renderIdle()
      const state = ctx.state()
      if (state) renderCard(state, ctx)
    })
    li.append(
      fieldset,
      err,
      h('div', {class: 'row f-reports-form-actions'}, send, cancel),
    )
    fieldset.querySelector<HTMLInputElement>('input')?.focus()
  }

  renderIdle()
  return li
}

function openReportModal(ctx: FeatureCtx): void {
  const g = ctx.state()?.guess
  if (!g) return
  const tiles = g.tiles.filter(t => t.label !== null)
  const body = h('div', {class: 'stack f-reports-modal'})
  let close: () => void = () => {}
  body.append(
    h('p', {
      class: 'muted',
      text: `“${g.prompt}”. Reports are anonymous to other players; you can report each tile once.`,
    }),
  )
  if (tiles.length === 0) {
    body.append(h('p', {class: 'muted', text: 'No revealed tiles to report.'}))
  } else {
    const list = h('ul', {class: 'f-reports-tiles'})
    body.append(list)
    close = ctx.openModal('Report a tile', body)
    for (const t of tiles) list.append(reportRow(t, ctx, () => close()))
    return
  }
  close = ctx.openModal('Report a tile', body)
}

// ------------------------------------------------------------------ moderator panel

function fmtTime(ms: number): string {
  try {
    return new Date(ms).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

const LOG_TEXT: Readonly<Record<ReportLogEntry['action'], string>> = {
  auto_hidden: 'Hidden automatically',
  dismissed: 'Reports dismissed',
  removed: 'Removed by a moderator',
  blocklist_hidden: 'Hidden by the blocklist',
  blocklist_saved: 'Blocklist saved',
}

function reportItem(
  item: ReportItem,
  ctx: FeatureCtx,
  reload: () => void,
): HTMLElement {
  const needed = Math.max(
    AUTO_HIDE_MIN_REPORTS,
    Math.ceil(item.finishers * AUTO_HIDE_MIN_SHARE),
  )
  const autoHide =
    item.seeded || item.finishers < AUTO_HIDE_MIN_FINISHERS
      ? 'mod review only'
      : `${item.qualified}/${needed} qualified to auto-hide`
  const status = h('p', {
    class: 'f-reports-error',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  const dismiss = h('button', {
    class: 'btn btn-ghost',
    text: 'Dismiss',
    attrs: {type: 'button', 'aria-label': `Dismiss reports on “${item.label}”`},
  })
  const remove = h('button', {
    class: 'btn btn-primary f-reports-remove',
    text: 'Remove now',
    attrs: {
      type: 'button',
      'aria-label': `Remove “${item.label}” from the board`,
    },
  })
  let confirming = false
  const act = async (
    path: string,
    done: (r: ReportActionRsp) => string,
  ): Promise<void> => {
    dismiss.disabled = true
    remove.disabled = true
    const res = await ctx.post<ReportActionRsp>(path, {
      boardDay: item.boardDay,
      key: item.key,
    })
    if (!res.ok) {
      dismiss.disabled = false
      remove.disabled = false
      status.textContent = res.error.error
      if (res.error.code === 'not_found') reload()
      return
    }
    ctx.toast(done(res.data))
    reload()
  }
  dismiss.addEventListener('click', () => {
    void act(ReportsEndpoint.Dismiss, r => `Dismissed reports on “${r.label}”.`)
  })
  remove.addEventListener('click', () => {
    if (!confirming) {
      confirming = true
      remove.textContent = 'Tap again to remove'
      status.textContent =
        'The tile disappears for everyone; points already earned are kept.'
      return
    }
    void act(ReportsEndpoint.Remove, r => {
      void ctx.refresh()
      return `Removed “${r.label}” from Day ${item.postDay}’s board.`
    })
  })
  const reasons = Object.entries(item.reasons)
    .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
    .map(([r, n]) =>
      h('span', {
        class: 'badge f-reports-chip',
        text: `${REPORT_REASON_LABEL[r as ReportReason] ?? r} · ${n}`,
      }),
    )
  return h(
    'li',
    {class: 'f-reports-item'},
    h(
      'div',
      {class: 'f-reports-tile-head'},
      h('span', {class: 'f-reports-label', text: item.label}),
      h('span', {
        class: 'badge f-reports-countbadge',
        text: plural(item.count, 'report', 'reports'),
      }),
    ),
    h('p', {
      class: 'muted f-reports-meta',
      text: `Day ${item.postDay} board${item.seeded ? ' (seeded)' : ''} · ${item.share}% · ${plural(item.finishers, 'finisher', 'finishers')} · ${autoHide} · last ${fmtTime(item.lastAt)}`,
    }),
    reasons.length ? h('div', {class: 'f-reports-chips'}, ...reasons) : null,
    h('div', {class: 'row f-reports-form-actions'}, dismiss, remove),
    status,
  )
}

function blocklistEditor(
  data: ReportsListRsp,
  ctx: FeatureCtx,
  reload: (notice?: string) => void,
): HTMLElement {
  const id = 'f-reports-blocklist-input'
  const area = h('textarea', {
    class: 'f-reports-textarea',
    attrs: {
      id,
      rows: '6',
      spellcheck: 'false',
      autocapitalize: 'off',
      placeholder: 'one entry per line, e.g.\nspoiler*\nsome phrase',
    },
  })
  area.value = data.blocklist.join('\n')
  const counter = h('span', {class: 'muted f-reports-counter'})
  const msg = h('p', {class: 'f-reports-error', attrs: {role: 'status'}})
  const update = (): void => {
    const n = area.value
      .split(/[\n\r,]+/)
      .filter(l => l.trim().length > 0).length
    counter.textContent = `${n}/${BLOCKLIST_MAX_ENTRIES} entries`
    counter.classList.toggle('f-reports-over', n > BLOCKLIST_MAX_ENTRIES)
  }
  area.addEventListener('input', update)
  update()
  const save = h('button', {
    class: 'btn btn-primary',
    text: 'Save blocklist',
    attrs: {type: 'button'},
  })
  save.addEventListener('click', async () => {
    save.disabled = true
    msg.textContent = 'Saving…'
    const res = await ctx.post<BlocklistRsp>(ReportsEndpoint.Blocklist, {
      entries: area.value,
    })
    save.disabled = false
    if (!res.ok) {
      msg.textContent = res.error.error
      return
    }
    const skipped = res.data.skipped.length
      ? ` Skipped: ${res.data.skipped.slice(0, 5).join(', ')}${res.data.skipped.length > 5 ? '…' : ''}`
      : ''
    msg.textContent = ''
    // One message, shown in the reloaded panel's status line (a toast would sit under the modal).
    reload(
      `Blocklist saved: ${plural(res.data.entries.length, 'entry', 'entries')} (+${res.data.added} / −${res.data.removed}).${skipped}`,
    )
  })
  return h(
    'section',
    {class: 'stack f-reports-section'},
    h('h3', {class: 'card-title', text: 'Custom blocklist'}),
    h('p', {
      class: 'muted f-reports-help',
      text: `Words blocked from answers and prompts, on top of the built-in filter. Whole words; look-alikes are caught. End with * to block a prefix. Up to ${BLOCKLIST_ENTRY_MAX} characters each.`,
    }),
    h('label', {class: 'f-reports-legend', text: 'Entries', attrs: {for: id}}),
    area,
    h('div', {class: 'row f-reports-form-actions'}, save, counter),
    msg,
  )
}

function logList(log: ReportLogEntry[]): HTMLElement {
  const section = h(
    'section',
    {class: 'stack f-reports-section'},
    h('h3', {class: 'card-title', text: 'Recent actions'}),
  )
  if (log.length === 0) {
    section.append(h('p', {class: 'muted', text: 'Nothing yet.'}))
    return section
  }
  const ul = h('ul', {class: 'f-reports-log'})
  for (const e of log) {
    const what = [
      LOG_TEXT[e.action] ?? e.action,
      e.label ? `“${e.label}”` : null,
      e.boardDay !== null ? `Day ${e.boardDay + 1}` : null,
    ]
      .filter(Boolean)
      .join(' · ')
    ul.append(
      h(
        'li',
        {class: 'f-reports-log-item'},
        h('span', {text: what}),
        h('span', {
          class: 'muted',
          text: [e.by ? `u/${e.by}` : 'automatic', e.detail, fmtTime(e.at)]
            .filter(Boolean)
            .join(' · '),
        }),
      ),
    )
  }
  section.append(ul)
  return section
}

function openModPanel(ctx: FeatureCtx): void {
  const body = h('div', {class: 'stack f-reports-modal'})
  const load = async (notice?: string): Promise<void> => {
    clear(body)
    body.append(
      h(
        'p',
        {class: 'muted', attrs: {role: 'status'}},
        h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
        ' Loading reports…',
      ),
    )
    const res = await ctx.get<ReportsListRsp>(ReportsEndpoint.List)
    clear(body)
    if (!res.ok) {
      body.append(
        h('p', {class: 'f-reports-error', text: res.error.error}),
        h('button', {
          class: 'btn btn-ghost',
          text: 'Try again',
          attrs: {type: 'button'},
          on: {click: () => void load()},
        }),
      )
      return
    }
    const data = res.data
    setModCount(data.open.length)
    const reload = (next?: string): void => void load(next)
    if (notice) {
      body.append(
        h('p', {
          class: 'f-reports-notice',
          text: notice,
          attrs: {role: 'status', 'aria-live': 'polite'},
        }),
      )
    }
    const open = h(
      'section',
      {class: 'stack f-reports-section'},
      h('h3', {
        class: 'card-title',
        text: `Open reports (${data.open.length})`,
      }),
      h('p', {
        class: 'muted f-reports-help',
        text: `With ${data.thresholds.minFinishers}+ finishers, a tile hides at ${data.thresholds.minReports}+ reports from ${Math.round(data.thresholds.minShare * 100)}%+ of finishers (reporters need a real game and a ${REPORTER_MIN_ACCOUNT_DAYS}-day-old account). Seeded and smaller boards wait for you here. Dismissed tiles stay up.`,
      }),
    )
    if (data.open.length === 0) {
      open.append(h('p', {class: 'muted', text: 'No open reports.'}))
    } else {
      const ul = h('ul', {class: 'f-reports-items'})
      for (const item of data.open) ul.append(reportItem(item, ctx, reload))
      open.append(ul)
    }
    body.append(open, blocklistEditor(data, ctx, reload), logList(data.log))
  }
  ctx.openModal('Tile reports & blocklist', body, {wide: true})
  void load()
}

function setModCount(n: number): void {
  if (!modBtn || !modBadge) return
  modBadge.textContent = n > 0 ? String(Math.min(n, 99)) : ''
  modBadge.hidden = n === 0
  const label = `Tile reports${n > 0 ? ` (${n} open)` : ''}`
  modBtn.title = label
  modBtn.setAttribute('aria-label', label)
}

// ------------------------------------------------------------------ registration

registerFeature({
  id: ID,
  mount(ctx) {
    card = h('section', {
      class: 'card stack f-reports-card',
      attrs: {'aria-label': 'Report a tile'},
    })
    card.hidden = true
    ctx.slots.resultsExtra.append(card)
    modBtn = toolbarButton('Reports', 'Tile reports', () => openModPanel(ctx))
    modBtn.classList.add('f-reports-modbtn')
    modBadge = h('span', {
      class: 'f-reports-modbadge',
      attrs: {'aria-hidden': 'true'},
    })
    modBadge.hidden = true
    modBtn.append(modBadge)
    modBtn.hidden = true
    ctx.slots.toolbar.append(modBtn)
  },
  onState(state, ctx) {
    const next = ctx.extras<ReportsExtras>(ID) ?? null
    localReported.clear()
    extras = next
    if (modBtn) {
      modBtn.hidden = !next?.mod
      if (next?.mod) setModCount(next.mod.openReports)
    }
    renderCard(state, ctx)
  },
  onFinish(rsp, ctx) {
    // The finish response carries no reports extras; a logged-in player who just finished
    // may report (nothing was reported before the game ended). The server re-checks.
    const state = ctx.state()
    if (!state?.username || rsp.state.status === 'playing') return
    extras = {
      canReport: rsp.state.tiles.length > 0,
      reportedRanks: [],
      hiddenByReports: extras?.hiddenByReports ?? 0,
      mod: extras?.mod ?? null,
    }
    renderCard({...state, guess: rsp.state}, ctx)
  },
})

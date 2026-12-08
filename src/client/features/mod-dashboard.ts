// Feature "mod-dashboard": toolbar 🛡️ panel for moderators (live day status, live group preview
// with in-panel reject/restore, decisions in effect, pointers to the existing menu flows, answer
// bans and the audit log). The button only appears when StateRsp.extras['mod-dashboard'].isMod;
// the server re-checks moderator rights on every call.
import {navigateTo} from '@devvit/web/client'
import {
  cleanUsername,
  MOD_BAN_DAYS,
  MOD_BAN_REASON_MAX,
  MOD_DASHBOARD_ID,
  MOD_USERNAME_RE,
  type ModActionRsp,
  type ModAuditEntry,
  type ModAuditRsp,
  type ModBanReq,
  type ModBanView,
  type ModClusterView,
  ModDashboardEndpoint,
  type ModDashboardExtras,
  type ModPanelRsp,
  type ModRejectReq,
  type ModUnbanReq,
} from '../../shared/features/mod-dashboard.ts'
import {pluralLocale} from '../../shared/util.ts'
import {clear, formatCountdown, h} from '../dom.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

const ID = MOD_DASHBOARD_ID
const C = 'f-mod-dashboard'
/** A second tap within this window confirms a destructive action. */
const CONFIRM_MS = 4000

let button: HTMLButtonElement | null = null
/** Body of the open panel (null when closed). */
let body: HTMLElement | null = null
let busy = false

const MENU_FLOWS: {label: string; where: string; what: string}[] = [
  {
    label: 'Review today’s answers',
    where: 'Subreddit menu (•••), then “Agora: Review today’s answers”',
    what: 'Merge groups or reject several at once before tonight’s board is built.',
  },
  {
    label: 'Queue a prompt',
    where: 'Subreddit menu (•••), then “Agora: Queue a prompt”',
    what: 'Add a custom question; it is asked on the next free day.',
  },
  {
    label: 'Roll over now',
    where: 'Subreddit menu (•••), then “Agora: Roll over to next day now”',
    what: 'Close today’s answers, build the board and start the next day immediately.',
  },
  {
    label: 'Create today’s post',
    where: 'Subreddit menu (•••), then “Agora: Create today’s post”',
    what: 'Posts today’s game if the automatic post is missing.',
  },
  {
    label: 'Remove a board tile',
    where:
      'This post’s menu (•••), then “Agora: Remove an answer from this board”',
    what: 'Hides an inappropriate tile from a published board for everyone.',
  },
]

// ------------------------------------------------------------------ formatting

function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m ago`
  const hrs = Math.round(m / 60)
  if (hrs < 48) return `${hrs}h ago`
  return `${Math.round(hrs / 24)}d ago`
}

function when(at: number): string {
  try {
    return new Date(at).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return new Date(at).toISOString()
  }
}

function section(title: string, ...children: (Node | null)[]): HTMLElement {
  return h(
    'section',
    {class: `${C}-section`},
    h('h3', {class: `${C}-h`, text: title}),
    ...children,
  )
}

function stat(label: string, value: string): HTMLElement {
  return h(
    'div',
    {class: `${C}-stat`, attrs: {role: 'listitem'}},
    h('span', {class: `${C}-stat-value`, text: value}),
    h('span', {class: `${C}-stat-label`, text: label}),
  )
}

/** Button that needs a second tap to run `action`; the first tap arms it. */
function confirmButton(
  label: string,
  confirmLabel: string,
  cls: string,
  action: () => void,
): HTMLButtonElement {
  let armed: ReturnType<typeof setTimeout> | undefined
  const b = h('button', {
    class: `btn ${cls} ${C}-small-btn`,
    text: label,
    attrs: {type: 'button'},
  })
  b.addEventListener('click', () => {
    if (busy) return
    if (armed === undefined) {
      b.textContent = confirmLabel
      b.classList.add(`${C}-armed`)
      armed = setTimeout(() => {
        armed = undefined
        b.textContent = label
        b.classList.remove(`${C}-armed`)
      }, CONFIRM_MS)
      return
    }
    clearTimeout(armed)
    armed = undefined
    action()
  })
  return b
}

// ------------------------------------------------------------------ sections

function statusSection(p: ModPanelRsp): HTMLElement {
  const r = p.rollover
  const remaining = r.closesAt - p.now
  const status = r.running
    ? 'Rolling over now…'
    : r.closed
      ? 'Answers closed'
      : remaining > 0
        ? `Open · closes in ${formatCountdown(remaining)}`
        : 'Open · rollover due'
  const chipCls = r.running || r.closed ? 'is-warn' : 'is-ok'

  const last = r.last
  const lastLine = last
    ? `Last rollover: Day ${last.fromDay} to ${last.toDay}${last.at ? `, ${ago(last.at, p.now)} (${when(last.at)})` : ''}${
        last.seeded === null
          ? ''
          : last.seeded
            ? ' · seeded board'
            : ` · real board${last.tiles !== null ? `, ${pluralLocale(last.tiles, 'tile')}` : ''}`
      }${last.answers !== null ? ` from ${pluralLocale(last.answers, 'answer')}` : ''}`
    : 'No rollover yet: this is the first day.'

  const v = p.viewing
  const viewingLine = v.hasBoard
    ? `This post (Day ${v.postDay}) plays Day ${v.boardDay}’s ${v.seeded ? 'seeded' : 'real'} board: ${pluralLocale(v.tiles, 'tile')}${v.removed ? `, ${v.removed} removed by mods` : ''}, ${pluralLocale(v.players, 'finisher')}.`
    : `This post (Day ${v.postDay}) has no board yet.`

  const postBtn = r.postUrl
    ? h('button', {
        class: 'btn btn-ghost',
        text: `Open Day ${p.day}’s post`,
        attrs: {type: 'button'},
        on: {
          click: () => {
            if (r.postUrl) navigateTo(r.postUrl)
          },
        },
      })
    : h('p', {
        class: `${C}-warn`,
        text: `Day ${p.day} has no post yet. Use “Agora: Create today’s post” in the subreddit menu.`,
      })

  return section(
    `Day ${p.day}`,
    h(
      'p',
      {class: `${C}-prompt`},
      h('span', {text: `“${p.prompt || '…'}”`}),
      h('span', {
        class: `badge ${C}-src`,
        text: p.promptSource === 'queue' ? 'Mod-queued' : 'Built-in',
      }),
    ),
    h('p', {class: `${C}-chip ${chipCls}`, text: status}),
    h(
      'div',
      {class: `${C}-stats`, attrs: {role: 'list'}},
      stat('answers today', p.answerCount.toLocaleString('en-US')),
      stat('groups', p.preview.groups.toLocaleString('en-US')),
      stat('queued prompts', p.queue.length.toLocaleString('en-US')),
      stat('active bans', p.bans.length.toLocaleString('en-US')),
    ),
    h('p', {class: `${C}-line muted`, text: lastLine}),
    h('p', {class: `${C}-line muted`, text: viewingLine}),
    p.queue.next
      ? h('p', {
          class: `${C}-line muted`,
          text: `Next queued prompt: “${p.queue.next}”`,
        })
      : null,
    !v.isCurrentDay
      ? h('p', {
          class: `${C}-line muted`,
          text: `You’re on an older post; the live question is Day ${p.day}’s.`,
        })
      : null,
    postBtn,
  )
}

function clusterRow(
  c: ModClusterView,
  p: ModPanelRsp,
  ctx: FeatureCtx,
): HTMLElement {
  const bar = h('span', {class: `${C}-bar`, attrs: {'aria-hidden': 'true'}})
  bar.append(
    h('span', {
      class: `${C}-bar-fill${c.rejected ? ' is-rejected' : ''}`,
      attrs: {style: `width:${Math.max(2, Math.min(100, c.share))}%`},
    }),
  )
  const tags: HTMLElement[] = []
  if (c.rejected)
    tags.push(h('span', {class: `${C}-tag is-rejected`, text: 'Rejected'}))
  else if (c.onBoard)
    tags.push(h('span', {class: `${C}-tag is-board`, text: 'On board'}))
  if (c.variants > 1)
    tags.push(h('span', {class: `${C}-tag`, text: `${c.variants} spellings`}))

  const editable = p.decisions.editable
  const action = !editable
    ? null
    : c.rejected
      ? confirmButton(
          'Restore',
          'Confirm restore',
          'btn-ghost',
          () =>
            void act(ctx, ModDashboardEndpoint.Reject, {
              day: p.day,
              key: c.key,
              reject: false,
            } satisfies ModRejectReq),
        )
      : confirmButton(
          'Reject',
          'Tap to reject',
          'btn-ghost',
          () =>
            void act(ctx, ModDashboardEndpoint.Reject, {
              day: p.day,
              key: c.key,
              reject: true,
            } satisfies ModRejectReq),
        )
  action?.setAttribute(
    'aria-label',
    `${c.rejected ? 'Restore' : 'Reject'} group ${c.label}`,
  )

  return h(
    'li',
    {class: `${C}-cluster${c.rejected ? ' is-rejected' : ''}`},
    h(
      'div',
      {class: `${C}-cluster-head`},
      h('span', {
        class: `${C}-rank`,
        text: c.rank === null ? 'Unranked' : `#${c.rank}`,
      }),
      h('span', {class: `${C}-label`, text: c.label}),
      h('span', {
        class: `${C}-count`,
        text: `${c.count.toLocaleString('en-US')} · ${c.share}%`,
      }),
    ),
    bar,
    h(
      'div',
      {class: `${C}-cluster-foot`},
      h('span', {class: `${C}-tags`}, ...tags),
      action,
    ),
  )
}

function previewSection(p: ModPanelRsp, ctx: FeatureCtx): HTMLElement {
  const pv = p.preview
  const refresh = h('button', {
    class: `btn btn-ghost ${C}-small-btn`,
    text: 'Refresh',
    attrs: {type: 'button'},
    on: {click: () => void load(ctx, true)},
  })
  const projected = pv.projectedSeeded
    ? `If the board were built now it would be seeded (needs ${pv.minAnswers} answers and 3 groups with ${pv.minCount}+ answers).`
    : `If the board were built now it would have ${pluralLocale(pv.projectedTiles, 'tile')} (max ${pv.boardSize}, groups need ${pv.minCount}+ answers).`
  const list =
    pv.clusters.length === 0
      ? h('p', {class: `${C}-empty muted`, text: 'No answers yet today.'})
      : h(
          'ol',
          {class: `${C}-clusters`, attrs: {'aria-label': 'Top answer groups'}},
          ...pv.clusters.map(c => clusterRow(c, p, ctx)),
        )
  return section(
    `Live preview · top ${pv.clusters.length || 12}`,
    h(
      'div',
      {class: `${C}-row`},
      h('span', {
        class: `${C}-line muted`,
        text: `As of ${ago(pv.at, p.now)} · ${pluralLocale(pv.total, 'valid answer')}${pv.sampled ? ' (sample of a very busy day)' : ''}`,
      }),
      refresh,
    ),
    h('p', {class: `${C}-line`, text: projected}),
    p.decisions.editable
      ? h('p', {
          class: `${C}-line muted`,
          text: 'Reject hides a group from tonight’s board (tap twice to confirm). Shares are of all valid answers.',
        })
      : h('p', {
          class: `${C}-warn`,
          text: 'Answers are closed or rolling over, so groups can no longer be changed for this day.',
        }),
    list,
  )
}

function decisionsSection(p: ModPanelRsp): HTMLElement {
  const d = p.decisions
  const empty = d.rejected.length === 0 && d.merges.length === 0
  return section(
    'Mod decisions in effect',
    empty
      ? h('p', {
          class: `${C}-empty muted`,
          text: `No rejections or merges for Day ${p.day} yet.`,
        })
      : null,
    d.rejected.length
      ? h(
          'div',
          {class: `${C}-sub`},
          h('p', {
            class: `${C}-subhead`,
            text: `Rejected (${d.rejected.length})`,
          }),
          h(
            'ul',
            {class: `${C}-pills`},
            ...d.rejected.map(l =>
              h('li', {class: `${C}-pill is-rejected`, text: l}),
            ),
          ),
        )
      : null,
    d.merges.length
      ? h(
          'div',
          {class: `${C}-sub`},
          h('p', {class: `${C}-subhead`, text: `Merged (${d.merges.length})`}),
          h(
            'ul',
            {class: `${C}-pills`},
            ...d.merges.map(m =>
              h('li', {class: `${C}-pill`, text: `${m.from} into ${m.into}`}),
            ),
          ),
        )
      : null,
    h('p', {
      class: `${C}-line muted`,
      text: 'Decisions apply when the board is built at rollover. Merges are edited in “Review today’s answers”.',
    }),
  )
}

function flowsSection(p: ModPanelRsp): HTMLElement {
  const hint = h('p', {
    class: `${C}-hint`,
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  hint.hidden = true
  const buttons = MENU_FLOWS.map(f => {
    const b = h('button', {
      class: `btn btn-ghost ${C}-flow`,
      text: f.label,
      attrs: {type: 'button', 'aria-expanded': 'false'},
    })
    b.addEventListener('click', () => {
      for (const other of buttons) other.setAttribute('aria-expanded', 'false')
      b.setAttribute('aria-expanded', 'true')
      clear(hint)
      hint.append(
        h('strong', {text: f.where}),
        h('span', {text: `: ${f.what}`}),
      )
      hint.hidden = false
    })
    return b
  })
  return section(
    'Other mod tools',
    h('p', {
      class: `${C}-line muted`,
      text: 'These run from Reddit’s mod menus (they can’t open inside the game). Tap one to see where it lives.',
    }),
    h('div', {class: `${C}-flows`}, ...buttons),
    hint,
    h('button', {
      class: `btn btn-ghost ${C}-small-btn`,
      text: `Go to r/${p.subreddit}`,
      attrs: {type: 'button'},
      on: {click: () => navigateTo(`https://www.reddit.com/r/${p.subreddit}/`)},
    }),
  )
}

function banRow(b: ModBanView, ctx: FeatureCtx): HTMLElement {
  const unban = confirmButton(
    'Unban',
    'Confirm unban',
    'btn-ghost',
    () =>
      void act(ctx, ModDashboardEndpoint.Unban, {
        username: b.username,
      } satisfies ModUnbanReq),
  )
  unban.setAttribute('aria-label', `Unban u/${b.username}`)
  return h(
    'li',
    {class: `${C}-ban`},
    h(
      'div',
      {class: `${C}-ban-text`},
      h('strong', {text: `u/${b.username}`}),
      h('span', {
        class: 'muted',
        text: ` until ${when(b.until)} · by u/${b.by}${b.reason ? ` · ${b.reason}` : ''}`,
      }),
    ),
    unban,
  )
}

function bansSection(p: ModPanelRsp, ctx: FeatureCtx): HTMLElement {
  const uid = `${C}-u-${Math.random().toString(36).slice(2, 7)}`
  const input = h('input', {
    class: `${C}-input`,
    attrs: {
      id: `${uid}-name`,
      type: 'text',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      maxlength: '24',
      placeholder: 'username',
    },
  })
  const days = h(
    'select',
    {class: `${C}-input`, attrs: {id: `${uid}-days`}},
    ...MOD_BAN_DAYS.map(d =>
      h('option', {
        text: `${d} day${d === 1 ? '' : 's'}`,
        attrs: d === 7 ? {value: String(d), selected: ''} : {value: String(d)},
      }),
    ),
  )
  const reason = h('input', {
    class: `${C}-input`,
    attrs: {
      id: `${uid}-reason`,
      type: 'text',
      maxlength: String(MOD_BAN_REASON_MAX),
      placeholder: 'Reason (only mods see it)',
    },
  })
  const remove = h('input', {attrs: {id: `${uid}-rm`, type: 'checkbox'}})
  const error = h('p', {class: `${C}-error`, attrs: {role: 'alert'}})
  const submit = h('button', {
    class: 'btn btn-primary',
    text: 'Ban from answering',
    attrs: {type: 'submit'},
  })
  const form = h(
    'form',
    {class: `${C}-form`, attrs: {novalidate: ''}},
    h(
      'label',
      {class: `${C}-field`, attrs: {for: `${uid}-name`}},
      h('span', {text: 'Username'}),
      input,
    ),
    h(
      'label',
      {class: `${C}-field`, attrs: {for: `${uid}-days`}},
      h('span', {text: 'Length'}),
      days,
    ),
    h(
      'label',
      {class: `${C}-field ${C}-wide`, attrs: {for: `${uid}-reason`}},
      h('span', {text: 'Reason'}),
      reason,
    ),
    h(
      'label',
      {class: `${C}-check`, attrs: {for: `${uid}-rm`}},
      remove,
      h('span', {text: 'Also remove their answer to today’s question'}),
    ),
    error,
    submit,
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const name = cleanUsername(input.value)
    if (!MOD_USERNAME_RE.test(name)) {
      error.textContent =
        'Enter a Reddit username (3 to 20 letters, digits, _ or -).'
      input.focus()
      return
    }
    error.textContent = ''
    const req: ModBanReq = {
      username: name,
      days: Number(days.value),
      reason: reason.value.trim().slice(0, MOD_BAN_REASON_MAX),
      removeAnswer: remove.checked,
    }
    void act(ctx, ModDashboardEndpoint.Ban, req)
  })

  return section(
    'Answer bans',
    h('p', {
      class: `${C}-line muted`,
      text: `Banned users see “You can’t answer in this community’s Agora right now.” They can still play. Bans last at most ${MOD_BAN_DAYS[MOD_BAN_DAYS.length - 1]} days (Reddit data rules); renew if needed.`,
    }),
    form,
    p.bans.length
      ? h(
          'ul',
          {class: `${C}-bans`, attrs: {'aria-label': 'Active bans'}},
          ...p.bans.map(b => banRow(b, ctx)),
        )
      : h('p', {class: `${C}-empty muted`, text: 'No active bans.'}),
  )
}

const ACTION_TEXT: Record<ModAuditEntry['action'], string> = {
  reject: 'rejected group',
  unreject: 'restored group',
  ban: 'banned',
  unban: 'unbanned',
}

function auditItem(e: ModAuditEntry, now: number): HTMLElement {
  const target =
    e.action === 'ban' || e.action === 'unban'
      ? `u/${e.target}`
      : `“${e.target}”`
  return h(
    'li',
    {class: `${C}-audit-item`},
    h('time', {
      class: `${C}-time muted`,
      text: ago(e.at, now),
      attrs: {datetime: new Date(e.at).toISOString(), title: when(e.at)},
    }),
    h(
      'span',
      {},
      h('strong', {text: `u/${e.mod}`}),
      ` ${ACTION_TEXT[e.action] ?? e.action} ${target}`,
      e.detail ? h('span', {class: 'muted', text: ` · ${e.detail}`}) : null,
    ),
  )
}

function auditSection(p: ModPanelRsp, ctx: FeatureCtx): HTMLElement {
  const list = h(
    'ol',
    {class: `${C}-audit`, attrs: {'aria-label': 'Audit log'}},
    ...p.audit.map(e => auditItem(e, p.now)),
  )
  let offset = p.audit.length
  const more = h('button', {
    class: `btn btn-ghost ${C}-small-btn`,
    text: 'Load older',
    attrs: {type: 'button'},
  })
  more.hidden = offset >= p.auditTotal
  more.addEventListener('click', async () => {
    more.disabled = true
    more.textContent = 'Loading…'
    const res = await ctx.get<ModAuditRsp>(
      `${ModDashboardEndpoint.Audit}?offset=${offset}`,
    )
    more.disabled = false
    more.textContent = 'Load older'
    if (!res.ok) {
      ctx.toast(res.error.error)
      return
    }
    for (const e of res.data.entries) list.append(auditItem(e, Date.now()))
    offset += res.data.entries.length
    more.hidden = res.data.nextOffset === null
  })
  return section(
    `Audit log (${p.auditTotal})`,
    p.audit.length
      ? list
      : h('p', {
          class: `${C}-empty muted`,
          text: 'No panel actions yet. Rejections, bans and unbans made here are logged.',
        }),
    more,
    h('p', {
      class: `${C}-line muted`,
      text: 'Keeps the latest 200 panel actions for up to 30 days.',
    }),
  )
}

// ------------------------------------------------------------------ rendering

function render(p: ModPanelRsp, ctx: FeatureCtx): void {
  if (!body) return
  const scroll = body.closest('.modal-body')?.scrollTop ?? 0
  clear(body)
  body.append(
    statusSection(p),
    previewSection(p, ctx),
    decisionsSection(p),
    bansSection(p, ctx),
    auditSection(p, ctx),
    flowsSection(p),
  )
  const mb = body.closest('.modal-body')
  if (mb) mb.scrollTop = scroll
}

function renderMessage(
  text: string,
  ctx: FeatureCtx | null,
  retry: boolean,
): void {
  if (!body) return
  clear(body)
  body.append(
    h(
      'div',
      {class: `${C}-state`, attrs: {role: retry ? 'alert' : 'status'}},
      h('p', {text}),
      retry && ctx
        ? h('button', {
            class: 'btn btn-primary',
            text: 'Try again',
            attrs: {type: 'button'},
            on: {click: () => void load(ctx, false)},
          })
        : null,
    ),
  )
}

function renderLoading(): void {
  if (!body) return
  clear(body)
  body.append(
    h(
      'div',
      {class: `${C}-state`, attrs: {role: 'status'}},
      h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
      h('span', {class: 'muted', text: 'Loading the mod panel…'}),
    ),
  )
}

async function load(ctx: FeatureCtx, fresh: boolean): Promise<void> {
  if (!body || busy) return
  busy = true
  if (!body.firstChild) renderLoading()
  body.setAttribute('aria-busy', 'true')
  const res = await ctx.get<ModPanelRsp>(
    `${ModDashboardEndpoint.Panel}${fresh ? '?fresh=1' : ''}`,
  )
  busy = false
  body?.removeAttribute('aria-busy')
  if (!body) return
  if (res.ok) {
    render(res.data, ctx)
    return
  }
  const e = res.error
  if (e.status === 403 || e.status === 401) {
    renderMessage(e.error, null, false)
    setButton(false)
    return
  }
  if (body.querySelector(`.${C}-section`)) ctx.toast(e.error)
  else renderMessage(e.error, ctx, true)
}

async function act(ctx: FeatureCtx, path: string, req: unknown): Promise<void> {
  if (busy || !body) return
  busy = true
  body.setAttribute('aria-busy', 'true')
  for (const b of body.querySelectorAll<HTMLButtonElement>('button'))
    b.disabled = true
  const res = await ctx.post<ModActionRsp>(path, req)
  busy = false
  if (!body) return
  body.removeAttribute('aria-busy')
  if (res.ok) {
    ctx.toast(res.data.message)
    render(res.data.panel, ctx)
    return
  }
  for (const b of body.querySelectorAll<HTMLButtonElement>('button'))
    b.disabled = false
  ctx.toast(res.error.error)
  if (res.error.status === 409 || res.error.status === 404) void load(ctx, true)
}

function openPanel(ctx: FeatureCtx): void {
  body = h('div', {class: `${C}-body`})
  ctx.openModal('Mod panel', body, {
    wide: true,
    onClose: () => {
      body = null
      busy = false
    },
  })
  void load(ctx, false)
}

/** Shown only to moderators. Created hidden at mount so it keeps its toolbar position. */
function setButton(isMod: boolean): void {
  if (button) button.hidden = !isMod
}

registerFeature({
  id: ID,
  mount(ctx) {
    button = toolbarButton('Mod', 'Mod panel', () => openPanel(ctx))
    button.classList.add('tool-btn-text', `${C}-btn`)
    button.hidden = true
    ctx.slots.toolbar.append(button)
  },
  onState(_state, ctx) {
    const extras = ctx.extras<ModDashboardExtras>(ID)
    setButton(extras?.isMod === true)
  },
})

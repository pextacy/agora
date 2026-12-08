// Feature "mod-audit-log": mods-only hub panel listing moderator actions from every mod surface,
// newest first, with "Show more" paging. Server: src/server/features/mod-audit-log.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  actionLabel,
  ago,
  isModAuditLogExtras,
  MOD_AUDIT_LOG_ID,
  ModAuditLogEndpoint,
  type ModLogEntry,
  type ModLogRsp,
} from '../../shared/features/mod-audit-log.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = MOD_AUDIT_LOG_ID
const C = 'f-mod-audit-log'

let isMod = false

function item(e: ModLogEntry, now: number): HTMLElement {
  const when = new Date(e.at)
  return h(
    'li',
    {class: `${C}-item`},
    h(
      'div',
      {class: `${C}-head`},
      h('span', {class: `${C}-action`, text: actionLabel(e.action)}),
      h('time', {
        class: `${C}-time muted`,
        text: ago(e.at, now),
        attrs: {
          datetime: when.toISOString(),
          title: when.toLocaleString('en-US'),
        },
      }),
    ),
    h(
      'p',
      {class: `${C}-meta muted`},
      e.mod ? `u/${e.mod}` : 'Unknown mod',
      e.target ? ` · ${e.target}` : '',
      e.source !== 'core' ? ` · ${e.source}` : '',
    ),
    e.detail ? h('p', {class: `${C}-detail`, text: e.detail}) : null,
  )
}

async function load(
  ctx: FeatureCtx,
  list: HTMLElement,
  more: HTMLButtonElement,
  status: HTMLElement,
  offset: number,
): Promise<void> {
  const hadFocus = document.activeElement === more
  more.disabled = true
  status.textContent = 'Loading…'
  const res = await ctx.get<ModLogRsp>(
    `${ModAuditLogEndpoint.List}?offset=${offset}`,
  )
  more.disabled = false
  if (!res.ok) {
    if (res.error.code === 'login_required') showLoginPrompt()
    status.textContent = res.error.error
    if (hadFocus) more.focus()
    return
  }
  const {entries, total, now} = res.data
  if (offset === 0) clear(list)
  for (const e of entries) list.append(item(e, now))
  const shown = list.childElementCount
  status.textContent =
    total === 0
      ? 'No moderator actions logged yet.'
      : `Showing ${shown} of ${total}.`
  more.hidden = entries.length === 0 || shown >= total
  more.onclick = () => void load(ctx, list, more, status, shown)
  // Disabling (or hiding) the focused button drops focus: put it back, or on the status line.
  if (hadFocus) (more.hidden ? status : more).focus()
}

function open(ctx: FeatureCtx): void {
  if (!ctx.state()?.username) {
    ctx.toast('Log in as a moderator to see the mod log.')
    showLoginPrompt()
    return
  }
  const list = h('ol', {
    class: `${C}-list`,
    attrs: {'aria-label': 'Moderator actions, newest first'},
  })
  const status = h('p', {
    class: `${C}-status muted`,
    attrs: {role: 'status', 'aria-live': 'polite', tabindex: '-1'},
  })
  const more = h('button', {
    class: `btn btn-ghost ${C}-more`,
    text: 'Show more',
    attrs: {type: 'button'},
  })
  more.hidden = true
  const body = h(
    'div',
    {class: C},
    h('p', {
      class: `${C}-intro muted`,
      text: 'Every action moderators take in Agora, kept for 30 days.',
    }),
    status,
    list,
    more,
  )
  ctx.openModal('Mod log', body, {wide: true})
  void load(ctx, list, more, status, 0)
}

registerHubItem({
  id: ID,
  icon: '📜',
  label: 'Mod log',
  category: 'mod',
  description: 'Mods: who did what, and when',
  visible: () => isMod,
  open,
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const x = ctx.extras<unknown>(ID)
    isMod = isModAuditLogExtras(x) && x.isMod
  },
})

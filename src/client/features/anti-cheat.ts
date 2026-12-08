// Feature "anti-cheat": mod-only review panel in the "✦ More" hub. Lists games the server flagged
// as suspicious (perfect board too fast, guess bursts) with their reasons and lets a moderator
// approve the game or ban the player from the leaderboard, and lift bans. Players never see
// anything from this feature. Server: src/server/features/anti-cheat.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  ANTI_CHEAT_ID,
  ANTI_CHEAT_NOTE_MAX,
  type AntiCheatActionRsp,
  type AntiCheatBanView,
  type AntiCheatDecideReq,
  type AntiCheatDecision,
  AntiCheatEndpoint,
  type AntiCheatFlagView,
  type AntiCheatPanelRsp,
  type AntiCheatUnbanReq,
  formatSeconds,
  isAntiCheatExtras,
} from '../../shared/features/anti-cheat.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = ANTI_CHEAT_ID
const C = 'f-anti-cheat'

let body: HTMLElement | null = null
let live: HTMLElement | null = null
let panel: AntiCheatPanelRsp | null = null
let busy = false
/** "<postDay>:<userId>" of the flag showing the inline ban confirmation. */
let confirmingBan: string | null = null
/** Pending-count override after actions (state extras refresh only on the next state load). */
let pendingOverride: number | null = null

const keyOf = (f: {postDay: number; userId: string}) =>
  `${f.postDay}:${f.userId}`

function when(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return 'unknown'
  try {
    return new Date(ms).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return new Date(ms).toISOString()
  }
}

function who(f: {username: string; userId: string}): string {
  return f.username ? `u/${f.username}` : f.userId
}

function announce(text: string): void {
  if (!live) return
  live.textContent = ''
  setTimeout(() => {
    if (live) live.textContent = text
  }, 60)
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in as a moderator to review flagged games.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('anti-cheat: showLoginPrompt failed', err)
  }
}

function pendingCount(ctx: FeatureCtx): number {
  if (pendingOverride !== null) return pendingOverride
  const x = ctx.extras<unknown>(ID)
  return isAntiCheatExtras(x) ? x.pending : 0
}

// ------------------------------------------------------------------ actions

async function load(ctx: FeatureCtx): Promise<void> {
  busy = true
  render(ctx)
  const rsp = await ctx.get<AntiCheatPanelRsp>(AntiCheatEndpoint.Panel)
  busy = false
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    renderError(rsp.error.error)
    return
  }
  panel = rsp.data
  pendingOverride = panel.pending.length
  render(ctx)
  announce(
    panel.pending.length === 0
      ? 'No games waiting for review.'
      : `${plural(panel.pending.length, 'game', 'games')} waiting for review.`,
  )
}

async function act(
  ctx: FeatureCtx,
  path: string,
  req: AntiCheatDecideReq | AntiCheatUnbanReq,
  done: string,
  focus?: string,
): Promise<void> {
  if (busy) return
  busy = true
  render(ctx)
  const rsp = await ctx.post<AntiCheatActionRsp>(path, req)
  busy = false
  confirmingBan = null
  if (!rsp.ok) {
    if (rsp.error.code === 'login_required') promptLogin(ctx)
    else ctx.toast(rsp.error.error)
    announce(rsp.error.error)
    if (rsp.error.code === 'not_found') {
      await load(ctx)
      return
    }
    render(ctx)
    return
  }
  panel = rsp.data.panel
  pendingOverride = panel.pending.length
  render(ctx, focus)
  ctx.toast(done)
  announce(done)
}

function decide(
  ctx: FeatureCtx,
  f: AntiCheatFlagView,
  action: AntiCheatDecision,
  noteInput: HTMLInputElement,
): void {
  const req: AntiCheatDecideReq = {
    postDay: f.postDay,
    userId: f.userId,
    action,
    note: noteInput.value.trim().slice(0, ANTI_CHEAT_NOTE_MAX),
  }
  const done =
    action === 'ban'
      ? `${who(f)} banned from the leaderboard.`
      : `${who(f)}’s game approved.`
  void act(ctx, AntiCheatEndpoint.Decide, req, done, `.${C}-heading`)
}

// ------------------------------------------------------------------ render

function busyAttrs(): Record<string, string> {
  return busy ? {'aria-disabled': 'true'} : {}
}

function reasonList(f: AntiCheatFlagView): HTMLElement {
  return h(
    'ul',
    {class: `${C}-reasons`, attrs: {'aria-label': 'Reasons'}},
    ...f.reasons.map(r =>
      h(
        'li',
        {class: `${C}-reason`},
        h('span', {
          class: `${C}-chip`,
          text: r.code === 'fast_finish' ? 'Too fast' : 'Guess burst',
        }),
        h('span', {text: ` ${r.detail}`}),
        h('span', {class: `muted ${C}-time`, text: ` · ${when(r.at)}`}),
      ),
    ),
  )
}

function stats(f: AntiCheatFlagView): HTMLElement {
  const parts = [
    `Day ${f.postDay}`,
    f.score === null ? 'no score' : `score ${f.score}`,
    `${plural(f.guesses, 'guess', 'guesses')}`,
    `time ${formatSeconds(f.elapsedMs)}`,
  ]
  return h('p', {class: `muted ${C}-stats`, text: parts.join(' · ')})
}

function flagCard(ctx: FeatureCtx, f: AntiCheatFlagView): HTMLElement {
  const k = keyOf(f)
  const noteId = `${C}-note-${k.replace(/[^a-z0-9]/gi, '-')}`
  const note = h('input', {
    class: `${C}-note`,
    attrs: {
      id: noteId,
      type: 'text',
      maxlength: String(ANTI_CHEAT_NOTE_MAX),
      placeholder: 'Note (optional, mods only)',
      autocomplete: 'off',
    },
  })
  const actions =
    confirmingBan === k
      ? h(
          'div',
          {
            class: `row ${C}-actions ${C}-confirm`,
            attrs: {role: 'group', 'aria-label': `Confirm ban of ${who(f)}`},
          },
          h('span', {
            class: `${C}-confirm-q`,
            text: `Ban ${who(f)} from the leaderboard?`,
          }),
          h('button', {
            class: `btn btn-primary ${C}-danger`,
            text: busy ? 'Banning…' : 'Ban',
            attrs: {
              type: 'button',
              'data-focus': `ban-yes-${k}`,
              ...busyAttrs(),
            },
            on: {click: () => !busy && decide(ctx, f, 'ban', note)},
          }),
          h('button', {
            class: 'btn btn-ghost',
            text: 'Cancel',
            attrs: {type: 'button', 'data-focus': `ban-${k}`, ...busyAttrs()},
            on: {
              click: () => {
                confirmingBan = null
                render(ctx, `[data-focus="ban-${k}"]`)
              },
            },
          }),
        )
      : h(
          'div',
          {class: `row ${C}-actions`},
          h('button', {
            class: 'btn btn-ghost',
            text: 'Approve',
            attrs: {
              type: 'button',
              'aria-label': `Approve ${who(f)}’s game on day ${f.postDay}`,
              ...busyAttrs(),
            },
            on: {click: () => !busy && decide(ctx, f, 'approve', note)},
          }),
          h('button', {
            class: `btn btn-ghost ${C}-danger-ghost`,
            text: 'Ban from leaderboard…',
            attrs: {
              type: 'button',
              'data-focus': `ban-${k}`,
              'aria-label': `Ban ${who(f)} from the leaderboard`,
              ...busyAttrs(),
            },
            on: {
              click: () => {
                if (busy) return
                confirmingBan = k
                render(ctx, `[data-focus="ban-yes-${k}"]`)
              },
            },
          }),
        )
  const item = h(
    'li',
    {class: `${C}-flag`, attrs: {'aria-label': `Flagged game of ${who(f)}`}},
    h(
      'div',
      {class: `${C}-flag-head`},
      h('strong', {class: `${C}-user`, text: who(f)}),
      f.banned
        ? h('span', {class: `${C}-chip ${C}-chip-ban`, text: 'Banned'})
        : null,
    ),
    reasonList(f),
    stats(f),
    h('label', {
      class: 'visually-hidden',
      text: 'Moderator note',
      attrs: {for: noteId},
    }),
    note,
    actions,
  )
  if (confirmingBan === k) {
    item.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        ev.stopPropagation()
        confirmingBan = null
        render(ctx, `[data-focus="ban-${k}"]`)
      }
    })
  }
  return item
}

function decidedRow(f: AntiCheatFlagView): HTMLElement {
  const verdict = f.status === 'banned' ? 'Banned' : 'Approved'
  return h(
    'li',
    {class: `${C}-decided`},
    h(
      'div',
      {class: `${C}-flag-head`},
      h('strong', {class: `${C}-user`, text: who(f)}),
      h('span', {
        class: `${C}-chip ${f.status === 'banned' ? `${C}-chip-ban` : `${C}-chip-ok`}`,
        text: verdict,
      }),
    ),
    h('p', {
      class: `muted ${C}-stats`,
      text: `Day ${f.postDay} · ${f.reasons.map(r => r.detail).join('; ')}`,
    }),
    h('p', {
      class: `muted ${C}-stats`,
      text: `${verdict} by u/${f.decidedBy ?? '?'} · ${when(f.decidedAt)}${f.note ? ` · “${f.note}”` : ''}`,
    }),
  )
}

function banRow(ctx: FeatureCtx, b: AntiCheatBanView): HTMLElement {
  return h(
    'li',
    {class: `${C}-ban`},
    h(
      'div',
      {class: `${C}-flag-head`},
      h('strong', {class: `${C}-user`, text: who(b)}),
      h('button', {
        class: 'btn btn-ghost',
        text: 'Lift ban',
        attrs: {
          type: 'button',
          'aria-label': `Lift the leaderboard ban on ${who(b)}`,
          ...busyAttrs(),
        },
        on: {
          click: () => {
            if (busy) return
            const req: AntiCheatUnbanReq = {userId: b.userId}
            void act(
              ctx,
              AntiCheatEndpoint.Unban,
              req,
              `Ban on ${who(b)} lifted.`,
              `.${C}-heading`,
            )
          },
        },
      }),
    ),
    h('p', {class: `muted ${C}-stats`, text: b.reason || 'No reason recorded'}),
    h('p', {
      class: `muted ${C}-stats`,
      text: `By u/${b.by} · ${when(b.at)} · ends ${when(b.until)}`,
    }),
  )
}

function section(
  title: string,
  empty: string,
  rows: HTMLElement[],
): HTMLElement {
  return h(
    'section',
    {class: `${C}-section`, attrs: {'aria-label': title}},
    h('h3', {class: `${C}-subtitle`, text: `${title} (${rows.length})`}),
    rows.length > 0
      ? h('ul', {class: `${C}-list`}, ...rows)
      : h('p', {class: 'muted', text: empty}),
  )
}

function renderError(message: string): void {
  if (!body) return
  clear(body)
  body.append(
    h('p', {class: `${C}-error`, text: message, attrs: {role: 'alert'}}),
  )
}

function render(ctx: FeatureCtx, focus?: string): void {
  if (!body) return
  clear(body)
  body.setAttribute('aria-busy', busy ? 'true' : 'false')
  const p = panel
  body.append(
    h('p', {
      class: `${C}-heading muted`,
      attrs: {tabindex: '-1'},
      text: p
        ? `Games are flagged when a perfect board is finished in under ${formatSeconds(p.thresholds.fastFinishMs)} or more than ${p.thresholds.maxGuessesPerSecond} guesses arrive in one second. Nothing happens to a player until you act.`
        : 'Loading flagged games…',
    }),
  )
  if (!p) return
  body.append(
    section(
      'Waiting for review',
      'No suspicious games right now.',
      p.pending.map(f => flagCard(ctx, f)),
    ),
    section(
      'Leaderboard bans',
      'Nobody is banned.',
      p.bans.map(b => banRow(ctx, b)),
    ),
    section('Recent decisions', 'No decisions yet.', p.decided.map(decidedRow)),
  )
  if (focus) {
    const el = body.querySelector<HTMLElement>(focus)
    el?.focus()
  }
}

function openPanel(ctx: FeatureCtx): void {
  if (ctx.state()?.username === null) {
    promptLogin(ctx)
    return
  }
  confirmingBan = null
  panel = null
  live = h('p', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  body = h('div', {class: C, attrs: {'aria-busy': 'true'}})
  const wrap = h('div', {class: `${C}-wrap`}, live, body)
  ctx.openModal('Flagged games', wrap, {
    wide: true,
    onClose: () => {
      body = null
      live = null
      confirmingBan = null
    },
  })
  void load(ctx)
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'mod',
  icon: '🚩',
  label: 'Flagged games',
  description: 'Review suspicious scores',
  visible: ctx => isAntiCheatExtras(ctx.extras<unknown>(ID)),
  badge: ctx => {
    const n = pendingCount(ctx)
    return n > 0 ? (n > 99 ? '99+' : String(n)) : null
  },
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  onState() {
    // Fresh state carries a fresh pending count.
    pendingOverride = null
  },
})

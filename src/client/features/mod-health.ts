// Feature "mod-health": mods-only, read-only hub panel with rollover health (current day, last
// rollover, rollover steps that failed or wait for a retry, next rollover, pause) and the most
// frequent client errors. Server: src/server/features/mod-health.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  isModHealthExtras,
  MOD_HEALTH_ID,
  ModHealthEndpoint,
  type ModHealthRsp,
} from '../../shared/features/mod-health.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = MOD_HEALTH_ID
const C = 'f-mod-health'

let isMod = false

const LEVEL_TEXT: Record<ModHealthRsp['level'], string> = {
  ok: 'All good',
  warn: 'Needs a look',
  error: 'Something is wrong',
}

function when(ms: number | null): string {
  if (ms === null) return 'Unknown'
  return new Date(ms).toLocaleString('en-US', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function relative(ms: number | null, now: number): string {
  if (ms === null) return ''
  const min = Math.round((ms - now) / 60_000)
  const abs = Math.abs(min)
  const span =
    abs < 60
      ? `${abs}m`
      : abs < 48 * 60
        ? `${Math.round(abs / 60)}h`
        : `${Math.round(abs / 1440)}d`
  return min >= 0 ? `in ${span}` : `${span} ago`
}

function row(label: string, value: string, extra = ''): HTMLElement {
  return h(
    'div',
    {class: `${C}-row`},
    h('dt', {class: 'muted', text: label}),
    h(
      'dd',
      {},
      value,
      extra ? h('span', {class: 'muted', text: ` ${extra}`}) : null,
    ),
  )
}

function render(body: HTMLElement, r: ModHealthRsp, ctx: FeatureCtx): void {
  clear(body)
  const badge = h(
    'p',
    {class: `${C}-level ${C}-level-${r.level}`, attrs: {role: 'status'}},
    h('span', {class: `${C}-dot`, attrs: {'aria-hidden': 'true'}}),
    LEVEL_TEXT[r.level],
  )
  const notes =
    r.notes.length > 0
      ? h('ul', {class: `${C}-notes`}, ...r.notes.map(n => h('li', {text: n})))
      : null
  const hooks = r.hooks
  const facts = h(
    'dl',
    {class: `${C}-facts`},
    row('Current day', r.currentDay > 0 ? `Day ${r.currentDay}` : 'Not set up'),
    row('Day opened', when(r.dayStartedAt), relative(r.dayStartedAt, r.now)),
    row(
      'Next rollover',
      when(r.nextRolloverAt),
      relative(r.nextRolloverAt, r.now),
    ),
    row(
      'Last rollover',
      r.lastRollover
        ? `Day ${r.lastRollover.fromDay} closed ${when(r.lastRollover.at)}`
        : 'None yet',
    ),
    row('Rollover running', r.rolloverRunning ? 'Yes' : 'No'),
    row('Today’s post', r.hasPost ? 'Posted' : 'Missing'),
    row('Pause', r.pause ? `Until ${when(r.pause.until)}` : 'Not paused'),
    row(
      'Rollover steps',
      hooks
        ? `${hooks.ok} of ${hooks.total} done for Day ${hooks.day}`
        : 'No record',
    ),
  )
  const stepList =
    hooks && (hooks.failed.length > 0 || hooks.pending.length > 0)
      ? h(
          'ul',
          {
            class: `${C}-steps`,
            attrs: {'aria-label': 'Unfinished rollover steps'},
          },
          ...hooks.failed.map(s =>
            h('li', {
              class: `${C}-failed`,
              text: `${s.id}: failed after ${s.tries} tries`,
            }),
          ),
          ...hooks.pending.map(s =>
            h('li', {
              text: `${s.id}: waiting (${s.tries} ${s.tries === 1 ? 'try' : 'tries'} so far)`,
            }),
          ),
        )
      : null
  const errs = h(
    'section',
    {class: `${C}-errors`, attrs: {'aria-label': 'Client errors'}},
    h('h3', {
      class: `${C}-h`,
      text: `Client errors: ${r.errors.today} today, ${r.errors.week} this week`,
    }),
    r.errors.top.length === 0
      ? h('p', {class: 'muted', text: 'No errors reported.'})
      : h(
          'ol',
          {class: `${C}-errlist`},
          ...r.errors.top.map(e =>
            h(
              'li',
              {},
              h('span', {class: `${C}-count`, text: `${e.count}×`}),
              h(
                'span',
                {class: `${C}-msg`},
                h('code', {text: e.message}),
                e.top
                  ? h('span', {class: `${C}-top muted`, text: e.top})
                  : null,
              ),
            ),
          ),
        ),
  )
  const refresh = h('button', {
    class: 'btn btn-ghost',
    text: 'Refresh',
    attrs: {type: 'button', 'data-focus': 'refresh'},
    on: {click: () => void load(ctx, body)},
  })
  body.append(badge, notes ?? '', facts, stepList ?? '', errs, refresh)
}

async function load(ctx: FeatureCtx, body: HTMLElement): Promise<void> {
  body.setAttribute('aria-busy', 'true')
  const res = await ctx.get<ModHealthRsp>(ModHealthEndpoint.Status)
  body.removeAttribute('aria-busy')
  // Refresh rebuilds the panel: keep focus inside it when it was there.
  const hadFocus = body.contains(document.activeElement)
  if (!res.ok) {
    if (res.error.code === 'login_required') showLoginPrompt()
    clear(body)
    const line = h('p', {
      class: 'muted',
      text: res.error.error,
      attrs: {role: 'status', tabindex: '-1'},
    })
    body.append(line)
    if (hadFocus) line.focus()
    return
  }
  render(body, res.data, ctx)
  if (hadFocus)
    body.querySelector<HTMLElement>('[data-focus="refresh"]')?.focus()
}

function open(ctx: FeatureCtx): void {
  if (!ctx.state()?.username) {
    ctx.toast('Log in as a moderator to see game health.')
    showLoginPrompt()
    return
  }
  const body = h(
    'div',
    {class: C},
    h('p', {class: 'muted', text: 'Loading…', attrs: {role: 'status'}}),
  )
  ctx.openModal('Game health', body, {wide: true})
  void load(ctx, body)
}

registerHubItem({
  id: ID,
  icon: '🩺',
  label: 'Game health',
  category: 'mod',
  description: 'Mods: rollover status and errors',
  visible: () => isMod,
  open,
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const x = ctx.extras<unknown>(ID)
    isMod = isModHealthExtras(x) && x.isMod
  },
})

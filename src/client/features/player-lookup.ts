// Feature "player-lookup": moderators look up a player's game record by username (games and
// scores, streak, tiles reported, anti-cheat flags, bans). Never shows answers. Opens from the
// "✦ More" hub. Server: src/server/features/player-lookup.ts.
import {
  isPlayerLookupExtras,
  LOOKUP_INPUT_MAX,
  type LookupBan,
  type LookupFlag,
  PlayerLookupEndpoint,
  type PlayerLookupRsp,
  parseLookupName,
} from '../../shared/features/player-lookup.ts'
import {plural} from '../../shared/util.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'player-lookup'
const C = 'f-player-lookup'

let isMod = false

function dateText(ms: number): string {
  try {
    return new Date(ms).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return new Date(ms).toISOString().slice(0, 10)
  }
}

function stat(label: string, value: string): HTMLElement {
  return h(
    'div',
    {class: `${C}-stat`},
    h('dt', {class: `${C}-stat-label`, text: label}),
    h('dd', {class: `${C}-stat-value`, text: value}),
  )
}

function banLine(kind: string, b: LookupBan | null): HTMLElement {
  if (!b) return h('li', {class: `${C}-ban is-none`, text: `${kind}: no`})
  const parts = [`${kind}: yes`]
  if (b.until > 0) parts.push(`until ${dateText(b.until)}`)
  if (b.by) parts.push(`by u/${b.by}`)
  return h(
    'li',
    {class: `${C}-ban is-active`},
    h('span', {text: parts.join(', ')}),
    b.reason
      ? h('span', {class: `${C}-note`, text: `Reason: ${b.reason}`})
      : null,
  )
}

const FLAG_STATUS: Record<LookupFlag['status'], string> = {
  pending: 'waiting for review',
  approved: 'approved',
  banned: 'banned',
}

function section(title: string, ...children: (Node | null)[]): HTMLElement {
  return h(
    'section',
    {class: `${C}-section`},
    h('h3', {class: `${C}-h`, text: title}),
    ...children,
  )
}

function renderRecord(out: HTMLElement, r: PlayerLookupRsp): void {
  clear(out)
  out.append(
    h('p', {class: `${C}-name`, text: `u/${r.username}`}),
    h(
      'dl',
      {class: `${C}-stats`},
      stat('Games', `${r.daysPlayed} of ${r.windowDays} days`),
      stat('Best score', r.bestScore === null ? 'none' : String(r.bestScore)),
      stat(
        'Streak',
        r.streak ? `${r.streak.current} (best ${r.streak.best})` : 'none',
      ),
      stat(
        'Reports filed',
        r.reports.tiles
          ? `${plural(r.reports.tiles, 'tile', 'tiles')} on ${plural(r.reports.boards, 'board', 'boards')}`
          : 'none',
      ),
    ),
    section(
      'Recent games',
      r.recent.length
        ? h(
            'ul',
            {class: `${C}-games`},
            ...r.recent.map(g =>
              h('li', {text: `Day ${g.postDay}: ${g.score} points`}),
            ),
          )
        : h('p', {class: 'muted', text: 'No finished games in this window.'}),
    ),
    section(
      'Anti-cheat flags',
      r.flags.length
        ? h(
            'ul',
            {class: `${C}-flags`},
            ...r.flags.map(f =>
              h(
                'li',
                {},
                h('span', {text: `Day ${f.postDay}, ${FLAG_STATUS[f.status]}`}),
                h('span', {class: `${C}-note`, text: f.reasons.join('. ')}),
              ),
            ),
          )
        : h('p', {class: 'muted', text: 'No flags.'}),
    ),
    section(
      'Bans',
      h(
        'ul',
        {class: `${C}-bans`},
        banLine('Banned from answering', r.answerBan),
        banLine('Hidden from leaderboards', r.leaderboardBan),
      ),
    ),
    h('p', {
      class: `muted ${C}-small`,
      text: `Covers the last ${r.windowDays} days. Answers are never shown.`,
    }),
  )
}

function openPanel(ctx: FeatureCtx): void {
  const input = h('input', {
    class: `ask-input ${C}-input`,
    attrs: {
      id: `${C}-input`,
      type: 'text',
      maxlength: String(LOOKUP_INPUT_MAX),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      placeholder: 'username',
    },
  })
  const submit = h('button', {
    class: 'btn btn-primary',
    text: 'Look up',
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
    h('label', {
      class: `${C}-label`,
      text: 'Reddit username',
      attrs: {for: `${C}-input`},
    }),
    h(
      'div',
      {class: `row ${C}-bar`},
      h('span', {
        class: `${C}-prefix`,
        text: 'u/',
        attrs: {'aria-hidden': 'true'},
      }),
      input,
      submit,
    ),
    error,
    out,
  )
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    if (busy) return
    const name = parseLookupName(input.value)
    if (!name) {
      error.textContent =
        'Type a Reddit username (3 to 20 letters, digits, _ or -).'
      input.focus()
      return
    }
    error.textContent = ''
    busy = true
    submit.disabled = true
    void ctx
      .get<PlayerLookupRsp>(
        `${PlayerLookupEndpoint.Lookup}?username=${encodeURIComponent(name)}`,
      )
      .then(rsp => {
        busy = false
        submit.disabled = false
        if (!rsp.ok) {
          clear(out)
          error.textContent = rsp.error.error
          return
        }
        renderRecord(out, rsp.data)
      })
  })
  ctx.openModal('Player lookup', form, {wide: true})
  setTimeout(() => input.focus(), 0)
}

registerHubItem({
  id: ID,
  icon: '🔎',
  label: 'Player lookup',
  category: 'mod',
  description: 'Game record by username',
  visible: () => isMod,
  open: ctx => openPanel(ctx),
})

registerFeature({
  id: ID,
  onState(_state, ctx) {
    const raw = ctx.extras<unknown>(ID)
    isMod = isPlayerLookupExtras(raw) && raw.isMod
  },
})

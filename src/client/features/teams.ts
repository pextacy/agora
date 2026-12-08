// Feature "teams": weekly Greek tribes. A header chip shows your tribe and its place this week;
// the hub panel ("✦ More" → Tribes) shows the weekly standings, each tribe's top contributors
// and last week's winner. Finishing a game adds your score to your tribe (toast + chip update).
// Server: src/server/features/teams.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  applyFinish,
  isTeamId,
  ordinal,
  TEAMS,
  type TeamContributor,
  type TeamId,
  type TeamStanding,
  TeamsEndpoint,
  type TeamsExtras,
  type TeamsFinishExtras,
  type TeamsLastWeek,
  type TeamsStandingsRsp,
  timeLeft,
} from '../../shared/features/teams.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = 'teams'

let ctxRef: FeatureCtx | null = null
let chip: HTMLButtonElement | null = null
let extras: TeamsExtras | null = null
/** Set when a finish just credited the tribe: the chip pulses once. */
let pulse = false

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to join a tribe.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('teams: showLoginPrompt failed', err)
  }
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US')

function plural(n: number, one: string, many: string): string {
  return `${fmt(n)} ${n === 1 ? one : many}`
}

function standingOf(x: TeamsExtras, team: TeamId): TeamStanding | undefined {
  return x.standings.find(s => s.team === team)
}

function winnersText(lw: TeamsLastWeek): string {
  if (lw.winners.length === 0)
    return `Last week (${lw.label}): no points scored.`
  const names = lw.winners.map(t => `${TEAMS[t].icon} ${TEAMS[t].name}`)
  const who =
    names.length === 1
      ? `${names[0]} won`
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} tied`
  return `Last week (${lw.label}): ${who} with ${plural(lw.points, 'point', 'points')}.`
}

// ------------------------------------------------------------------ header chip

function renderChip(): void {
  const ctx = ctxRef
  if (!chip || !ctx) return
  const x = extras
  if (!x) {
    chip.hidden = true
    return
  }
  clear(chip)
  chip.className = 'f-teams-chip'
  if (!x.you) {
    chip.classList.add('f-teams-chip-anon')
    chip.append(
      h('span', {text: '🏛️', attrs: {'aria-hidden': 'true'}}),
      h('span', {text: 'Tribes'}),
    )
    chip.setAttribute(
      'aria-label',
      'Weekly tribes: log in to join one. Open tribe standings.',
    )
  } else {
    const team = TEAMS[x.you.team]
    const st = standingOf(x, x.you.team)
    chip.classList.add(`f-teams-${team.id}`)
    if (pulse && !reduceMotion()) chip.classList.add('f-teams-pulse')
    chip.append(
      h('span', {text: team.icon, attrs: {'aria-hidden': 'true'}}),
      h('span', {class: 'f-teams-chip-name', text: team.name}),
      st && st.points > 0
        ? h('span', {class: 'f-teams-chip-rank', text: `· ${ordinal(st.rank)}`})
        : '',
    )
    const place =
      st && st.points > 0
        ? `, ${ordinal(st.rank)} with ${plural(st.points, 'point', 'points')}`
        : ''
    chip.setAttribute(
      'aria-label',
      `Your tribe this week: ${team.name} ${team.members}${place}. Open tribe standings.`,
    )
  }
  chip.title = 'Weekly tribes'
  chip.hidden = false
  pulse = false
}

// ------------------------------------------------------------------ panel

function yourCard(ctx: FeatureCtx, x: TeamsExtras, close: () => void) {
  if (!x.you) {
    return h(
      'div',
      {class: 'f-teams-you f-teams-you-anon stack'},
      h('p', {
        text: 'Every player joins one of four tribes each week. Log in to see yours and score for it.',
      }),
      h('button', {
        class: 'btn btn-primary',
        text: 'Log in to join',
        attrs: {type: 'button'},
        on: {
          click: () => {
            close()
            promptLogin(ctx)
          },
        },
      }),
    )
  }
  const team = TEAMS[x.you.team]
  const st = standingOf(x, x.you.team)
  return h(
    'div',
    {class: `f-teams-you f-teams-${team.id}`},
    h('span', {
      class: 'f-teams-emblem',
      text: team.icon,
      attrs: {'aria-hidden': 'true'},
    }),
    h(
      'div',
      {class: 'f-teams-you-text'},
      h('p', {
        class: 'f-teams-you-title',
        text: `You march with ${team.name}’s ${team.members} this week`,
      }),
      h('p', {class: 'f-teams-motto muted', text: team.motto}),
      h('p', {
        class: 'f-teams-you-stats',
        text:
          x.you.games > 0
            ? `You’ve added ${plural(x.you.points, 'point', 'points')} over ${plural(x.you.games, 'game', 'games')}${st ? ` · tribe is ${ordinal(st.rank)}` : ''}.`
            : 'Finish today’s game to score for your tribe.',
      }),
    ),
  )
}

function contributors(list: readonly TeamContributor[]): HTMLElement | null {
  if (list.length === 0) return null
  return h(
    'p',
    {class: 'f-teams-top muted'},
    `Top: ${list.map(c => `u/${c.username} (${fmt(c.points)})`).join(', ')}`,
  )
}

function bar(pct: number): HTMLElement {
  const fill = h('span', {class: 'f-teams-fill'})
  fill.style.width = `${pct}%`
  return h('div', {class: 'f-teams-bar', attrs: {'aria-hidden': 'true'}}, fill)
}

function standingsList(
  x: TeamsExtras,
  top: TeamsStandingsRsp['top'] | null,
): HTMLElement {
  const max = Math.max(1, ...x.standings.map(s => s.points))
  return h(
    'ol',
    {class: 'f-teams-list', attrs: {'aria-label': `Standings, ${x.label}`}},
    ...x.standings.map(s => {
      const team = TEAMS[s.team]
      const mine = x.you?.team === s.team
      const pct = Math.round((s.points / max) * 100)
      const speech = `${ordinal(s.rank)}: ${team.name} ${team.members}, ${plural(s.points, 'point', 'points')}, ${plural(s.players, 'player', 'players')}${mine ? ', your tribe' : ''}`
      return h(
        'li',
        {
          class: `f-teams-row f-teams-${s.team}${mine ? ' is-mine' : ''}`,
          attrs: {'aria-label': speech},
        },
        h(
          'div',
          {class: 'f-teams-row-head', attrs: {'aria-hidden': 'true'}},
          h('span', {class: 'f-teams-rank', text: ordinal(s.rank)}),
          h('span', {class: 'f-teams-icon', text: team.icon}),
          h('span', {class: 'f-teams-name', text: team.name}),
          mine ? h('span', {class: 'badge f-teams-mine', text: 'You'}) : null,
          h('span', {class: 'f-teams-points', text: fmt(s.points)}),
        ),
        bar(s.points > 0 ? Math.max(2, pct) : 0),
        h('p', {
          class: 'f-teams-players muted',
          attrs: {'aria-hidden': 'true'},
          text: plural(s.players, 'player', 'players'),
        }),
        top ? contributors(top[s.team] ?? []) : null,
      )
    }),
  )
}

function renderPanel(
  body: HTMLElement,
  ctx: FeatureCtx,
  x: TeamsExtras,
  top: TeamsStandingsRsp['top'] | null,
  close: () => void,
): void {
  clear(body)
  body.append(
    yourCard(ctx, x, close),
    h(
      'div',
      {class: 'f-teams-week'},
      h('h3', {class: 'f-teams-h', text: `This week · ${x.label}`}),
      h('span', {
        class: 'muted f-teams-ends',
        text: `Ends in ${timeLeft(x.endsAt - Date.now())}`,
      }),
    ),
    standingsList(x, top),
    x.lastWeek
      ? h(
          'p',
          {class: 'f-teams-last'},
          h('span', {text: '🏆 ', attrs: {'aria-hidden': 'true'}}),
          winnersText(x.lastWeek),
        )
      : '',
    h('p', {
      class: 'muted f-teams-note',
      text: 'Tribes are drawn at random every Monday (UTC). Your final score from each daily game counts once.',
    }),
  )
}

function isStandings(v: unknown): v is TeamsStandingsRsp {
  return isExtras(v) && !!(v as TeamsStandingsRsp).top
}

function openPanel(ctx: FeatureCtx): void {
  const body = h('div', {
    class: 'f-teams-panel stack',
    attrs: {'aria-live': 'polite', 'aria-busy': 'true'},
  })
  let closed = false
  const close = ctx.openModal('Tribes', body, {
    wide: true,
    onClose: () => {
      closed = true
    },
  })
  const doClose = () => {
    if (!closed) close()
  }
  if (extras) renderPanel(body, ctx, extras, null, doClose)
  else body.append(h('p', {class: 'muted', text: 'Loading standings…'}))

  const load = async () => {
    body.setAttribute('aria-busy', 'true')
    const rsp = await ctx.get<TeamsStandingsRsp>(TeamsEndpoint.Standings)
    if (closed) return
    body.setAttribute('aria-busy', 'false')
    if (!rsp.ok || !isStandings(rsp.data)) {
      if (extras) {
        ctx.toast(rsp.ok ? 'Couldn’t load contributors.' : rsp.error.error)
        return
      }
      clear(body)
      body.append(
        h('p', {
          class: 'muted',
          text: rsp.ok ? 'Couldn’t load standings.' : rsp.error.error,
        }),
        h('button', {
          class: 'btn btn-primary',
          text: 'Try again',
          attrs: {type: 'button'},
          on: {click: () => void load()},
        }),
      )
      return
    }
    extras = rsp.data
    renderChip()
    renderPanel(body, ctx, rsp.data, rsp.data.top, doClose)
  }
  void load()
}

// ------------------------------------------------------------------ finish

function isExtras(v: unknown): v is TeamsExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as TeamsExtras).week === 'string' &&
    Array.isArray((v as TeamsExtras).standings)
  )
}

function isFinish(v: unknown): v is TeamsFinishExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    isTeamId((v as TeamsFinishExtras).team) &&
    typeof (v as TeamsFinishExtras).added === 'number'
  )
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'community',
  icon: '🏛️',
  label: 'Tribes',
  description: 'Weekly team standings',
  open(ctx) {
    openPanel(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    chip = h('button', {
      class: 'f-teams-chip',
      attrs: {type: 'button'},
      on: {
        click: () => {
          if (ctxRef) openPanel(ctxRef)
        },
      },
    })
    chip.hidden = true
    ctx.slots.header.append(chip)
  },
  onState(state: StateRsp, ctx) {
    ctxRef = ctx
    const v = state.extras?.[ID]
    extras = isExtras(v) ? v : null
    renderChip()
  },
  onFinish(rsp, ctx) {
    const fin = rsp.extras?.[ID]
    if (!isFinish(fin)) return
    const team = TEAMS[fin.team]
    if (extras) extras = applyFinish(extras, fin)
    if (fin.added > 0) {
      pulse = true
      renderChip()
      ctx.toast(`${team.icon} +${fmt(fin.added)} for ${team.name}`)
      announce(
        `You added ${plural(fin.added, 'point', 'points')} to ${team.name}. Tribe total ${fmt(fin.teamPoints)}.`,
      )
    }
  },
})

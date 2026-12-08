// Feature "game-pause": a header banner tells players the game is on a break (and that streaks
// are safe); moderators get a hub panel to pause for 1-14 days or resume. Server:
// src/server/features/game-pause.ts.
import {showLoginPrompt} from '@devvit/web/client'
import {
  bannerText,
  formatUntil,
  GAME_PAUSE_ID,
  GamePauseEndpoint,
  type GamePauseExtras,
  type GamePauseRsp,
  isGamePauseExtras,
  PAUSE_DAY_CHOICES,
} from '../../shared/features/game-pause.ts'
import {clear, h} from '../dom.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = GAME_PAUSE_ID
const C = 'f-game-pause'

let extras: GamePauseExtras | null = null
let banner: HTMLElement | null = null

function renderBanner(): void {
  if (!banner) return
  const until = extras?.paused ? extras.until : null
  banner.hidden = until === null
  if (until === null) return
  clear(banner)
  banner.append(h('span', {class: `${C}-text`, text: bannerText(until)}))
}

async function act(
  ctx: FeatureCtx,
  path: string,
  body: unknown,
  panel: HTMLElement,
  done: (r: GamePauseRsp) => string,
): Promise<void> {
  const active = document.activeElement
  const focusKey =
    active instanceof HTMLElement && panel.contains(active)
      ? (active.getAttribute('data-focus') ?? 'state')
      : null
  for (const b of panel.querySelectorAll('button')) b.disabled = true
  const res = await ctx.post<GamePauseRsp>(path, body)
  for (const b of panel.querySelectorAll('button')) b.disabled = false
  if (!res.ok) {
    if (res.error.code === 'login_required') showLoginPrompt()
    ctx.toast(res.error.error)
    return
  }
  ctx.toast(done(res.data))
  await ctx.refresh()
  renderPanel(ctx, panel)
  if (focusKey) {
    const el =
      panel.querySelector<HTMLElement>(`[data-focus="${focusKey}"]`) ??
      panel.querySelector<HTMLElement>('[data-focus="state"]')
    el?.focus()
  }
}

function renderPanel(ctx: FeatureCtx, panel: HTMLElement): void {
  clear(panel)
  const paused = extras?.paused && extras.until !== null ? extras.until : null
  panel.append(
    h('p', {
      class: `${C}-state`,
      attrs: {role: 'status', tabindex: '-1', 'data-focus': 'state'},
      text:
        paused === null
          ? 'The game is running normally.'
          : `Paused until ${formatUntil(paused)}.`,
    }),
    h('p', {
      class: 'muted',
      text: 'While paused, today’s question and board stay open, no new day starts and streaks are safe. You can still end the day by hand.',
    }),
  )
  const select = h(
    'select',
    {class: `${C}-days`, attrs: {id: `${C}-days`}},
    ...PAUSE_DAY_CHOICES.map(n =>
      h('option', {
        text: `${n} ${n === 1 ? 'day' : 'days'}`,
        attrs: {value: String(n)},
      }),
    ),
  )
  const pauseBtn = h('button', {
    class: 'btn btn-primary',
    text: paused === null ? 'Pause' : 'Change pause',
    attrs: {type: 'button', 'data-focus': 'pause'},
    on: {
      click: () =>
        void act(
          ctx,
          GamePauseEndpoint.Pause,
          {days: Number(select.value)},
          panel,
          r => `Paused until ${formatUntil(r.until ?? r.closesAt)}.`,
        ),
    },
  })
  panel.append(
    h(
      'div',
      {class: `${C}-row`},
      h('label', {text: 'Pause for', attrs: {for: `${C}-days`}}),
      select,
      pauseBtn,
    ),
  )
  if (paused !== null) {
    panel.append(
      h('button', {
        class: 'btn btn-ghost',
        text: 'Resume now',
        attrs: {type: 'button', 'data-focus': 'resume'},
        on: {
          click: () =>
            void act(
              ctx,
              GamePauseEndpoint.Resume,
              {},
              panel,
              r => `Resumed. Today closes ${formatUntil(r.closesAt)}.`,
            ),
        },
      }),
    )
  }
}

function open(ctx: FeatureCtx): void {
  if (!ctx.state()?.username) {
    ctx.toast('Log in as a moderator to pause the game.')
    showLoginPrompt()
    return
  }
  const panel = h('div', {class: `${C}-panel`})
  renderPanel(ctx, panel)
  ctx.openModal('Pause the game', panel)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Pause game',
  category: 'mod',
  description: 'Mods: hold the day for a break',
  visible: () => extras?.isMod === true,
  badge: () => (extras?.paused ? 'On' : null),
  open,
})

registerFeature({
  id: ID,
  mount(ctx) {
    banner = h('div', {
      class: C,
      attrs: {role: 'status', 'aria-label': 'Game paused'},
    })
    banner.hidden = true
    ctx.slots.header.append(banner)
    renderBanner()
  },
  onState(_state, ctx) {
    const x = ctx.extras<unknown>(ID)
    extras = isGamePauseExtras(x) ? x : null
    renderBanner()
  },
})

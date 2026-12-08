// Achievements client: toolbar badge cabinet + unlock celebrations.
import {showLoginPrompt} from '@devvit/web/client'
import {
  type AchievementsExtras,
  BADGE_CATEGORY_LABEL,
  BADGES,
  type BadgeCategory,
  type BadgeDef,
  type BadgeUnlock,
  badgeDef,
  type CabinetBadge,
  type CabinetRsp,
  type SeenRsp,
} from '../../shared/features/achievements.ts'
import {clear, h, prefersReducedMotion, vibrate} from '../dom.ts'
import {getPrefs} from '../prefs.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

const ID = 'achievements'
const POP_MS = 3600
const CONFETTI = 14

let button: HTMLButtonElement | null = null
let countEl: HTMLSpanElement | null = null
let closeCabinet: (() => void) | null = null
/** Badge ids celebrated in this view (never celebrate twice even if the ack fails). */
const celebrated = new Set<string>()
const queue: BadgeUnlock[] = []
let popping = false
let popHost: HTMLElement | null = null
let lastExtras: AchievementsExtras | null = null

function reducedMotion(): boolean {
  const m = getPrefs().motion
  if (m === 'reduced') return true
  if (m === 'full') return false
  return prefersReducedMotion()
}

function dateOf(ms: number): string {
  if (!ms) return ''
  try {
    return new Date(ms).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })
  } catch {
    return ''
  }
}

// ------------------------------------------------------------------ toolbar

function updateButton(x: AchievementsExtras | null): void {
  if (!button || !countEl) return
  const fresh = x?.newly.filter(u => !celebrated.has(u.id)).length ?? 0
  const label =
    x?.loggedIn && x.earned > 0
      ? `Badges: ${x.earned} of ${x.total} earned`
      : 'Badges'
  button.setAttribute('aria-label', label)
  button.title = label
  countEl.textContent = x?.loggedIn && x.earned > 0 ? String(x.earned) : ''
  countEl.hidden = !(x?.loggedIn && x.earned > 0)
  button.classList.toggle('f-achievements-has-new', fresh > 0)
}

// ------------------------------------------------------------------ celebration

function ensurePopHost(): HTMLElement {
  if (popHost?.isConnected) return popHost
  popHost = h('div', {
    class: 'f-achievements-pop-host',
    attrs: {role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'},
  })
  document.body.append(popHost)
  return popHost
}

function celebrate(list: readonly BadgeUnlock[], ctx: FeatureCtx): void {
  const fresh = list.filter(u => !celebrated.has(u.id) && badgeDef(u.id))
  if (fresh.length === 0) return
  for (const u of fresh) celebrated.add(u.id)
  queue.push(...fresh)
  void ctx
    .post<SeenRsp>(`api/f/${ID}/seen`, {ids: fresh.map(u => u.id)})
    .catch(() => undefined)
  updateButton(lastExtras)
  if (!popping) void drain(ctx)
}

async function drain(ctx: FeatureCtx): Promise<void> {
  popping = true
  while (queue.length > 0) {
    const u = queue.shift()
    if (u) await showPop(u, ctx, queue.length)
  }
  popping = false
}

function showPop(
  u: BadgeUnlock,
  ctx: FeatureCtx,
  remaining: number,
): Promise<void> {
  const def = badgeDef(u.id)
  if (!def) return Promise.resolve()
  const host = ensurePopHost()
  clear(host)
  const reduced = reducedMotion()
  const burst = h('span', {
    class: 'f-achievements-burst',
    attrs: {'aria-hidden': 'true'},
  })
  if (!reduced) {
    for (let i = 0; i < CONFETTI; i++) {
      const bit = h('span', {class: 'f-achievements-bit'})
      bit.style.setProperty('--a', `${(360 / CONFETTI) * i}deg`)
      bit.style.setProperty('--d', `${36 + (i % 3) * 14}px`)
      bit.style.setProperty('--c', String(i % 4))
      burst.append(bit)
    }
  }
  const pop = h(
    'button',
    {
      class: `f-achievements-pop${reduced ? ' f-achievements-still' : ''}`,
      attrs: {
        type: 'button',
        'aria-label': `Badge unlocked: ${def.name}. ${def.description} Open badge cabinet.`,
      },
    },
    h(
      'span',
      {class: 'f-achievements-pop-icon', attrs: {'aria-hidden': 'true'}},
      burst,
      h('span', {class: 'f-achievements-pop-glyph', text: def.name.charAt(0)}),
    ),
    h(
      'span',
      {class: 'f-achievements-pop-text'},
      h('span', {class: 'f-achievements-pop-kicker', text: 'Badge unlocked'}),
      h('span', {class: 'f-achievements-pop-name', text: def.name}),
      h('span', {class: 'f-achievements-pop-desc', text: def.description}),
    ),
  )
  host.append(pop)
  if (getPrefs().haptics) vibrate([18, 40, 18])
  return new Promise(resolve => {
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      pop.classList.add('f-achievements-out')
      setTimeout(
        () => {
          pop.remove()
          resolve()
        },
        reduced ? 0 : 220,
      )
    }
    pop.addEventListener('click', () => {
      queue.length = 0
      finish()
      void openCabinet(ctx)
    })
    const timer = setTimeout(finish, remaining > 0 ? POP_MS - 800 : POP_MS)
  })
}

// ------------------------------------------------------------------ cabinet

function progressBar(value: number, goal: number, label: string): HTMLElement {
  const pct = Math.round((Math.min(value, goal) / goal) * 100)
  const fill = h('span', {class: 'f-achievements-progress-fill'})
  fill.style.width = `${pct}%`
  return h(
    'span',
    {
      class: 'f-achievements-progress',
      attrs: {
        role: 'progressbar',
        'aria-label': label,
        'aria-valuemin': '0',
        'aria-valuemax': String(goal),
        'aria-valuenow': String(Math.min(value, goal)),
      },
    },
    fill,
  )
}

function holdersLine(b: CabinetBadge, citizens: number): string {
  if (b.holders <= 0) return 'Nobody has earned this yet'
  const who = b.holders === 1 ? '1 player' : `${b.holders} players`
  if (citizens >= 10 && b.id !== 'first-steps') {
    const pct = Math.max(1, Math.round((b.holders / citizens) * 100))
    return `Earned by ${who} (${Math.min(100, pct)}%)`
  }
  return `Earned by ${who}`
}

function badgeCard(
  def: BadgeDef,
  b: CabinetBadge,
  citizens: number,
  isNew: boolean,
): HTMLElement {
  const earned = b.earned
  const bits: (HTMLElement | null)[] = []
  if (earned) {
    const when = dateOf(earned.at)
    bits.push(
      h('p', {class: 'f-achievements-desc', text: def.description}),
      h('p', {
        class: 'f-achievements-when',
        text: `Earned Day ${earned.day}${when ? ` · ${when}` : ''}`,
      }),
    )
  } else {
    bits.push(h('p', {class: 'f-achievements-desc', text: def.hint}))
    if (def.goal && b.progress !== null) {
      const unit =
        def.progress === 'streak'
          ? 'current streak'
          : def.progress === 'answers'
            ? 'answers'
            : 'games'
      bits.push(
        h(
          'div',
          {class: 'f-achievements-progress-row'},
          progressBar(b.progress, def.goal, `${def.name} progress`),
          h('span', {
            class: 'f-achievements-progress-text',
            text: `${b.progress}/${def.goal} ${unit}`,
          }),
        ),
      )
    }
  }
  bits.push(
    h('p', {class: 'f-achievements-holders', text: holdersLine(b, citizens)}),
  )
  return h(
    'li',
    {
      class: `f-achievements-badge ${earned ? 'f-achievements-earned' : 'f-achievements-locked'}${isNew ? ' f-achievements-new' : ''}`,
    },
    h(
      'span',
      {class: 'f-achievements-medal', attrs: {'aria-hidden': 'true'}},
      def.name.charAt(0),
    ),
    h(
      'div',
      {class: 'f-achievements-badge-body'},
      h(
        'h4',
        {class: 'f-achievements-name'},
        def.name,
        earned
          ? h('span', {class: 'visually-hidden', text: ' (earned)'})
          : h('span', {class: 'visually-hidden', text: ' (locked)'}),
        isNew ? h('span', {class: 'f-achievements-tag', text: 'New'}) : null,
      ),
      ...bits,
    ),
  )
}

type Filter = 'all' | 'earned' | 'locked'

function renderCabinet(
  body: HTMLElement,
  rsp: CabinetRsp,
  newIds: Set<string>,
): void {
  clear(body)
  const byId = new Map(rsp.badges.map(b => [b.id, b]))
  const earnedCount = rsp.badges.filter(b => b.earned).length
  const total = BADGES.length

  if (!rsp.loggedIn) {
    body.append(
      h(
        'div',
        {class: 'f-achievements-login'},
        h('p', {
          text: 'Log in to Reddit to earn badges and keep your cabinet.',
        }),
        h('button', {
          class: 'btn btn-primary',
          text: 'Log in',
          attrs: {type: 'button'},
          on: {click: () => showLoginPrompt()},
        }),
      ),
    )
  } else {
    const summary = h(
      'div',
      {class: 'f-achievements-summary'},
      h(
        'p',
        {class: 'f-achievements-score'},
        h('strong', {text: String(earnedCount)}),
        ` of ${total} badges earned`,
      ),
      progressBar(earnedCount, total, 'Badges earned'),
      h('p', {
        class: 'muted f-achievements-counts',
        text: `${rsp.counts.games} ${rsp.counts.games === 1 ? 'game' : 'games'} finished · ${rsp.counts.answers} ${rsp.counts.answers === 1 ? 'answer' : 'answers'} given · best streak ${rsp.counts.bestStreak}`,
      }),
    )
    body.append(summary)
    if (earnedCount === 0) {
      body.append(
        h('p', {
          class: 'f-achievements-empty',
          text: 'No badges yet. Finish today’s board to earn your first one: First Steps.',
        }),
      )
    }
  }

  let filter: Filter = 'all'
  const list = h('div', {class: 'f-achievements-groups'})
  const tabs: HTMLButtonElement[] = []
  const draw = (): void => {
    clear(list)
    const cats: BadgeCategory[] = ['play', 'skill', 'streak', 'community']
    let shown = 0
    for (const cat of cats) {
      const items = BADGES.filter(d => d.category === cat).filter(d => {
        const e = Boolean(byId.get(d.id)?.earned)
        return filter === 'all' || (filter === 'earned' ? e : !e)
      })
      if (items.length === 0) continue
      const ul = h('ul', {class: 'f-achievements-list'})
      for (const d of items) {
        const b = byId.get(d.id) ?? {
          id: d.id,
          earned: null,
          progress: null,
          holders: 0,
        }
        ul.append(badgeCard(d, b, rsp.citizens, newIds.has(d.id)))
        shown++
      }
      list.append(
        h(
          'section',
          {class: 'f-achievements-group'},
          h('h3', {class: 'card-sub', text: BADGE_CATEGORY_LABEL[cat]}),
          ul,
        ),
      )
    }
    if (shown === 0) {
      list.append(
        h('p', {
          class: 'muted f-achievements-empty',
          text:
            filter === 'earned'
              ? 'No badges earned yet.'
              : 'You have earned every badge.',
        }),
      )
    }
  }
  if (rsp.loggedIn) {
    const bar = h('div', {
      class: 'f-achievements-tabs',
      attrs: {role: 'group', 'aria-label': 'Show badges'},
    })
    for (const [f, label] of [
      ['all', 'All'],
      ['earned', 'Earned'],
      ['locked', 'Locked'],
    ] as const) {
      const t = h('button', {
        class: 'f-achievements-tab',
        text: label,
        attrs: {type: 'button', 'aria-pressed': String(f === filter)},
        on: {
          click: () => {
            filter = f
            for (const x of tabs)
              x.setAttribute('aria-pressed', String(x === t))
            draw()
          },
        },
      })
      tabs.push(t)
      bar.append(t)
    }
    body.append(bar)
  }
  draw()
  body.append(list)
  body.append(
    h('p', {
      class: 'muted f-achievements-foot',
      text: 'Badges are kept for 30 days after your last activity. Player counts are for this community.',
    }),
  )
}

async function openCabinet(ctx: FeatureCtx): Promise<void> {
  const body = h('div', {class: 'f-achievements-cabinet'})
  const loading = h(
    'div',
    {class: 'f-achievements-loading', attrs: {role: 'status'}},
    h('span', {class: 'spinner', attrs: {'aria-hidden': 'true'}}),
    h('span', {class: 'muted', text: 'Loading badges…'}),
  )
  body.append(loading)
  closeCabinet?.()
  closeCabinet = ctx.openModal('Badge cabinet', body, {
    wide: true,
    onClose: () => {
      closeCabinet = null
    },
  })
  const load = async (): Promise<void> => {
    clear(body)
    body.append(loading)
    const rsp = await ctx.get<CabinetRsp>(`api/f/${ID}/me`)
    if (!body.isConnected) return
    if (!rsp.ok) {
      clear(body)
      body.append(
        h(
          'div',
          {class: 'f-achievements-error', attrs: {role: 'alert'}},
          h('p', {text: rsp.error.error || 'Couldn’t load your badges.'}),
          h('button', {
            class: 'btn',
            text: 'Try again',
            attrs: {type: 'button'},
            on: {click: () => void load()},
          }),
        ),
      )
      return
    }
    const newIds = new Set<string>([
      ...rsp.data.newly.map(u => u.id),
      ...celebrated,
    ])
    // Only "New" for badges earned in this view or not yet acknowledged.
    for (const id of [...newIds]) {
      const b = rsp.data.badges.find(x => x.id === id)
      if (!b?.earned) newIds.delete(id)
    }
    renderCabinet(body, rsp.data, newIds)
    if (rsp.data.newly.length > 0) {
      for (const u of rsp.data.newly) celebrated.add(u.id)
      void ctx
        .post<SeenRsp>(`api/f/${ID}/seen`, {
          ids: rsp.data.newly.map(u => u.id),
        })
        .catch(() => undefined)
    }
    if (lastExtras?.loggedIn) {
      lastExtras = {
        ...lastExtras,
        earned: rsp.data.badges.filter(b => b.earned).length,
        newly: [],
      }
      updateButton(lastExtras)
    }
  }
  await load()
}

// ------------------------------------------------------------------ wiring

function ingest(x: unknown, ctx: FeatureCtx): void {
  const e = x as AchievementsExtras | undefined
  if (!e || typeof e !== 'object' || !Array.isArray(e.newly)) return
  lastExtras = e
  updateButton(e)
  if (e.loggedIn) celebrate(e.newly, ctx)
}

registerFeature({
  id: ID,
  mount(ctx) {
    button = toolbarButton('Badges', 'Badges', () => void openCabinet(ctx))
    button.classList.add('tool-btn-text', 'f-achievements-btn')
    countEl = h('span', {
      class: 'f-achievements-count',
      attrs: {'aria-hidden': 'true'},
    })
    countEl.hidden = true
    button.append(countEl)
    ctx.slots.toolbar.append(button)
  },
  onState(state, ctx) {
    ingest(state.extras?.[ID], ctx)
  },
  onGuess(rsp, ctx) {
    ingest(rsp.extras?.[ID], ctx)
  },
  onFinish(rsp, ctx) {
    ingest(rsp.extras?.[ID], ctx)
  },
  onAnswer(_rsp, ctx) {
    // Early Bird / Voice are awarded server-side when the answer is stored.
    void ctx.get<CabinetRsp>(`api/f/${ID}/me`).then(rsp => {
      if (!rsp.ok || !rsp.data.loggedIn) return
      lastExtras = {
        loggedIn: true,
        earned: rsp.data.badges.filter(b => b.earned).length,
        total: BADGES.length,
        newly: rsp.data.newly,
      }
      updateButton(lastExtras)
      // Let the core "Answer recorded" toast be read first.
      setTimeout(() => celebrate(rsp.data.newly, ctx), 1200)
    })
  },
})

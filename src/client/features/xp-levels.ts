// Feature "xp-levels": a small level card under the results (XP gained this game, its
// breakdown and a progress bar to the next level, with a level-up toast) and a "Ranks" hub panel
// with the full ladder Citizen -> Archon. XP is granted by the server only.
// Server: src/server/features/xp-levels.ts.
import {showLoginPrompt} from '@devvit/web/client'
import type {StateRsp} from '../../shared/api.ts'
import {
  LEVELS,
  type LevelProgress,
  levelFor,
  XP_BASE,
  XP_PER_STREAK_DAY,
  XP_PERFECT_BONUS,
  XP_SCORE_DIVISOR,
  XP_STREAK_DAYS_CAP,
  type XpAward,
  type XpFinishExtras,
  XpLevelsEndpoint,
  type XpProfile,
  type XpProfileRsp,
  type XpStateExtras,
} from '../../shared/features/xp-levels.ts'
import {announce, clear, h} from '../dom.ts'
import {reduceMotion} from '../prefs.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut, registerFeature} from './registry.ts'

const ID = 'xp-levels'

let root: HTMLElement | null = null
let data: XpStateExtras | null = null
/** Post day `data.today` belongs to. */
let dataDay: number | null = null
/** Award just received on this view: animate the bar once. */
let fresh: XpAward | null = null

function fmt(n: number): string {
  return n.toLocaleString('en-US')
}

function promptLogin(ctx: FeatureCtx): void {
  ctx.toast('Log in to earn XP and climb the ranks.')
  try {
    showLoginPrompt()
  } catch (err) {
    console.error('xp-levels: showLoginPrompt failed', err)
  }
}

// ------------------------------------------------------------------ validation

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

function isProfile(v: unknown): v is XpProfile {
  const p = v as XpProfile | null
  return (
    !!p &&
    typeof p === 'object' &&
    !!p.progress &&
    isNum(p.progress.xp) &&
    isNum(p.progress.level) &&
    isNum(p.games)
  )
}

function isAward(v: unknown): v is XpAward {
  const a = v as XpAward | null
  return (
    !!a &&
    typeof a === 'object' &&
    isNum(a.gained) &&
    isNum(a.after) &&
    isNum(a.before) &&
    !!a.parts &&
    typeof a.parts === 'object'
  )
}

function isStateExtras(v: unknown): v is XpStateExtras {
  const x = v as XpStateExtras | null
  return (
    !!x &&
    typeof x === 'object' &&
    isProfile(x.profile) &&
    (x.today === null || isAward(x.today))
  )
}

function isFinishExtras(v: unknown): v is XpFinishExtras {
  const x = v as XpFinishExtras | null
  return (
    !!x && typeof x === 'object' && isAward(x.award) && isProfile(x.profile)
  )
}

/**
 * State extras in either shape: the core merges GuessRsp extras into state.extras after a
 * guess, so after a finish this feature's slot holds the finish payload.
 */
function fromExtras(v: unknown): XpStateExtras | null {
  if (isStateExtras(v)) return v
  if (isFinishExtras(v)) return {profile: v.profile, today: v.award}
  return null
}

// ------------------------------------------------------------------ pieces

function progressBar(p: LevelProgress, fromPct: number | null): HTMLElement {
  const fill = h('span', {class: 'f-xp-levels-fill'})
  const target = `${p.pct}%`
  if (fromPct !== null && !reduceMotion()) {
    fill.style.width = `${Math.max(0, Math.min(100, fromPct))}%`
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        fill.style.width = target
      })
    })
  } else {
    fill.style.width = target
  }
  const label =
    p.nextName === null
      ? `${p.name}, top rank reached`
      : `Progress to ${p.nextName}`
  return h(
    'span',
    {
      class: 'f-xp-levels-bar',
      attrs: {
        role: 'progressbar',
        'aria-label': label,
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(p.pct),
        'aria-valuetext':
          p.nextName === null
            ? `${fmt(p.xp)} XP, top rank`
            : `${fmt(p.xp)} XP, ${fmt(p.toNext)} to ${p.nextName}`,
      },
    },
    fill,
  )
}

function nextLine(p: LevelProgress): string {
  return p.nextName === null
    ? `${fmt(p.xp)} XP · the highest rank in the agora`
    : `${fmt(p.xp)} XP · ${fmt(p.toNext)} to ${p.nextName}`
}

function breakdown(a: XpAward): HTMLElement {
  const rows: [string, number][] = [
    ['Finished', a.parts.base],
    ['Score', a.parts.score],
    ['Streak', a.parts.streak],
    ['Perfect board', a.parts.perfect],
  ]
  return h(
    'ul',
    {class: 'f-xp-levels-parts', attrs: {'aria-label': 'XP breakdown'}},
    ...rows
      .filter(([, n]) => n > 0)
      .map(([label, n]) =>
        h(
          'li',
          {class: 'f-xp-levels-part'},
          h('span', {class: 'muted', text: label}),
          h('span', {class: 'f-xp-levels-num', text: `+${fmt(n)}`}),
        ),
      ),
  )
}

function rankTitle(p: LevelProgress): HTMLElement {
  return h(
    'p',
    {class: 'f-xp-levels-rank'},
    h('span', {
      class: 'f-xp-levels-icon',
      text: p.icon,
      attrs: {'aria-hidden': 'true'},
    }),
    h('span', {class: 'f-xp-levels-name', text: p.name}),
    h('span', {class: 'f-xp-levels-lvl muted', text: `Level ${p.level}`}),
  )
}

// ------------------------------------------------------------------ results card

function renderCard(ctx: FeatureCtx): void {
  if (!root) return
  const s: StateRsp | null = ctx.state()
  clear(root)
  const over = !!s?.guess && s.guess.status !== 'playing'
  root.classList.remove('f-xp-levels-up')
  if (!s || !over) {
    root.hidden = true
    return
  }
  if (loggedOut(ctx)) {
    root.append(
      h('h2', {class: 'card-title', text: 'Climb the ranks'}),
      h('p', {
        class: 'muted f-xp-levels-help',
        text: 'Every finished game earns XP, from Citizen all the way to Archon.',
      }),
      h('button', {
        class: 'btn btn-primary f-xp-levels-btn',
        text: 'Log in to earn XP',
        attrs: {type: 'button'},
        on: {click: () => promptLogin(ctx)},
      }),
    )
    root.hidden = false
    return
  }
  const x = data
  if (!x) {
    root.hidden = true
    return
  }
  const p = x.profile.progress
  const award = dataDay === s.day ? x.today : null
  const justNow =
    fresh && award && fresh.postDay === award.postDay ? fresh : null
  const fromPct = justNow
    ? justNow.leveledUp
      ? 0
      : levelFor(justNow.before).pct
    : null
  const head = h(
    'div',
    {class: 'f-xp-levels-head'},
    rankTitle(p),
    award
      ? h('span', {
          class: 'badge f-xp-levels-gain',
          text: `+${fmt(award.gained)} XP`,
          attrs: {title: 'XP earned on this board'},
        })
      : null,
  )
  const parts: (HTMLElement | null)[] = [
    head,
    progressBar(p, fromPct),
    h('p', {class: 'muted f-xp-levels-next', text: nextLine(p)}),
    award ? breakdown(award) : null,
    award?.leveledUp
      ? h('p', {
          class: 'f-xp-levels-promo',
          text: `Promoted to ${p.icon} ${p.name}.`,
        })
      : null,
    h('button', {
      class: 'btn btn-ghost f-xp-levels-btn',
      text: 'See the ranks',
      attrs: {type: 'button', 'aria-haspopup': 'dialog'},
      on: {click: () => void openLadder(ctx)},
    }),
  ]
  root.append(...parts.filter((x): x is HTMLElement => x !== null))
  if (justNow?.leveledUp && !reduceMotion()) {
    root.classList.add('f-xp-levels-up')
  }
  root.hidden = false
}

// ------------------------------------------------------------------ ladder panel

function ladder(current: LevelProgress | null): HTMLElement {
  return h(
    'ol',
    {class: 'f-xp-levels-ladder', attrs: {'aria-label': 'Ranks of the agora'}},
    ...LEVELS.map(def => {
      const reached = current !== null && current.level >= def.level
      const here = current !== null && current.level === def.level
      const cls = `f-xp-levels-step${reached ? ' is-reached' : ''}${here ? ' is-current' : ''}`
      return h(
        'li',
        {
          class: cls,
          attrs: here ? {'aria-current': 'step'} : {},
        },
        h('span', {
          class: 'f-xp-levels-icon',
          text: def.icon,
          attrs: {'aria-hidden': 'true'},
        }),
        h(
          'span',
          {class: 'f-xp-levels-step-text'},
          h('span', {
            class: 'f-xp-levels-name',
            text: `${def.level}. ${def.name}`,
          }),
          h('span', {class: 'muted f-xp-levels-blurb', text: def.blurb}),
        ),
        h('span', {
          class: 'f-xp-levels-num',
          text: def.min === 0 ? 'Start' : `${fmt(def.min)} XP`,
        }),
        here
          ? h('span', {class: 'f-xp-levels-sr', text: '(you are here)'})
          : null,
      )
    }),
  )
}

function howTo(): HTMLElement {
  return h(
    'div',
    {class: 'f-xp-levels-how stack'},
    h('h3', {class: 'f-xp-levels-sub', text: 'How to earn XP'}),
    h(
      'ul',
      {class: 'f-xp-levels-rules'},
      h('li', {text: `+${XP_BASE} for every finished board`}),
      h('li', {
        text: `+1 for every ${XP_SCORE_DIVISOR} points of your final score`,
      }),
      h('li', {
        text: `+${XP_PER_STREAK_DAY} per streak day (up to ${XP_STREAK_DAYS_CAP} days)`,
      }),
      h('li', {text: `+${XP_PERFECT_BONUS} for finding every answer`}),
    ),
    h('p', {
      class: 'muted f-xp-levels-help',
      text: 'Each board pays out once. XP fades after 30 days without playing.',
    }),
  )
}

function summary(x: XpProfile): HTMLElement {
  const p = x.progress
  return h(
    'div',
    {class: 'f-xp-levels-summary stack'},
    rankTitle(p),
    progressBar(p, null),
    h('p', {class: 'muted f-xp-levels-next', text: nextLine(p)}),
    h(
      'dl',
      {class: 'f-xp-levels-stats'},
      h('dt', {text: 'Games'}),
      h('dd', {text: fmt(x.games)}),
      h('dt', {text: 'Perfect boards'}),
      h('dd', {text: fmt(x.perfect)}),
      h('dt', {text: 'Best game'}),
      h('dd', {text: `${fmt(x.best)} XP`}),
    ),
  )
}

let opening = false

async function openLadder(ctx: FeatureCtx): Promise<void> {
  if (opening) return
  if (loggedOut(ctx)) {
    promptLogin(ctx)
    ctx.openModal(
      'Ranks',
      h(
        'div',
        {class: 'f-xp-levels-panel stack'},
        h('p', {
          class: 'muted f-xp-levels-help',
          text: 'Log in and finish boards to climb the ranks.',
        }),
        ladder(null),
        howTo(),
      ),
      {wide: true},
    )
    return
  }
  opening = true
  let profile = data?.profile ?? null
  try {
    const rsp = await ctx.get<XpProfileRsp>(XpLevelsEndpoint.Profile)
    if (rsp.ok && isProfile(rsp.data.profile)) {
      profile = rsp.data.profile
      const day = ctx.state()?.day ?? null
      data = {
        profile,
        today: isAward(rsp.data.today) ? rsp.data.today : null,
      }
      dataDay = day
      renderCard(ctx)
    } else if (!rsp.ok) {
      if (rsp.error.code === 'login_required') {
        promptLogin(ctx)
        return
      }
      if (!profile) {
        ctx.toast(rsp.error.error)
        return
      }
    }
  } finally {
    opening = false
  }
  const p = profile ?? null
  ctx.openModal(
    'Ranks',
    h(
      'div',
      {class: 'f-xp-levels-panel stack'},
      p ? summary(p) : null,
      ladder(p ? p.progress : null),
      howTo(),
    ),
    {wide: true},
  )
}

// ------------------------------------------------------------------ registration

registerHubItem({
  id: ID,
  category: 'progress',
  icon: '🏛️',
  label: 'Ranks',
  description: 'Your XP and the ladder to Archon',
  badge(ctx) {
    if (loggedOut(ctx)) return null
    const p = data?.profile.progress
    return p ? `Lv ${p.level}` : null
  },
  open(ctx) {
    void openLadder(ctx)
  },
})

registerFeature({
  id: ID,
  mount(ctx) {
    root = h('section', {
      class: 'card stack f-xp-levels',
      attrs: {'aria-label': 'Your rank and XP'},
    })
    root.hidden = true
    ctx.slots.resultsExtra.append(root)
  },
  onState(state, ctx) {
    data = fromExtras(ctx.extras<unknown>(ID))
    dataDay = data ? (data.today?.postDay ?? state.day) : null
    renderCard(ctx)
    fresh = null
  },
  onGuess(_rsp, ctx) {
    renderCard(ctx)
  },
  onFinish(rsp, ctx) {
    const v = rsp.extras?.[ID]
    if (!isFinishExtras(v)) {
      renderCard(ctx)
      return
    }
    data = {profile: v.profile, today: v.award}
    dataDay = v.award.postDay
    fresh = v.award
    renderCard(ctx)
    const p = v.profile.progress
    if (v.award.leveledUp) {
      ctx.toast(`${p.icon} Level up. You are now ${article(p.name)} ${p.name}.`)
      announce(
        `Level up. You reached level ${p.level}, ${p.name}, with ${fmt(p.xp)} XP.`,
      )
    } else {
      announce(`You earned ${fmt(v.award.gained)} XP. ${nextLine(p)}.`)
    }
  },
})

function article(word: string): string {
  return /^[aeiou]/i.test(word) ? 'an' : 'a'
}

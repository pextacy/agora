// Feature "help": how-to-play modal (toolbar "?"), first-visit coach-mark walkthrough and
// keyboard shortcuts (`/` focus guess input, `?` open help, Esc closes dialogs).
import type {StateRsp} from '../../shared/api.ts'
import {h} from '../dom.ts'
import {getPrefs} from '../prefs.ts'
import {startTour, tourActive} from './help-tour.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

const ID = 'help'
/** Other features may open the rules with document.dispatchEvent(new Event('agora:help-open')). */
const OPEN_EVENT = 'agora:help-open'

let ctxRef: FeatureCtx | null = null
let closeHelp: (() => void) | null = null

type MiniTile = {
  rank: number
  label?: string
  share?: number
  kind: 'hidden' | 'found' | 'missed'
}

function miniTile(t: MiniTile): HTMLElement {
  const text =
    t.kind === 'hidden'
      ? `Rank ${t.rank}: hidden`
      : `Rank ${t.rank}: ${t.label}, ${t.share}% (${t.kind === 'found' ? 'found' : 'not found'})`
  return h(
    'li',
    {class: `f-help-tile is-${t.kind}`, attrs: {'aria-label': text}},
    h('span', {class: 'f-help-tile-rank', text: String(t.rank)}),
    h('span', {
      class: 'f-help-tile-label',
      text: t.kind === 'hidden' ? '?' : (t.label ?? ''),
    }),
    t.kind === 'hidden'
      ? null
      : h('span', {class: 'f-help-tile-share', text: `${t.share}%`}),
  )
}

function miniBoard(tiles: MiniTile[], label: string): HTMLElement {
  return h(
    'ul',
    {class: 'f-help-board', attrs: {'aria-label': label}},
    ...tiles.map(miniTile),
  )
}

function strikesRow(max: number, used: number): HTMLElement {
  const marks: HTMLElement[] = []
  for (let i = 0; i < max; i++) {
    marks.push(
      h('span', {
        class: i < used ? 'strike is-used' : 'strike',
        attrs: {'aria-hidden': 'true'},
      }),
    )
  }
  return h(
    'div',
    {
      class: 'strikes',
      attrs: {
        role: 'img',
        'aria-label': `Example: ${used} of ${max} strikes used`,
      },
    },
    ...marks,
  )
}

function section(
  num: string,
  title: string,
  ...children: (Node | string | null)[]
): HTMLElement {
  return h(
    'section',
    {class: 'f-help-section'},
    h(
      'h3',
      {class: 'f-help-h'},
      h('span', {
        class: 'f-help-num',
        text: num,
        attrs: {'aria-hidden': 'true'},
      }),
      title,
    ),
    ...children,
  )
}

function p(text: string, cls = ''): HTMLElement {
  return h('p', {class: `f-help-p ${cls}`.trim(), text})
}

function kbd(key: string): HTMLElement {
  return h('kbd', {class: 'f-help-kbd', text: key})
}

function shortcutsTable(): HTMLElement {
  const rows: [HTMLElement[], string][] = [
    [
      [kbd('/')],
      'Jump to the guess box (or the answer box when there is no board)',
    ],
    [[kbd('h')], 'Open this help'],
    [[kbd('?')], 'Show every keyboard shortcut'],
    [[kbd('Esc')], 'Close a dialog or the walkthrough'],
    [[kbd('←'), kbd('→')], 'Previous / next step in the walkthrough'],
    [[kbd('Enter')], 'Submit a guess or answer'],
  ]
  return h(
    'table',
    {class: 'f-help-keys'},
    h('caption', {class: 'visually-hidden', text: 'Keyboard shortcuts'}),
    h(
      'tbody',
      {},
      ...rows.map(([keys, what]) =>
        h(
          'tr',
          {},
          h('th', {attrs: {scope: 'row'}}, ...keys),
          h('td', {text: what}),
        ),
      ),
    ),
  )
}

function buildHelp(state: StateRsp | null, onTour: () => void): HTMLElement {
  const g = state?.guess ?? null
  const strikes = g?.strikesMax ?? 3
  const size = g?.tiles.length ?? 8
  const cb = getPrefs().colorblind
  const hit = cb ? '🟦' : '🟩'
  const miss = cb ? '🟧' : '🟥'
  const sub = state?.subreddit ? `r/${state.subreddit}` : 'this community'

  const ask = section(
    '1',
    'Ask today',
    p(
      `Every day ${sub} answers one question in a word or two: one answer per person, up to 30 characters. You can change your mind and withdraw it until the day closes.`,
    ),
    h(
      'div',
      {
        class: 'f-help-group',
        attrs: {'aria-label': 'Example of answers being grouped'},
      },
      h(
        'div',
        {class: 'f-help-chips'},
        h('span', {class: 'f-help-chip', text: 'car keys'}),
        h('span', {class: 'f-help-chip', text: 'my keys'}),
        h('span', {class: 'f-help-chip', text: 'KEYS'}),
      ),
      h('span', {
        class: 'f-help-arrow',
        text: '→',
        attrs: {'aria-hidden': 'true'},
      }),
      h('span', {class: 'f-help-chip is-group', text: 'Keys'}),
    ),
    p(
      'Similar answers are grouped together. At the daily rollover the most popular groups become tomorrow’s board.',
      'muted',
    ),
  )

  const guess = section(
    '2',
    'Guess tomorrow',
    p(
      `The next day, guess the top ${size} answers. A hit flips its plaque and adds its share of the vote to your score, so finding everything scores up to 100 (more in hard mode).`,
    ),
    h('p', {
      class: 'f-help-example muted',
      text: 'Example · “Name something you always lose”',
    }),
    miniBoard(
      [
        {rank: 1, label: 'Keys', share: 34, kind: 'found'},
        {rank: 2, label: 'Phone', share: 21, kind: 'found'},
        {rank: 3, kind: 'hidden'},
        {rank: 4, label: 'Socks', share: 9, kind: 'missed'},
      ],
      'Example board',
    ),
    h(
      'ul',
      {class: 'f-help-legend'},
      h(
        'li',
        {},
        h('span', {
          class: 'f-help-sw is-found',
          attrs: {'aria-hidden': 'true'},
        }),
        'Found by you',
      ),
      h(
        'li',
        {},
        h('span', {
          class: 'f-help-sw is-hidden',
          attrs: {'aria-hidden': 'true'},
        }),
        'Still hidden',
      ),
      h(
        'li',
        {},
        h('span', {
          class: 'f-help-sw is-missed',
          attrs: {'aria-hidden': 'true'},
        }),
        'Revealed at the end',
      ),
    ),
  )

  const strikeSec = section(
    '3',
    `${strikes} strikes`,
    h('div', {class: 'row f-help-strikes'}, strikesRow(strikes, 1)),
    p(
      `Each wrong guess breaks an ostrakon. Break all ${strikes} and the game ends: the remaining plaques are revealed. Find every plaque first and you win. Repeated or unreadable guesses never cost a strike.`,
    ),
  )

  const share = section(
    '4',
    'Share without spoilers',
    h('p', {
      class: 'f-help-emoji',
      text: `${hit}${miss}${hit}${hit}${miss}${hit}`,
      attrs: {
        'aria-label': 'Example share grid: hit, miss, hit, hit, miss, hit',
      },
    }),
    p(
      `When you finish, share your result: each ${hit} is a hit and each ${miss} a miss, in the order you guessed. No answers given away.`,
    ),
  )

  const seeded = section(
    '5',
    'Seeded boards',
    h('span', {class: 'badge badge-seeded', text: 'Seeded board'}),
    p(
      'If too few people answered the day before, the board is built from pre-written seed answers instead. Seeded boards are always labelled like this.',
    ),
  )

  const streak = section(
    '6',
    'Streaks',
    h('span', {class: 'badge', text: '5-day streak'}),
    p(
      'Finish the board on the day’s newest post to grow your streak. Skip a day and it starts over. Older posts can still be played, but they don’t count toward your streak.',
    ),
  )

  const keys = section('7', 'Keyboard shortcuts', shortcutsTable())

  const actions = h(
    'div',
    {class: 'f-help-actions'},
    h('button', {
      class: 'btn btn-primary',
      text: 'Show me around',
      attrs: {type: 'button'},
      on: {click: onTour},
    }),
  )

  return h(
    'div',
    {class: 'f-help stack'},
    p(
      'Agora is the daily vote of the square: answer today’s question, then come back tomorrow to guess what everyone else said.',
      'f-help-lede',
    ),
    ask,
    guess,
    strikeSec,
    share,
    seeded,
    streak,
    keys,
    actions,
  )
}

function openHelp(): void {
  const ctx = ctxRef
  if (!ctx || tourActive()) return
  const content = buildHelp(ctx.state(), () => {
    closeHelp?.()
    void startTour(ctx.state())
  })
  closeHelp = ctx.openModal('How to play', content, {
    onClose: () => {
      closeHelp = null
    },
  })
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function focusInput(): boolean {
  const input =
    document.querySelector<HTMLInputElement>('#guess-input:not(:disabled)') ??
    document.querySelector<HTMLInputElement>('#ask .ask-input:not(:disabled)')
  if (!input) return false
  input.scrollIntoView({block: 'center'})
  input.focus()
  return true
}

function onShortcut(ev: KeyboardEvent): void {
  if (ev.defaultPrevented || ev.ctrlKey || ev.metaKey || ev.altKey) return
  if (isTyping(ev.target) || tourActive()) return
  if (document.body.classList.contains('modal-open')) return
  if (ev.key === '/') {
    if (focusInput()) ev.preventDefault()
  } else if (ev.key === '?') {
    ev.preventDefault()
    openHelp()
  }
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    const btn = toolbarButton('?', 'How to play', openHelp)
    btn.classList.add('f-help-btn')
    btn.setAttribute('aria-keyshortcuts', 'H')
    ctx.slots.toolbar.append(btn)
    document.addEventListener('keydown', onShortcut)
    document.addEventListener(OPEN_EVENT, openHelp)
  },
})

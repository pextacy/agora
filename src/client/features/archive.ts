// Feature "archive": toolbar 📜 button opening the archive of past boards (newest first,
// 10 per page) and practice mode, which replays a past board inside the modal with no
// streak or leaderboard effects. Server: src/server/features/archive.ts.
import {navigateTo} from '@devvit/web/client'
import type {GuessView, TileView} from '../../shared/api.ts'
import {
  type ArchiveDay,
  ArchiveEndpoint,
  type ArchiveListRsp,
  type PracticeReq,
  type PracticeRsp,
  type PracticeState,
} from '../../shared/features/archive.ts'
import {pluralLocale} from '../../shared/util.ts'
import {announce, clear, h, vibrate} from '../dom.ts'
import {getPrefs, loadLocal, saveLocal} from '../prefs.ts'
import {type FeatureCtx, registerFeature, toolbarButton} from './registry.ts'

const ID = 'archive'
const GUESS_MAX = 40
/** Local practice saves kept (per device), oldest dropped first. */
const SAVES_MAX = 30
const SAVES_KEY = 'archive:practice:v1'

type Save = {
  state: PracticeState
  /** 'playing' | 'won' | 'lost' of the practice game. */
  outcome: GuessView['status']
  score: number
  at: number
}
type Saves = Record<string, Save>

type ListModel = {
  days: ArchiveDay[]
  nextBefore: number | null
  signedIn: boolean
  loading: boolean
  error: string | null
  /** Error while loading an older page (the loaded days stay visible). */
  moreError: string | null
}

type PracticeModel = {
  entry: ArchiveDay
  rsp: PracticeRsp | null
  loading: boolean
  error: string | null
  busy: boolean
  confirmReveal: boolean
  /** Visible tile index just found, flipped once. */
  fresh: number | null
  /** Short feedback for the last guess. */
  feedback: string | null
  /** Text in the guess input, kept across re-renders. */
  draft: string
}

let ctxRef: FeatureCtx | null = null
let body: HTMLElement | null = null
let list: ListModel = emptyList()
let practice: PracticeModel | null = null
/** Day awaiting the "you haven't played this for real" confirmation. */
let confirmDay: ArchiveDay | null = null
/** Incremented per modal open so late responses for a closed modal are ignored. */
let session = 0

function emptyList(): ListModel {
  return {
    days: [],
    nextBefore: null,
    signedIn: false,
    loading: true,
    error: null,
    moreError: null,
  }
}

// ------------------------------------------------------------------ local saves

function loadSaves(): Saves {
  const raw = loadLocal<unknown>(SAVES_KEY, {})
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Saves)
    : {}
}

function savePractice(day: number, rsp: PracticeRsp): void {
  const saves = loadSaves()
  saves[String(day)] = {
    state: rsp.state,
    outcome: rsp.view.status,
    score: rsp.view.score,
    at: Date.now(),
  }
  const keys = Object.keys(saves).sort(
    (a, b) => (saves[b]?.at ?? 0) - (saves[a]?.at ?? 0),
  )
  for (const k of keys.slice(SAVES_MAX)) delete saves[k]
  saveLocal(SAVES_KEY, saves)
}

function forgetPractice(day: number): void {
  const saves = loadSaves()
  delete saves[String(day)]
  saveLocal(SAVES_KEY, saves)
}

function savedFor(day: number): Save | null {
  const s = loadSaves()[String(day)]
  return s?.state && Array.isArray(s.state.found) ? s : null
}

// ------------------------------------------------------------------ helpers

function haptic(pattern: number | number[]): void {
  if (getPrefs().haptics) vibrate(pattern)
}

function open(url: string): void {
  try {
    navigateTo(url)
  } catch (err) {
    console.error('archive: navigateTo failed', err)
  }
}

function seededBadge(): HTMLElement {
  return h('span', {
    class: 'badge badge-seeded f-archive-seeded',
    text: 'Seeded board',
    attrs: {
      title:
        'Built from pre-written example answers because too few people answered that day.',
    },
  })
}

function render(): void {
  if (!body) return
  clear(body)
  if (practice) body.append(practiceView(practice))
  else if (confirmDay) body.append(confirmView(confirmDay))
  else body.append(listView())
}

// ------------------------------------------------------------------ list

async function loadPage(before: number | null): Promise<void> {
  const ctx = ctxRef
  if (!ctx) return
  const mine = session
  const path =
    before === null
      ? ArchiveEndpoint.List
      : `${ArchiveEndpoint.List}?before=${encodeURIComponent(String(before))}`
  const rsp = await ctx.get<ArchiveListRsp>(path)
  if (mine !== session) return
  list.loading = false
  if (!rsp.ok) {
    if (before === null) list.error = rsp.error.error
    else list.moreError = rsp.error.error
    render()
    return
  }
  list.error = null
  list.moreError = null
  list.signedIn = rsp.data.signedIn
  const seen = new Set(list.days.map(d => d.day))
  list.days.push(...rsp.data.days.filter(d => !seen.has(d.day)))
  list.nextBefore = rsp.data.nextBefore
  render()
}

function statusLine(d: ArchiveDay): HTMLElement {
  const parts: HTMLElement[] = []
  if (d.realStatus === 'finished') {
    parts.push(
      h('span', {
        class: 'f-archive-chip f-archive-chip-played',
        text: d.myScore !== null ? `You scored ${d.myScore}` : 'You played',
      }),
    )
  } else if (d.realStatus === 'playing') {
    parts.push(
      h('span', {
        class: 'f-archive-chip f-archive-chip-open',
        text: 'Unfinished',
      }),
    )
  } else if (list.signedIn) {
    parts.push(h('span', {class: 'f-archive-chip', text: 'Not played'}))
  }
  const save = savedFor(d.day)
  if (save) {
    parts.push(
      h('span', {
        class: 'f-archive-chip f-archive-chip-practice',
        text:
          save.outcome === 'playing'
            ? 'Practice in progress'
            : `Practice: ${save.score} pts`,
      }),
    )
  }
  return h('div', {class: 'f-archive-chips'}, ...parts)
}

function dayRow(d: ArchiveDay): HTMLElement {
  const players =
    d.players === null
      ? 'player records expired'
      : pluralLocale(d.players, 'player', 'players')
  const answers = d.seeded
    ? 'example answers'
    : pluralLocale(d.totalAnswers, 'answer', 'answers')
  const save = savedFor(d.day)
  const practiceLabel =
    save && save.outcome === 'playing' ? 'Resume practice' : 'Practice'
  const actions = h(
    'div',
    {class: 'f-archive-actions'},
    d.practiceOpen
      ? h('button', {
          class: 'btn btn-primary f-archive-btn',
          text: practiceLabel,
          attrs: {
            type: 'button',
            'aria-label': `${practiceLabel}: Day ${d.day}, ${d.prompt}`,
          },
          on: {click: () => startPractice(d)},
        })
      : h('button', {
          class: 'btn btn-primary f-archive-btn',
          text: 'Practice opens tomorrow',
          attrs: {
            type: 'button',
            disabled: '',
            title:
              'This board’s post still counts for the leaderboards, so practice opens after the next new board.',
            'aria-label': `Practice for Day ${d.day} opens tomorrow: its post still counts for the leaderboards`,
          },
        }),
    d.realStatus !== 'finished' && d.postUrl
      ? h('button', {
          class: 'btn btn-ghost f-archive-btn',
          text:
            d.realStatus === 'playing' ? 'Finish for real' : 'Play for real',
          attrs: {
            type: 'button',
            'aria-label': `Open the Day ${d.postDay} post to play this board for real`,
          },
          on: {click: () => open(d.postUrl ?? '')},
        })
      : null,
  )
  return h(
    'li',
    {class: 'f-archive-item'},
    h(
      'div',
      {class: 'f-archive-item-head'},
      h('span', {class: 'f-archive-day', text: `Day ${d.day}`}),
      d.seeded ? seededBadge() : null,
    ),
    h('p', {class: 'f-archive-prompt', text: d.prompt}),
    h(
      'p',
      {class: 'f-archive-meta muted'},
      `${players} · ${answers} · ${pluralLocale(d.tiles, 'tile', 'tiles')} · played on Day ${d.postDay}`,
    ),
    statusLine(d),
    actions,
  )
}

function listView(): HTMLElement {
  const wrap = h('div', {class: 'f-archive-list-view stack'})
  wrap.append(
    h('p', {
      class: 'f-archive-intro muted',
      text: 'Every past board, newest first. Practise them once their post stops counting. Practice games never touch your streak or the leaderboards.',
    }),
  )
  if (list.loading && list.days.length === 0) {
    wrap.append(
      h(
        'div',
        {class: 'f-archive-skeletons', attrs: {'aria-hidden': 'true'}},
        ...[0, 1, 2].map(() => h('div', {class: 'f-archive-skeleton'})),
      ),
      h('p', {
        class: 'visually-hidden',
        text: 'Loading the archive…',
        attrs: {role: 'status'},
      }),
    )
    return wrap
  }
  if (list.error) {
    wrap.append(
      h(
        'div',
        {class: 'f-archive-error', attrs: {role: 'alert'}},
        h('p', {text: list.error}),
        h('button', {
          class: 'btn btn-ghost f-archive-btn',
          text: 'Try again',
          attrs: {type: 'button'},
          on: {click: () => reloadList()},
        }),
      ),
    )
    return wrap
  }
  if (list.days.length === 0) {
    wrap.append(
      h(
        'div',
        {class: 'f-archive-empty'},
        h('p', {
          text: 'The archive is still empty. Boards land here the day after they are played. Check back tomorrow.',
        }),
      ),
    )
    return wrap
  }
  if (!list.signedIn) {
    wrap.append(
      h('p', {
        class: 'f-archive-note',
        text: 'You are logged out: your past scores are hidden, but practice still works.',
      }),
    )
  }
  wrap.append(
    h(
      'ol',
      {class: 'f-archive-list', attrs: {'aria-label': 'Past boards'}},
      ...list.days.map(dayRow),
    ),
  )
  if (list.moreError) {
    wrap.append(
      h('p', {
        class: 'f-archive-error',
        text: list.moreError,
        attrs: {role: 'alert'},
      }),
    )
  }
  if (list.nextBefore !== null) {
    const before = list.nextBefore
    const more = h('button', {
      class: 'btn btn-ghost f-archive-btn f-archive-more',
      text: list.loading ? 'Loading…' : 'Load 10 older days',
      attrs: {type: 'button'},
      on: {
        click: () => {
          if (list.loading) return
          list.loading = true
          list.moreError = null
          render()
          void loadPage(before)
        },
      },
    })
    if (list.loading) more.setAttribute('disabled', '')
    wrap.append(more)
  } else {
    wrap.append(
      h('p', {
        class: 'f-archive-end muted',
        text: 'That is the beginning of this Agora.',
      }),
    )
  }
  return wrap
}

function reloadList(): void {
  list = emptyList()
  render()
  void loadPage(null)
}

// ------------------------------------------------------------------ confirm

function needsConfirm(d: ArchiveDay): boolean {
  return (
    list.signedIn &&
    d.realStatus !== 'finished' &&
    d.postUrl !== null &&
    savedFor(d.day) === null
  )
}

function startPractice(d: ArchiveDay): void {
  if (!d.practiceOpen) return
  if (needsConfirm(d)) {
    confirmDay = d
    render()
    body?.querySelector<HTMLElement>('.f-archive-confirm-title')?.focus()
    return
  }
  beginPractice(d)
}

function confirmView(d: ArchiveDay): HTMLElement {
  const playing = d.realStatus === 'playing'
  return h(
    'div',
    {class: 'f-archive-confirm stack'},
    h('h3', {
      class: 'f-archive-confirm-title',
      text: playing
        ? `You have an unfinished game on Day ${d.postDay}`
        : `You haven’t played Day ${d.day}’s board yet`,
      attrs: {tabindex: '-1'},
    }),
    h('p', {
      text: 'Practice reveals the answers when it ends. The real game on that post still counts for its leaderboard, so play it first if you want your score to be honest.',
    }),
    h(
      'div',
      {class: 'f-archive-actions'},
      h('button', {
        class: 'btn btn-primary f-archive-btn',
        text: playing ? 'Finish the real game' : 'Play for real',
        attrs: {type: 'button'},
        on: {click: () => open(d.postUrl ?? '')},
      }),
      h('button', {
        class: 'btn btn-ghost f-archive-btn',
        text: 'Practice anyway',
        attrs: {type: 'button'},
        on: {
          click: () => {
            confirmDay = null
            beginPractice(d)
          },
        },
      }),
      h('button', {
        class: 'btn btn-ghost f-archive-btn',
        text: 'Back',
        attrs: {type: 'button'},
        on: {
          click: () => {
            confirmDay = null
            render()
          },
        },
      }),
    ),
  )
}

// ------------------------------------------------------------------ practice

async function callPractice(
  req: PracticeReq,
): Promise<{ok: true; rsp: PracticeRsp} | {ok: false; message: string}> {
  const ctx = ctxRef
  if (!ctx) return {ok: false, message: 'Not ready yet.'}
  const rsp = await ctx.post<PracticeRsp>(ArchiveEndpoint.Practice, req)
  if (!rsp.ok) return {ok: false, message: rsp.error.error}
  return {ok: true, rsp: rsp.data}
}

function beginPractice(d: ArchiveDay, fresh = false): void {
  const mine = session
  practice = {
    entry: d,
    rsp: null,
    loading: true,
    error: null,
    busy: false,
    confirmReveal: false,
    fresh: null,
    feedback: null,
    draft: '',
  }
  render()
  const saved = fresh ? null : savedFor(d.day)
  void callPractice({day: d.day, state: saved?.state ?? null}).then(out => {
    if (mine !== session || practice?.entry.day !== d.day) return
    practice.loading = false
    if (!out.ok) {
      practice.error = out.message
      render()
      return
    }
    practice.rsp = out.rsp
    savePractice(d.day, out.rsp)
    render()
    focusInput()
    announce(
      `Practice: Day ${d.day}. ${out.rsp.view.prompt}. ${out.rsp.view.tiles.length} answers to find.`,
    )
  })
}

function focusInput(): void {
  body?.querySelector<HTMLInputElement>('.f-archive-input')?.focus()
}

async function submitGuess(text: string): Promise<void> {
  const p = practice
  if (!p?.rsp || p.busy) return
  const mine = session
  p.busy = true
  p.feedback = null
  p.draft = text
  render()
  const out = await callPractice({
    day: p.entry.day,
    state: p.rsp.state,
    guess: text,
  })
  if (mine !== session || practice !== p) return
  p.busy = false
  if (!out.ok) {
    p.feedback = out.message
    render()
    focusInput()
    return
  }
  const rsp = out.rsp
  p.rsp = rsp
  savePractice(p.entry.day, rsp)
  p.fresh = rsp.result === 'hit' ? rsp.tileIndex : null
  const tile =
    rsp.tileIndex !== null ? rsp.view.tiles[rsp.tileIndex] : undefined
  let accepted = true
  switch (rsp.result) {
    case 'hit':
      p.feedback = `Found ${tile?.label ?? 'an answer'}: #${tile?.rank ?? '?'} with ${tile?.share ?? 0}%`
      haptic(20)
      break
    case 'miss':
      p.feedback = `“${text.trim()}” isn’t on the board.`
      haptic([30, 40, 30])
      break
    case 'repeat':
      p.feedback = tile
        ? `You already found “${tile.label ?? ''}”.`
        : 'You already tried that.'
      accepted = false
      break
    default:
      p.feedback =
        rsp.view.status === 'playing'
          ? 'Type a word or short phrase.'
          : 'This practice game is over.'
      accepted = false
  }
  if (rsp.view.status !== 'playing') {
    p.feedback = endLine(rsp.view)
  }
  if (accepted) p.draft = ''
  render()
  p.fresh = null
  announce(p.feedback ?? '')
  if (rsp.view.status === 'playing') focusInput()
}

async function reveal(): Promise<void> {
  const p = practice
  if (!p?.rsp || p.busy) return
  const mine = session
  p.busy = true
  render()
  const out = await callPractice({
    day: p.entry.day,
    state: p.rsp.state,
    giveUp: true,
  })
  if (mine !== session || practice !== p) return
  p.busy = false
  p.confirmReveal = false
  if (!out.ok) {
    p.feedback = out.message
    render()
    return
  }
  p.rsp = out.rsp
  savePractice(p.entry.day, out.rsp)
  p.feedback = endLine(out.rsp.view)
  render()
  announce(`Board revealed. ${p.feedback}`)
}

function endLine(v: GuessView): string {
  const found = v.tiles.filter(t => t.found).length
  const head = v.status === 'won' ? 'Cleared!' : 'Practice over.'
  return `${head} You found ${found} of ${v.tiles.length} · ${v.score} pts`
}

function tileEl(t: TileView, i: number, fresh: number | null): HTMLElement {
  const revealed = t.label !== null
  let cls = 'tile f-archive-tile'
  if (revealed) cls += ' is-revealed'
  if (t.found) cls += ' is-found'
  else if (revealed) cls += ' is-missed'
  if (i === fresh) cls += ' just-revealed'
  const rank = String(t.rank)
  const aria =
    t.label === null
      ? `Rank ${t.rank}: hidden`
      : `Rank ${t.rank}: ${t.label}${t.share === null ? '' : `, ${t.share}%`} (${t.found ? 'found' : 'not found'})`
  return h(
    'li',
    {class: cls, attrs: {'aria-label': aria}},
    h(
      'div',
      {class: 'tile-inner', attrs: {'aria-hidden': 'true'}},
      h(
        'div',
        {class: 'tile-front'},
        h('span', {class: 'tile-rank', text: rank}),
        h('span', {class: 'tile-label', text: '?'}),
      ),
      h(
        'div',
        {class: 'tile-back'},
        h('span', {class: 'tile-rank', text: rank}),
        h('span', {class: 'tile-label', text: t.label ?? ''}),
        h('span', {
          class: 'tile-share',
          text: t.share === null ? '' : `${t.share}%`,
        }),
      ),
    ),
  )
}

function strikesEl(v: GuessView): HTMLElement {
  const left = Math.max(0, v.strikesMax - v.strikes)
  return h(
    'div',
    {
      class: 'strikes',
      attrs: {
        role: 'img',
        'aria-label': `${v.strikes} of ${v.strikesMax} strikes used, ${left} left`,
      },
    },
    ...Array.from({length: v.strikesMax}, (_, i) =>
      h('span', {
        class: i < v.strikes ? 'strike is-used' : 'strike',
        attrs: {'aria-hidden': 'true'},
      }),
    ),
  )
}

function formEl(p: PracticeModel): HTMLElement {
  const input = h('input', {
    class: 'guess-input f-archive-input',
    attrs: {
      id: 'f-archive-input',
      type: 'text',
      name: 'practice-guess',
      maxlength: String(GUESS_MAX),
      enterkeyhint: 'go',
      autocomplete: 'off',
      autocapitalize: 'off',
      autocorrect: 'off',
      spellcheck: 'false',
      placeholder: 'Guess a popular answer…',
      'aria-label': 'Your practice guess',
    },
  })
  input.value = p.draft
  input.addEventListener('input', () => {
    p.draft = input.value
  })
  if (p.busy) input.setAttribute('disabled', '')
  const button = h('button', {
    class: 'btn btn-primary',
    text: p.busy ? '…' : 'Guess',
    attrs: {type: 'submit'},
  })
  if (p.busy) button.setAttribute('disabled', '')
  return h(
    'form',
    {
      class: 'guess-form row f-archive-form',
      attrs: {autocomplete: 'off', novalidate: ''},
      on: {
        submit: ev => {
          ev.preventDefault()
          const text = input.value.trim()
          if (!text) {
            input.focus()
            return
          }
          void submitGuess(text)
        },
      },
    },
    input,
    button,
  )
}

function practiceControls(p: PracticeModel, v: GuessView): HTMLElement {
  if (v.status !== 'playing') {
    return h(
      'div',
      {class: 'f-archive-actions'},
      h('button', {
        class: 'btn btn-primary f-archive-btn',
        text: 'Practise again',
        attrs: {type: 'button'},
        on: {
          click: () => {
            forgetPractice(p.entry.day)
            beginPractice(p.entry, true)
          },
        },
      }),
      h('button', {
        class: 'btn btn-ghost f-archive-btn',
        text: 'Back to the archive',
        attrs: {type: 'button'},
        on: {click: () => backToList()},
      }),
    )
  }
  if (p.confirmReveal) {
    return h(
      'div',
      {
        class: 'f-archive-reveal-confirm',
        attrs: {role: 'group', 'aria-label': 'Confirm reveal'},
      },
      h('p', {text: 'Reveal every answer and end this practice game?'}),
      h(
        'div',
        {class: 'f-archive-actions'},
        h('button', {
          class: 'btn btn-primary f-archive-btn',
          text: 'Reveal the board',
          attrs: {type: 'button'},
          on: {click: () => void reveal()},
        }),
        h('button', {
          class: 'btn btn-ghost f-archive-btn',
          text: 'Keep playing',
          attrs: {type: 'button'},
          on: {
            click: () => {
              p.confirmReveal = false
              render()
              focusInput()
            },
          },
        }),
      ),
    )
  }
  return h(
    'div',
    {class: 'f-archive-actions'},
    h('button', {
      class: 'btn btn-ghost f-archive-btn',
      text: 'Reveal the board',
      attrs: {type: 'button'},
      on: {
        click: () => {
          p.confirmReveal = true
          render()
          body
            ?.querySelector<HTMLElement>(
              '.f-archive-reveal-confirm .btn-primary',
            )
            ?.focus()
        },
      },
    }),
  )
}

function practiceView(p: PracticeModel): HTMLElement {
  const d = p.entry
  const wrap = h('div', {class: 'f-archive-practice stack'})
  wrap.append(
    h(
      'div',
      {class: 'f-archive-practice-top'},
      h('button', {
        class: 'btn btn-ghost f-archive-btn f-archive-back',
        text: 'Archive',
        attrs: {type: 'button'},
        on: {click: () => backToList()},
      }),
      h('span', {class: 'f-archive-practice-badge', text: 'Practice'}),
    ),
    h(
      'div',
      {class: 'f-archive-item-head'},
      h('span', {class: 'f-archive-day', text: `Day ${d.day}`}),
      d.seeded ? seededBadge() : null,
    ),
    h('h3', {class: 'f-archive-practice-prompt', text: d.prompt}),
    h('p', {
      class: 'f-archive-note',
      text: 'Practice mode: doesn’t count toward your streak, stats or any leaderboard.',
    }),
  )
  if (p.loading) {
    wrap.append(
      h(
        'div',
        {class: 'f-archive-skeletons', attrs: {'aria-hidden': 'true'}},
        h('div', {class: 'f-archive-skeleton f-archive-skeleton-board'}),
      ),
      h('p', {
        class: 'visually-hidden',
        text: 'Loading the board…',
        attrs: {role: 'status'},
      }),
    )
    return wrap
  }
  if (p.error || !p.rsp) {
    wrap.append(
      h(
        'div',
        {class: 'f-archive-error', attrs: {role: 'alert'}},
        h('p', {text: p.error ?? 'Couldn’t load this board.'}),
        h('button', {
          class: 'btn btn-ghost f-archive-btn',
          text: 'Try again',
          attrs: {type: 'button'},
          on: {click: () => beginPractice(d)},
        }),
      ),
    )
    return wrap
  }
  const rsp = p.rsp
  const v = rsp.view
  const found = v.tiles.filter(t => t.found).length
  wrap.append(
    h(
      'div',
      {class: 'f-archive-status-row'},
      h(
        'span',
        {class: 'f-archive-score'},
        h('strong', {text: String(v.score)}),
        ' pts',
      ),
      h('span', {class: 'muted', text: `${found}/${v.tiles.length} found`}),
      strikesEl(v),
    ),
    h(
      'ol',
      {
        class: 'board f-archive-board',
        attrs: {'aria-label': 'Practice board'},
      },
      ...v.tiles.map((t, i) => tileEl(t, i, p.fresh)),
    ),
  )
  if (v.misses.length > 0) {
    wrap.append(
      h(
        'ul',
        {class: 'misses row', attrs: {'aria-label': 'Wrong guesses'}},
        ...v.misses.map(m => h('li', {class: 'miss-chip', text: m})),
      ),
    )
  }
  if (p.feedback) {
    wrap.append(
      h('p', {
        class: `f-archive-feedback${v.status !== 'playing' ? ' f-archive-feedback-end' : ''}`,
        text: p.feedback,
      }),
    )
  }
  if (v.status === 'playing') wrap.append(formEl(p))
  else {
    const real =
      rsp.myScore !== null
        ? `Your real score that day: ${rsp.myScore} pts.`
        : rsp.realStatus === 'finished'
          ? 'You played this board for real.'
          : null
    if (real) wrap.append(h('p', {class: 'muted', text: real}))
    if (v.seeded) {
      wrap.append(
        h('p', {
          class: 'muted f-archive-small',
          text: 'Shares on seeded boards come from example answers, not real votes.',
        }),
      )
    } else {
      wrap.append(
        h('p', {
          class: 'muted f-archive-small',
          text: `Shares are from ${pluralLocale(v.totalAnswers, 'answer', 'answers')} given on Day ${d.day}.`,
        }),
      )
    }
  }
  wrap.append(practiceControls(p, v))
  return wrap
}

function backToList(): void {
  practice = null
  confirmDay = null
  render()
}

// ------------------------------------------------------------------ modal

function openArchive(ctx: FeatureCtx): void {
  session++
  list = emptyList()
  practice = null
  confirmDay = null
  body = h('div', {class: 'f-archive-body'})
  render()
  ctx.openModal('Archive', body, {
    wide: true,
    onClose: () => {
      session++
      body = null
      practice = null
      confirmDay = null
    },
  })
  void loadPage(null)
}

/** Opens the archive straight into practice for one public board (on-this-day, prompt-search). */
export function openArchivePractice(ctx: FeatureCtx, d: ArchiveDay): void {
  ctxRef = ctx
  openArchive(ctx)
  if (d.practiceOpen) beginPractice(d)
}

registerFeature({
  id: ID,
  mount(ctx) {
    ctxRef = ctx
    ctx.slots.toolbar.append(
      toolbarButton('Archive', 'Archive and practice', () => openArchive(ctx)),
    )
  },
})

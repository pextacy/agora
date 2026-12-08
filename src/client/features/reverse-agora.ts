// Feature "reverse-agora": hub panel ("✦ More" → Reverse Agora). Five daily rounds: a past
// board's answers are shown and the player picks which of four prompts produced them. The right
// option comes from the server only after a pick. Practice only.
// Server: src/server/features/reverse-agora.ts.
import {
  ReverseAgoraEndpoint,
  type ReverseAgoraPickReq,
  type ReverseAgoraPickRsp,
  type ReverseAgoraResult,
  type ReverseAgoraTodayRsp,
  reverseAgoraShare,
} from '../../shared/features/reverse-agora.ts'
import {h} from '../dom.ts'
import {
  openPracticePanel,
  type PracticePanel,
  practiceBtn,
  practiceError,
  practiceLogin,
  practiceNote,
} from './higher-lower.ts'
import {registerHubItem} from './hub.ts'
import {type FeatureCtx, loggedOut} from './registry.ts'

const ID = 'reverse-agora'
const NAME = 'Reverse Agora'

type Game = {
  panel: PracticePanel
  today: ReverseAgoraTodayRsp
  busy: boolean
}

let current: PracticePanel | null = null

function letter(i: number): string {
  return String.fromCharCode(65 + i)
}

function renderDone(ctx: FeatureCtx, g: Game): void {
  const {today} = g
  const total = today.rounds.length
  const share = reverseAgoraShare(today.results, total)
  const stats = today.stats
  const copy = practiceBtn('Copy result', 'btn-ghost', () => {
    void navigator.clipboard
      ?.writeText(share)
      .then(() => ctx.toast('Copied.'))
      .catch(() => ctx.toast(share))
  })
  g.panel.set(
    h(
      'div',
      {class: 'stack'},
      h('h3', {
        class: 'f-reverse-agora-h',
        text: `You got ${today.score} of ${total}.`,
      }),
      h('p', {
        class: 'f-reverse-agora-squares',
        text: today.results.map(r => (r.correct ? '🟩' : '⬛')).join(''),
        attrs: {
          'aria-label': today.results
            .map((r, i) => `Round ${i + 1} ${r.correct ? 'right' : 'wrong'}`)
            .join(', '),
        },
      }),
      h(
        'ol',
        {class: 'f-reverse-agora-recap'},
        ...today.rounds.map((round, i) => {
          const r = today.results[i]
          const right = r ? round.options[r.answer] : null
          return h('li', {
            text: right ?? '',
            class: r?.correct ? 'is-right' : 'is-wrong',
          })
        }),
      ),
      stats
        ? h('p', {
            class: 'muted',
            text: `Days played ${stats.days} · Best ${stats.bestScore}/${total} · Perfect days ${stats.perfect}`,
          })
        : null,
      h('p', {class: 'muted', text: 'A new set comes with the next board.'}),
      h('div', {class: 'row'}, copy),
    ),
  )
  g.panel.announce(`Done. You got ${today.score} of ${total}.`)
  copy.focus()
}

function renderRound(ctx: FeatureCtx, g: Game): void {
  const {today} = g
  const i = today.results.length
  const round = today.rounds[i]
  if (!round) {
    renderDone(ctx, g)
    return
  }
  const optionBtns = round.options.map((text, choice) =>
    h(
      'button',
      {
        class: 'f-reverse-agora-option',
        attrs: {
          type: 'button',
          'data-choice': String(choice),
          'aria-label': `Option ${letter(choice)}: ${text}`,
        },
        on: {click: () => void pick(ctx, g, i, choice)},
      },
      h('span', {
        class: 'f-reverse-agora-letter',
        text: letter(choice),
        attrs: {'aria-hidden': 'true'},
      }),
      h('span', {text}),
    ),
  )
  g.panel.set(
    h(
      'div',
      {class: 'stack f-reverse-agora-round'},
      h('p', {
        class: 'f-reverse-agora-status',
        text: `Round ${i + 1} of ${today.rounds.length} · Score ${today.score}`,
      }),
      h('p', {
        class: 'f-reverse-agora-ask',
        text: 'Which prompt got these answers?',
      }),
      h(
        'ol',
        {class: 'f-reverse-agora-tiles', attrs: {'aria-label': 'Answers'}},
        ...round.tiles.map(t =>
          h(
            'li',
            {class: 'f-reverse-agora-tile'},
            h('span', {text: t.label}),
            h('span', {class: 'f-reverse-agora-share', text: `${t.share}%`}),
          ),
        ),
      ),
      round.seeded
        ? h('p', {
            class: 'muted f-reverse-agora-note',
            text: 'This board was built from sample answers.',
          })
        : null,
      h(
        'div',
        {
          class: 'f-reverse-agora-options',
          attrs: {role: 'group', 'aria-label': 'Prompts'},
        },
        ...optionBtns,
      ),
    ),
  )
  optionBtns[0]?.focus()
}

async function pick(
  ctx: FeatureCtx,
  g: Game,
  round: number,
  choice: number,
): Promise<void> {
  if (g.busy) return
  if (loggedOut(ctx)) {
    practiceLogin(ctx, NAME)
    return
  }
  g.busy = true
  const body: ReverseAgoraPickReq = {round, choice}
  const rsp = await ctx.post<ReverseAgoraPickRsp>(
    ReverseAgoraEndpoint.Pick,
    body,
  )
  if (!g.panel.alive() || current !== g.panel) return
  g.busy = false
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    return
  }
  const r: ReverseAgoraResult = rsp.data.result
  const results = [...g.today.results, r]
  g.today = {
    ...g.today,
    results,
    score: rsp.data.score,
    done: rsp.data.done,
    stats: rsp.data.stats ?? g.today.stats,
  }
  for (const el of g.panel.root.querySelectorAll<HTMLButtonElement>(
    '.f-reverse-agora-option',
  )) {
    const c = Number(el.dataset.choice)
    el.disabled = true
    el.classList.toggle('is-answer', c === r.answer)
    el.classList.toggle('is-wrong', c === choice && !r.correct)
  }
  const options = g.today.rounds[round]?.options ?? []
  const answerText = options[r.answer] ?? ''
  const verdict = r.correct ? 'Right.' : `Not quite. It was: ${answerText}`
  g.panel.announce(verdict)
  const next = practiceBtn(
    rsp.data.done ? 'See your score' : 'Next round',
    'btn-primary',
    () => renderRound(ctx, g),
  )
  g.panel.root.querySelector('.f-reverse-agora-round')?.append(
    h('p', {
      class: `f-reverse-agora-verdict ${r.correct ? 'is-right' : 'is-wrong'}`,
      text: verdict,
    }),
    h('div', {class: 'row'}, next),
  )
  next.focus()
}

async function load(ctx: FeatureCtx, panel: PracticePanel): Promise<void> {
  panel.set(h('p', {class: 'muted', text: 'Loading today’s rounds…'}))
  const rsp = await ctx.get<ReverseAgoraTodayRsp>(ReverseAgoraEndpoint.Today)
  if (!panel.alive() || current !== panel) return
  if (!rsp.ok) {
    practiceError(ctx, rsp.error, NAME)
    panel.set(h('p', {class: 'muted', text: 'Couldn’t load the rounds.'}))
    return
  }
  const today = rsp.data
  if (!today.available) {
    panel.set(
      h('p', {
        text: 'There are not enough past boards yet. Check back in a few days.',
      }),
    )
    return
  }
  const g: Game = {panel, today, busy: false}
  if (today.done) {
    renderDone(ctx, g)
    return
  }
  if (today.results.length > 0) {
    renderRound(ctx, g)
    return
  }
  const go = practiceBtn('Start', 'btn-primary', () => renderRound(ctx, g))
  panel.set(
    h(
      'div',
      {class: 'stack'},
      h('p', {
        text: `${today.rounds.length} rounds. Each shows the answers from a past board. Pick the prompt that got them. Same rounds for everyone today.`,
      }),
      practiceNote(),
      h('div', {class: 'row'}, go),
    ),
  )
  go.focus()
}

export function openReverseAgora(ctx: FeatureCtx): void {
  current?.close()
  const panel = openPracticePanel(
    ctx,
    'Reverse Agora',
    'f-reverse-agora',
    () => {
      if (current === panel) current = null
    },
  )
  current = panel
  void load(ctx, panel)
}

registerHubItem({
  id: ID,
  icon: '',
  label: 'Reverse Agora',
  description: 'Guess the prompt from the answers',
  category: 'play',
  open: openReverseAgora,
})

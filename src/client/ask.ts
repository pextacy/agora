import {answerKey} from '../cluster/cluster.ts'
import {cleanDisplay} from '../cluster/normalise.ts'
import type {AskView} from '../shared/api.ts'
import type {AskPolishExtras} from '../shared/features/ask-polish.ts'
import {clear, formatCountdown, h} from './dom.ts'

export const ANSWER_MAX = 30

export type AskHandlers = {
  onAnswer: (answer: string) => Promise<boolean>
  /** Deletes the player's own answer while the day is open; resolves true on success. */
  onWithdraw?: () => Promise<boolean>
}

const COUNTDOWN_MS = 30_000
/** Screen readers hear the grouping preview only after typing pauses this long. */
const ANNOUNCE_DELAY_MS = 700

// ------------------------------------------------- answer record (ask-polish #46)

let askExtras: AskPolishExtras | null = null
let lastAsk: AskView | null = null
let metaEl: HTMLElement | null = null

/**
 * Feeds the player's answer record (StateRsp.extras['ask-polish'] or GET api/f/ask-polish/me)
 * to the ask card. Safe to call before or after renderAsk: the card updates in place.
 */
export function setAskExtras(extras: AskPolishExtras | null): void {
  askExtras = extras
  updateMeta()
}

export function ordinal(n: number): string {
  const mod100 = n % 100
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`
  switch (n % 10) {
    case 1:
      return `${n}st`
    case 2:
      return `${n}nd`
    case 3:
      return `${n}rd`
    default:
      return `${n}th`
  }
}

function streakLine(x: AskPolishExtras): string | null {
  if (x.streak <= 0) return null
  const days =
    x.streak === 1
      ? 'Day 1 of a new answer streak'
      : `${x.streak}-day answer streak`
  if (x.best > x.streak) return `${days} · best ${x.best}`
  if (x.streak >= 3) return `${days} · your longest yet`
  return days
}

function updateMeta(): void {
  const el = metaEl
  const ask = lastAsk
  if (!el || !ask || !el.isConnected) return
  clear(el)
  const x = askExtras
  if (!x || x.day !== ask.day) {
    el.hidden = true
    return
  }
  const lines: HTMLElement[] = []
  if (ask.myAnswer !== null && x.answered) {
    if (x.position !== null) {
      const when = x.live ? 'today' : 'that day'
      const early = x.position <= 10 ? ', one of the first ten.' : '.'
      lines.push(
        h(
          'p',
          {class: 'f-ask-polish-position'},
          h('span', {
            text: `You were the ${ordinal(x.position)} citizen to answer ${when}${early}`,
          }),
        ),
      )
    }
    const streak = x.live ? streakLine(x) : null
    if (streak) {
      lines.push(
        h('p', {class: 'f-ask-polish-streak'}, h('span', {text: streak})),
      )
    }
  } else if (ask.myAnswer === null && ask.open && x.live && x.base > 0) {
    const text =
      x.base === 1
        ? 'You answered yesterday. Answer today for a 2-day answer streak.'
        : `Answer today to keep your ${x.base}-day answer streak going.`
    lines.push(
      h(
        'p',
        {class: 'f-ask-polish-streak is-pending'},
        h('span', {
          text,
        }),
      ),
    )
  }
  el.hidden = lines.length === 0
  el.append(...lines)
}

// ------------------------------------------------- live grouping preview (ask-polish #45)

type Preview = {
  /** idle: nothing typed; ok: groups fine; warn: likely rejected/ungrouped; block: certainly rejected. */
  kind: 'idle' | 'ok' | 'warn' | 'block'
  text: string
  /** The grouping key, for 'ok'. */
  key?: string
}

const LOOKS_LINK =
  /(https?\s*:|www\s*\.|\b[a-z0-9-]+\s*\.\s*(com|net|org|io|co|gg|tv|me|ly|uk|de|ca|us|info|xyz|app|dev)\b)/iu
const LOOKS_EMAIL = /[a-z0-9._%+-]+\s*@\s*[a-z0-9-]+\s*\.\s*[a-z]{2,}/iu
const LOOKS_HANDLE =
  /(^|[^a-z0-9])([/\\]?u\s*[/\\]\s*[a-z0-9_-]{2,}|@[a-z0-9_.]{2,})/iu
const LOOKS_PHONE = /(\d[\s\-().+]*){7,}/u

function codePoints(s: string): number {
  return [...s].length
}

/**
 * Client-side mirror of the cheap parts of the server filter plus the clustering key. Only a
 * soft hint: the server's filterAnswer remains the authority (and has the word lists).
 */
export function previewAnswer(raw: string, max: number = ANSWER_MAX): Preview {
  const clean = cleanDisplay(raw)
  if (raw.trim().length === 0) {
    return {
      kind: 'idle',
      text: 'Similar answers are grouped: plurals, “the/my” and common spellings count together.',
    }
  }
  if (codePoints(clean) > max) {
    return {
      kind: 'block',
      text: `Too long. Keep it to ${max} characters or fewer.`,
    }
  }
  const folded = clean.normalize('NFKD').toLowerCase()
  if (folded.replace(/[^\p{L}\p{N}]/gu, '').length === 0) {
    return {
      kind: 'block',
      text: 'Use letters or numbers. This would count as empty.',
    }
  }
  if (
    LOOKS_LINK.test(folded) ||
    LOOKS_EMAIL.test(folded) ||
    LOOKS_HANDLE.test(folded) ||
    LOOKS_PHONE.test(folded)
  ) {
    return {
      kind: 'warn',
      text: 'Links, emails, usernames and phone numbers get blocked. Try another answer.',
    }
  }
  const key = answerKey(clean)
  if (!key) {
    return {
      kind: 'warn',
      text: 'This won’t group with any answer. Add a real word.',
    }
  }
  return {kind: 'ok', text: `Will count with: “${key}”`, key}
}

let countdownTimer: ReturnType<typeof setInterval> | undefined

function stopCountdown(): void {
  if (countdownTimer !== undefined) clearInterval(countdownTimer)
  countdownTimer = undefined
}

function answeredLine(count: number): string {
  if (count <= 0) return 'Nobody has answered yet. Be the first.'
  return count === 1 ? '1 person has answered' : `${count} people have answered`
}

function renderCountdown(closesAt: number): HTMLElement {
  const el = h('p', {class: 'countdown muted', attrs: {role: 'timer'}})
  const tick = (): void => {
    const left = closesAt - Date.now()
    el.textContent =
      left > 0
        ? `New board in ${formatCountdown(left)}`
        : 'New board any moment now'
    if (left <= 0) stopCountdown()
  }
  tick()
  countdownTimer = setInterval(() => {
    if (el.isConnected) tick()
    else stopCountdown()
  }, COUNTDOWN_MS)
  return el
}

function renderForm(handlers: AskHandlers): HTMLElement {
  const inputId = 'ask-input'
  const input = h('input', {
    class: 'ask-input',
    attrs: {
      id: inputId,
      type: 'text',
      maxlength: String(ANSWER_MAX),
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      enterkeyhint: 'send',
      placeholder: 'A word or two',
      'aria-describedby': 'ask-count ask-preview',
    },
  })
  const count = h('span', {
    class: 'char-count muted',
    text: `0/${ANSWER_MAX}`,
    attrs: {id: 'ask-count'},
  })
  const button = h('button', {
    class: 'btn btn-primary',
    text: 'Answer',
    attrs: {type: 'submit'},
  })
  const preview = h('p', {
    class: 'f-ask-polish-preview is-idle',
    attrs: {id: 'ask-preview'},
  })
  // Separate polite live region, updated only once typing pauses, so screen readers are not
  // flooded with one announcement per keystroke.
  const announcer = h('span', {
    class: 'visually-hidden',
    attrs: {role: 'status', 'aria-live': 'polite'},
  })
  let announceTimer: ReturnType<typeof setTimeout> | undefined
  let current: Preview = previewAnswer('')
  const updateCount = (): void => {
    const len = codePoints(input.value)
    count.textContent = `${len}/${ANSWER_MAX}`
    count.classList.toggle('is-over', len > ANSWER_MAX)
    current = previewAnswer(input.value)
    preview.className = `f-ask-polish-preview is-${current.kind}`
    clear(preview)
    if (current.kind === 'ok' && current.key) {
      preview.append(
        'Will count with: ',
        h('strong', {class: 'f-ask-polish-key', text: current.key}),
      )
    } else {
      preview.textContent = current.text
    }
    input.setAttribute('aria-invalid', String(current.kind === 'block'))
    button.disabled = current.kind === 'idle' || current.kind === 'block'
    if (announceTimer !== undefined) clearTimeout(announceTimer)
    announceTimer = setTimeout(() => {
      announceTimer = undefined
      if (!announcer.isConnected) return
      announcer.textContent = current.kind === 'idle' ? '' : current.text
    }, ANNOUNCE_DELAY_MS)
  }
  input.addEventListener('input', updateCount)
  updateCount()

  const form = h(
    'form',
    {class: 'ask-form stack', attrs: {novalidate: ''}},
    h('label', {
      class: 'visually-hidden',
      text: 'Your answer',
      attrs: {for: inputId},
    }),
    h('div', {class: 'row'}, input, button),
    h('div', {class: 'f-ask-polish-hints'}, preview, count),
    announcer,
  )
  let busy = false
  form.addEventListener('submit', ev => {
    ev.preventDefault()
    const answer = input.value.trim()
    if (busy || !answer || codePoints(answer) > ANSWER_MAX) return
    if (current.kind === 'block') {
      input.focus()
      return
    }
    busy = true
    input.disabled = true
    button.disabled = true
    void handlers
      .onAnswer(answer)
      .catch(() => false)
      .then(ok => {
        busy = false
        if (!form.isConnected) return
        input.disabled = false
        updateCount()
        if (!ok) input.focus()
      })
  })
  return form
}

function renderWithdraw(onWithdraw: () => Promise<boolean>): HTMLElement {
  const button = h('button', {
    class: 'btn btn-ghost ask-withdraw',
    text: 'Remove my answer',
    attrs: {type: 'button'},
  })
  button.addEventListener('click', () => {
    if (button.disabled) return
    button.disabled = true
    void onWithdraw()
      .catch(() => false)
      .then(ok => {
        if (!ok && button.isConnected) button.disabled = false
      })
  })
  return button
}

export function renderAsk(
  root: HTMLElement,
  ask: AskView,
  handlers: AskHandlers,
): void {
  stopCountdown()
  clear(root)
  lastAsk = ask
  metaEl = h('div', {class: 'f-ask-polish-meta stack', attrs: {hidden: ''}})
  const card = h(
    'div',
    {class: 'card stack'},
    h('p', {class: 'eyebrow', text: 'Answer for tomorrow'}),
    h('h2', {class: 'card-title prompt', text: ask.prompt}),
  )

  if (ask.myAnswer !== null) {
    card.append(
      h(
        'p',
        {class: 'ask-done'},
        `You answered “${ask.myAnswer}”. Come back tomorrow to see where it ranks.`,
      ),
    )
    if (ask.open && handlers.onWithdraw) {
      card.append(renderWithdraw(handlers.onWithdraw))
    }
    if (ask.open) card.append(renderCountdown(ask.closesAt))
  } else if (!ask.open) {
    card.append(
      h('p', {class: 'muted', text: 'Answers for this day are closed.'}),
    )
  } else {
    card.append(
      h('p', {
        class: 'muted',
        text: 'The most common answers become tomorrow’s board.',
      }),
      renderForm(handlers),
    )
  }

  card.append(
    metaEl,
    h('p', {class: 'muted', text: answeredLine(ask.answerCount)}),
  )
  root.append(card)
  updateMeta()
}

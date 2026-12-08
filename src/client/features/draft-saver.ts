// Feature "draft-saver": keeps unsent guess and answer text in sessionStorage per post, so a web
// view reload (or a state refresh that re-renders the form) does not lose typing. A restored
// draft is marked with a short note and a Clear button. Drafts are dropped once sent.
import {context} from '@devvit/web/client'
import {
  cleanDraft,
  DRAFT_SAVER_ID,
  type DraftKind,
  draftKey,
  draftScope,
} from '../../shared/features/draft-saver.ts'
import {h} from '../dom.ts'
import {type FeatureCtx, registerFeature} from './registry.ts'

const ID = DRAFT_SAVER_ID
const SELECTOR: Record<DraftKind, string> = {
  guess: '#guess .guess-input',
  answer: '#ask .ask-input',
}

let day = 0

function postId(): string | null {
  try {
    const c = context as unknown as {postId?: string} | undefined
    return typeof c?.postId === 'string' ? c.postId : null
  } catch {
    return null
  }
}

function store(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

const keyOf = (kind: DraftKind) => draftKey(draftScope(postId(), day), kind)

function read(kind: DraftKind): string | null {
  try {
    return cleanDraft(store()?.getItem(keyOf(kind)))
  } catch {
    return null
  }
}

function write(kind: DraftKind, value: string): void {
  const s = store()
  if (!s) return
  try {
    const v = cleanDraft(value)
    if (v === null) s.removeItem(keyOf(kind))
    else s.setItem(keyOf(kind), v)
  } catch {
    // Storage full or blocked: drafts are a convenience only.
  }
}

function drop(kind: DraftKind): void {
  try {
    store()?.removeItem(keyOf(kind))
  } catch {
    // ignore
  }
}

function kindOf(el: EventTarget | null): DraftKind | null {
  if (!(el instanceof HTMLInputElement)) return null
  if (el.matches(SELECTOR.guess)) return 'guess'
  if (el.matches(SELECTOR.answer)) return 'answer'
  return null
}

function onInput(ev: Event): void {
  const kind = kindOf(ev.target)
  if (!kind) return
  write(kind, (ev.target as HTMLInputElement).value)
  // The player is typing again: the "restored" note has done its job.
  const note = (ev.target as HTMLElement)
    .closest('form')
    ?.parentElement?.querySelector(`.f-draft-saver-note[data-kind="${kind}"]`)
  if (note && ev.isTrusted) note.remove()
}

function restore(kind: DraftKind): void {
  const input = document.querySelector<HTMLInputElement>(SELECTOR[kind])
  if (!input || input.disabled || input.value !== '') return
  const draft = read(kind)
  if (draft === null) return
  input.value = draft
  // Let the form's own listeners (character count, grouping preview) catch up.
  input.dispatchEvent(new Event('input', {bubbles: true}))
  const form = input.closest('form')
  if (!form || form.parentElement?.querySelector('.f-draft-saver-note')) return
  const note = h(
    'p',
    {
      class: 'f-draft-saver-note muted',
      attrs: {'data-kind': kind, role: 'status'},
    },
    h('span', {text: 'Restored what you typed before.'}),
    h('button', {
      class: 'btn btn-ghost f-draft-saver-clear',
      text: 'Clear',
      attrs: {
        type: 'button',
        'aria-label': `Clear the restored ${kind === 'guess' ? 'guess' : 'answer'}`,
      },
      on: {
        click: () => {
          drop(kind)
          input.value = ''
          input.dispatchEvent(new Event('input', {bubbles: true}))
          note.remove()
          input.focus()
        },
      },
    }),
  )
  form.after(note)
}

function sync(ctx: FeatureCtx): void {
  const s = ctx.state()
  if (!s) return
  day = s.day
  if (s.guess?.status !== 'playing') drop('guess')
  else restore('guess')
  if (!s.ask.open || s.ask.myAnswer !== null) drop('answer')
  else restore('answer')
}

let listening = false
registerFeature({
  id: ID,
  mount(ctx) {
    day = ctx.state()?.day ?? 0
    if (listening) return
    listening = true
    // Capture phase: runs even if a form handler stops propagation.
    document.addEventListener('input', onInput, true)
  },
  onState(_state, ctx) {
    sync(ctx)
  },
  onGuess(_rsp, ctx) {
    // Any accepted response means the text was sent (hit, miss, repeat or not counted).
    drop('guess')
    document.querySelector('.f-draft-saver-note[data-kind="guess"]')?.remove()
    day = ctx.state()?.day ?? day
  },
  onAnswer() {
    drop('answer')
  },
})

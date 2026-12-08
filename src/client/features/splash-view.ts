// Pure view-model helpers for the inline splash (src/client/splash.ts). No DOM access here so the
// rules (pip states, CTA labels, status lines, quick-answer validation) stay easy to reason about.
import type {ErrorCode, GuessView, StateRsp} from '../../shared/api.ts'
import {plural} from '../../shared/util.ts'
import {formatCountdown} from '../dom.ts'

/** Mirrors config/limits.json answerMaxLength (the server re-validates every answer). */
export const SPLASH_ANSWER_MAX = 30

export type PipState = 'found' | 'hidden' | 'missed'

/** One pip per tile: found by this player, still hidden, or revealed unfound at game end. */
export function pipStates(g: GuessView): PipState[] {
  const over = g.status !== 'playing'
  return g.tiles.map(t => {
    if (t.found) return 'found'
    return over ? 'missed' : 'hidden'
  })
}

export function foundCount(g: GuessView): number {
  return g.tiles.reduce((n, t) => n + (t.found ? 1 : 0), 0)
}

function strikesLeft(g: GuessView): number {
  return Math.max(0, g.strikesMax - g.strikes)
}

/** Screen-reader summary of the pip row. */
export function pipsLabel(g: GuessView): string {
  const n = g.tiles.length
  const found = foundCount(g)
  if (g.status === 'playing') {
    return `Your board: ${found} of ${n} answers found, ${n - found} hidden.`
  }
  return `Your board: ${found} of ${n} answers found, ${n - found} missed.`
}

/** Short line under the pips. */
export function boardNote(s: StateRsp): string {
  const g = s.guess
  if (!g) {
    if (s.ask.answerCount > 0) {
      return `No board yet · ${plural(s.ask.answerCount, 'answer')} so far toward tomorrow’s board`
    }
    return 'No board yet · today’s answers build tomorrow’s board'
  }
  const n = g.tiles.length
  const found = foundCount(g)
  if (g.status === 'won') return `All ${n} found · ${g.score} pts`
  if (g.status === 'lost') {
    return `${found} of ${n} found · ${n - found} missed · ${g.score} pts`
  }
  const left = strikesLeft(g)
  const strikes = `${'✕'.repeat(Math.min(g.strikes, 10))}${'○'.repeat(Math.min(left, 10))}`
  if (g.history.length === 0) {
    return `${plural(n, 'answer')} to find · ${strikes}`
  }
  return `${found} of ${n} found · ${strikes}`
}

/** Accessible version of the strike glyphs used in boardNote(). */
export function boardNoteLabel(s: StateRsp): string {
  const g = s.guess
  if (g?.status !== 'playing') return boardNote(s)
  const n = g.tiles.length
  const left = plural(strikesLeft(g), 'strike')
  if (g.history.length === 0) return `${plural(n, 'answer')} to find, ${left}.`
  return `${foundCount(g)} of ${n} found, ${left} left.`
}

/** Status line in the footer. */
export function statusLine(s: StateRsp): string {
  const g = s.guess
  if (!s.isCurrentDay) {
    return `Day ${s.day} post · today’s game is Day ${s.currentDay}`
  }
  if (g && g.status !== 'playing') {
    return g.status === 'won' ? 'Played · board cleared' : 'Played'
  }
  if (g && g.history.length > 0) {
    const left = strikesLeft(g)
    return `${plural(left, 'strike')} left. Keep going.`
  }
  if (g) return `${plural(g.strikesMax, 'strike')}. Go.`
  if (s.ask.myAnswer !== null) return 'Answered'
  if (!s.ask.open) return 'Answers closed.'
  return 'Answer today’s question.'
}

export type Cta = {label: string; aria: string}

/** Primary button label for each state. */
export function ctaFor(s: StateRsp): Cta {
  const g = s.guess
  if (g && g.status !== 'playing') {
    return {label: 'See results', aria: 'See your results and the full board'}
  }
  if (g && g.history.length > 0) {
    return {label: 'Keep playing', aria: 'Continue your game'}
  }
  if (g) {
    const label = s.isCurrentDay
      ? 'Play today’s board'
      : `Play Day ${s.day}’s board`
    return {label, aria: label}
  }
  if (s.ask.open && s.ask.myAnswer === null) {
    return {
      label: 'Answer today’s question',
      aria: 'Open Agora to answer today’s question',
    }
  }
  return {label: 'Open Agora', aria: 'Open the Agora game'}
}

/** "Next board in 3h 12m" while the current day is open; null when not applicable. */
export function countdownText(s: StateRsp, now: number): string | null {
  if (
    !s.isCurrentDay ||
    !Number.isFinite(s.ask.closesAt) ||
    s.ask.closesAt <= 0
  ) {
    return null
  }
  const left = s.ask.closesAt - now
  return left > 0
    ? `Next board in ${formatCountdown(left)}`
    : 'Next board any moment now'
}

/** Teaser headline (seeded boards never claim the subreddit answered them). */
export function teaser(s: StateRsp): string {
  const g = s.guess
  if (g) {
    const n = g.tiles.length
    if (g.seeded) {
      return `Seeded board: can you guess the top ${n} answers to “${g.prompt}”?`
    }
    return `r/${s.subreddit} answered “${g.prompt}”. Can you guess the top ${n}?`
  }
  if (!s.ask.open) return `r/${s.subreddit} asked: “${s.ask.prompt}”`
  return `Today r/${s.subreddit} asks: “${s.ask.prompt}”`
}

/** True when the inline quick-answer form should be offered. */
export function canQuickAnswer(s: StateRsp): boolean {
  return s.isCurrentDay && s.ask.open && s.ask.myAnswer === null
}

export type AnswerCheck =
  | {ok: true; text: string}
  | {ok: false; message: string}

/** Client-side pre-check; the server applies the real filter. */
export function checkAnswer(raw: string): AnswerCheck {
  const text = raw.replace(/\s+/g, ' ').trim()
  if (!text) return {ok: false, message: 'Type an answer first.'}
  // Count code points like the server's filterAnswer (an emoji is one character).
  if ([...text].length > SPLASH_ANSWER_MAX) {
    return {
      ok: false,
      message: `Keep it under ${SPLASH_ANSWER_MAX + 1} characters.`,
    }
  }
  return {ok: true, text}
}

const answerErrors: Partial<Record<ErrorCode, string>> = {
  login_required: 'Log in to answer.',
  rate_limited: 'Slow down a little, then try again.',
  empty: 'Type an answer first.',
  too_long: 'That answer is too long.',
  blocked: 'That answer can’t be used. Try another.',
  closed: 'Answers for this day are closed.',
  already_answered: 'You’ve already answered today.',
}

export function answerErrorText(
  code: ErrorCode | undefined,
  fallback: string,
): string {
  return (
    (code && answerErrors[code]) ||
    fallback ||
    'Something went wrong. Try again.'
  )
}

/** "Answered “phone” · 58 answers so far" */
export function answeredText(answer: string, count: number): string {
  const tail = count > 0 ? ` · ${plural(count, 'answer')} so far` : ''
  return `Answered “${answer}”${tail}`
}

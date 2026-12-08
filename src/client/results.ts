import {showShareSheet} from '@devvit/web/client'
import type {GuessView, StreakView, YourAnswerView} from '../shared/api.ts'
import {motionReduced} from './board.ts'
import {clear, h, toast} from './dom.ts'
import {applyShareTransforms} from './features/registry.ts'

export type ShareArgs = {
  subreddit: string
  view: GuessView
  streak: StreakView
  postDay: number
}

export type ResultsArgs = ShareArgs & {
  yourAnswer: YourAnswerView | null
  justFinished: boolean
}

const CONFETTI_COUNT = 24
const CONFETTI_MS = 3000
const CONFETTI_COLORS = ['#c8553d', '#6b7f3a', '#d9a441', '#3d6f8e', '#f3ede2']

function foundCount(view: GuessView): number {
  return view.tiles.filter(t => t.found).length
}

// ---------- Adjusted final score ----------
// The leaderboard, stats and insights store the score after feature adjustments (hints −5 each,
// hard mode +25%, floored at 0). The results-polish feature hands that value in here so the
// results card and share text show the same number. Falls back to the raw board score.

/** postDay -> adjusted final score for the current player. */
const finalScores = new Map<number, number>()
let lastRender: {root: HTMLElement; args: ResultsArgs} | null = null

/** The score to display for a finished game: the adjusted one when known. */
export function displayScore(view: GuessView, postDay: number): number {
  if (view.status === 'playing') return view.score
  return finalScores.get(postDay) ?? view.score
}

/**
 * Records the adjusted final score of `postDay` (null forgets it) and re-renders the results
 * card if it is showing that day with a different number.
 */
export function setFinalScore(postDay: number, score: number | null): void {
  const before = finalScores.get(postDay)
  if (score === null || !Number.isFinite(score)) finalScores.delete(postDay)
  else finalScores.set(postDay, Math.max(0, Math.round(score)))
  if (finalScores.get(postDay) === before) return
  const last = lastRender
  if (!last || last.args.postDay !== postDay || !last.root.isConnected) return
  if (last.args.view.status === 'playing') return
  // The first render may still be waiting to play its grow-in: let the new one play it.
  const card = last.root.querySelector('.f-results-polish-animate')
  if (card && !card.classList.contains('f-results-polish-go')) {
    animatedDays.delete(postDay)
  }
  renderResults(last.root, {...last.args, justFinished: false})
}

export function buildShareText(args: ShareArgs): string {
  const {subreddit, view, streak, postDay} = args
  const score = displayScore(view, postDay)
  const adjusted = score !== view.score ? ` (board ${view.score})` : ''
  const lines = [
    `Agora r/${subreddit} · Day ${postDay}`,
    `${foundCount(view)}/${view.tiles.length} found · ${score} pts${adjusted}`,
  ]
  if (view.history.length > 0) {
    lines.push(view.history.map(r => (r === 'hit' ? '🟩' : '🟥')).join(''))
  }
  if (view.seeded) lines.push('Seeded board')
  if (streak.current >= 2) lines.push(`${streak.current}-day streak`)
  return applyShareTransforms(lines.join('\n'), args)
}

function fallbackCopy(text: string): boolean {
  const area = h('textarea', {
    attrs: {readonly: '', 'aria-hidden': 'true'},
  })
  area.value = text
  area.style.position = 'fixed'
  area.style.top = '0'
  area.style.left = '0'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  area.setSelectionRange(0, text.length)
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  area.remove()
  return ok
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Clipboard API blocked (e.g. iframe permissions); try the fallback.
  }
  return fallbackCopy(text)
}

function stat(value: string, label: string): HTMLElement {
  return h(
    'div',
    {class: 'stat'},
    h('div', {class: 'stat-value', text: value}),
    h('div', {class: 'stat-label', text: label}),
  )
}

function yourAnswerText(
  ans: YourAnswerView,
  subreddit: string,
  boardSize: number,
  seeded: boolean,
): string {
  // yourAnswer is the answer to the prompt that built this board, so the board's seeded flag applies.
  if (seeded) {
    return 'Yesterday’s board was seeded, so your answer wasn’t ranked.'
  }
  const quoted = `Your answer “${ans.answer}”`
  if (ans.rank === null) {
    return `${quoted} wasn’t ranked on yesterday’s board.`
  }
  if (ans.onBoard) {
    return `${quoted} was #${ans.rank} with ${ans.share}% of r/${subreddit}.`
  }
  return `${quoted} didn’t make the top ${boardSize} (${ans.share}%): a true original.`
}

function launchConfetti(): void {
  const layer = h('div', {attrs: {'aria-hidden': 'true'}})
  layer.style.position = 'fixed'
  layer.style.inset = '0'
  layer.style.pointerEvents = 'none'
  layer.style.overflow = 'hidden'
  layer.style.zIndex = '50'
  for (let i = 0; i < CONFETTI_COUNT; i++) {
    const piece = h('span', {class: 'confetti-piece'})
    // Deterministic spread: golden-ratio stepping gives an even, varied scatter.
    const x = ((i * 61.8) % 100).toFixed(1)
    piece.style.left = `${x}%`
    piece.style.animationDelay = `${(i % 6) * 0.12}s`
    piece.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length] ?? ''
    piece.style.transform = `rotate(${(i * 47) % 360}deg)`
    layer.append(piece)
  }
  document.body.append(layer)
  setTimeout(() => layer.remove(), CONFETTI_MS)
}

// ---------- Reddit-comment variant of the share text ----------

/** Escapes Reddit markdown in user/board text so it renders literally (incl. table pipes). */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/[\\`*_~^[\]()<>#|]/g, m => `\\${m}`)
    .replace(/!/g, '\\!')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Escapes characters that would start a markdown block at the beginning of a line. */
function escapeLineStart(line: string): string {
  return line.replace(
    /^(\s*)([#>*+-]|\d+[.)])/,
    (_m, sp: string, mark: string) => `${sp}\\${mark}`,
  )
}

/**
 * The result formatted as a Reddit comment: the (feature-transformed) share lines with hard line
 * breaks, then a markdown table of the board. Answer labels are spoiler-tagged (>!…!<) so the
 * comment does not spoil the board for players who have not finished yet.
 */
export function buildRedditComment(args: ShareArgs): string {
  const {view} = args
  const share = buildShareText(args)
    .split('\n')
    .map(l => escapeLineStart(l.trim()))
    .filter(l => l.length > 0)
  const rows = view.tiles.map(t => {
    const label =
      t.label === null ? '?' : `>!${escapeMarkdown(t.label) || '?'}!<`
    const pct = t.share === null ? '?' : `${t.share}%`
    return `|${t.rank}|${label}|${pct}|${t.found ? 'Yes' : ''}|`
  })
  const parts = [
    share.join('  \n'),
    `*“${escapeMarkdown(view.prompt)}”*`,
    ['|#|Answer|Share|Found|', '|:-:|:-|-:|:-:|', ...rows].join('\n'),
  ]
  if (view.seeded) {
    parts.push('^(Seeded board: sample answers, not real votes.)')
  }
  return parts.join('\n\n')
}

// ---------- Animations ----------

/** Pages that have already played the results grow-in, so re-renders don't replay it. */
const animatedDays = new Set<number>()
const COUNT_UP_MS = 900

/** Runs `start` once the element scrolls into view (or immediately without IntersectionObserver). */
function whenVisible(el: HTMLElement, start: () => void): void {
  if (typeof IntersectionObserver !== 'function') {
    requestAnimationFrame(start)
    return
  }
  const io = new IntersectionObserver(
    entries => {
      if (!entries.some(e => e.isIntersecting)) return
      io.disconnect()
      start()
    },
    {threshold: 0.25},
  )
  io.observe(el)
}

/** Animates the text of `el` from 0 to `target` (ease-out cubic). */
function countUp(el: HTMLElement, target: number): void {
  if (target <= 0) {
    el.textContent = String(target)
    return
  }
  el.textContent = '0'
  let t0: number | null = null
  const step = (now: number): void => {
    if (!el.isConnected) return
    if (t0 === null) t0 = now
    const p = Math.min(1, (now - t0) / COUNT_UP_MS)
    const eased = 1 - (1 - p) ** 3
    el.textContent = String(Math.round(target * eased))
    if (p < 1) requestAnimationFrame(step)
  }
  requestAnimationFrame(step)
}

/** A number that can count up; screen readers get the final value only. */
function counter(
  value: number,
  cls: string,
): {el: HTMLElement; anim: HTMLElement} {
  const anim = h('span', {
    class: 'f-results-polish-count',
    text: String(value),
    attrs: {'aria-hidden': 'true'},
  })
  const el = h(
    'span',
    {class: cls},
    anim,
    h('span', {class: 'visually-hidden', text: String(value)}),
  )
  return {el, anim}
}

// ---------- Bar chart ----------

// ---------- Share actions ----------

function shareButtons(shareText: string, comment: string): HTMLElement {
  let busy = false
  const shareBtn = h('button', {
    class: 'btn btn-primary',
    text: 'Share',
    attrs: {type: 'button'},
  })
  shareBtn.addEventListener('click', () => {
    if (busy) return
    busy = true
    shareBtn.disabled = true
    // showShareSheet opens the native sheet on mobile and copies a link on desktop.
    showShareSheet({title: 'My Agora result', text: shareText.slice(0, 1000)})
      .catch(async (err: unknown) => {
        console.warn('share sheet unavailable, copying instead', err)
        const ok = await copyText(shareText)
        toast(
          ok
            ? 'Copied. Paste it anywhere.'
            : 'Couldn’t share. Select the text above instead.',
        )
      })
      .finally(() => {
        busy = false
        shareBtn.disabled = false
      })
  })

  const copyBtn = h('button', {
    class: 'btn btn-ghost',
    text: 'Copy result',
    attrs: {type: 'button'},
    on: {
      click: () => {
        void copyText(shareText).then(ok => {
          toast(
            ok
              ? 'Copied. Paste it in the comments.'
              : 'Couldn’t copy. Select the text above instead.',
          )
        })
      },
    },
  })

  const commentBtn = h('button', {
    class: 'btn btn-ghost',
    text: 'Copy for Reddit',
    attrs: {
      type: 'button',
      title: 'Markdown table with spoiler-tagged answers',
    },
    on: {
      click: () => {
        void copyText(comment).then(ok => {
          toast(
            ok
              ? 'Copied with a board table. Answers are spoiler-tagged.'
              : 'Couldn’t copy the comment.',
          )
        })
      },
    },
  })

  return h(
    'div',
    {class: 'f-results-polish-actions'},
    shareBtn,
    copyBtn,
    commentBtn,
  )
}

export function renderResults(root: HTMLElement, args: ResultsArgs): void {
  const {subreddit, view, streak, yourAnswer, justFinished, postDay} = args
  const won = view.status === 'won'
  const found = foundCount(view)
  const total = view.tiles.length
  const shareText = buildShareText(args)
  const comment = buildRedditComment(args)
  const animate = !animatedDays.has(postDay) && !motionReduced()
  animatedDays.add(postDay)
  lastRender = {root, args}
  const score = displayScore(view, postDay)

  clear(root)

  const heroScore = counter(score, 'f-results-polish-hero-score')
  const hero = h(
    'div',
    {class: 'results-hero'},
    h('h2', {
      class: 'card-title',
      text: won ? 'Perfect board' : 'Game over',
    }),
    h(
      'p',
      {class: 'card-sub'},
      won
        ? `You found all ${total} answers · `
        : `You found ${found}/${total} · `,
      heroScore.el,
      ' pts',
    ),
    score !== view.score
      ? h('p', {
          class: 'muted',
          text: `Board score ${view.score} pts, adjusted by bonuses and penalties.`,
        })
      : null,
  )

  const stats = h(
    'div',
    {class: 'row'},
    stat(String(streak.current), 'Streak'),
    stat(String(streak.best), 'Best streak'),
  )

  const recap = yourAnswer
    ? h('p', {
        class: 'your-answer',
        text: yourAnswerText(yourAnswer, subreddit, total, view.seeded),
      })
    : null

  const card = h(
    'div',
    {class: 'card stack'},
    hero,
    stats,
    shareButtons(shareText, comment),
    recap,
  )
  root.append(card)

  if (animate) {
    card.classList.add('f-results-polish-animate')
    whenVisible(card, () => {
      countUp(heroScore.anim, score)
      requestAnimationFrame(() => card.classList.add('f-results-polish-go'))
    })
  }

  if (justFinished && won && !motionReduced()) launchConfetti()
}

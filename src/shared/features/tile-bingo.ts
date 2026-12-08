// Tile bingo (feature "tile-bingo"): a 4x4 card of small in-game feats per ISO week (UTC), the
// same card for everyone, drawn deterministically from a pool of 20. Squares are marked on the
// server when a finished game or an answer achieves them. Contract for GET api/f/tile-bingo/card,
// StateRsp.extras['tile-bingo'] and GuessRsp.extras['tile-bingo'] (finish).

import type {GuessView} from '../api.ts'
import {hash32, isoWeekKey} from './weekly-challenge.ts'

export const TileBingoEndpoint = {
  Card: 'api/f/tile-bingo/card',
} as const

export const BINGO_SIZE = 4
export const BINGO_SQUARES = BINGO_SIZE * BINGO_SIZE

export type BingoSquareId =
  | 'top1'
  | 'last'
  | 'flawless'
  | 'answer'
  | 'morning'
  | 'evening'
  | 'first-hit'
  | 'clear'
  | 'find6'
  | 'top3'
  | 'clutch'
  | 'run4'
  | 'score80'
  | 'weekend'
  | 'games3'
  | 'games5'
  | 'deep'
  | 'comeback'
  | 'niche'
  | 'streak3'

export type BingoSquareDef = {id: BingoSquareId; icon: string; label: string}

export const BINGO_POOL: readonly BingoSquareDef[] = [
  {id: 'top1', icon: '🥇', label: 'Find a #1 answer'},
  {id: 'last', icon: '🧭', label: 'Find the last answer on a board'},
  {id: 'flawless', icon: '💎', label: 'Clear a board with 0 strikes'},
  {id: 'answer', icon: '✍️', label: 'Answer a daily prompt'},
  {id: 'morning', icon: '🌅', label: 'Finish a game before noon UTC'},
  {id: 'evening', icon: '🌙', label: 'Finish a game after 18:00 UTC'},
  {id: 'first-hit', icon: '🎯', label: 'Make your first guess a hit'},
  {id: 'clear', icon: '🏛️', label: 'Clear a whole board'},
  {id: 'find6', icon: '🔎', label: 'Find 6 answers in one game'},
  {id: 'top3', icon: '🏆', label: 'Find the top 3 in one game'},
  {id: 'clutch', icon: '⚡', label: 'Find an answer on your last strike'},
  {id: 'run4', icon: '🔗', label: 'Find 4 answers in a row'},
  {id: 'score80', icon: '📈', label: 'Score 80 or more'},
  {id: 'weekend', icon: '🌤️', label: 'Finish a game on the weekend'},
  {id: 'games3', icon: '🏁', label: 'Finish 3 games this week'},
  {id: 'games5', icon: '🗓️', label: 'Finish 5 games this week'},
  {id: 'deep', icon: '🪜', label: 'Find an answer ranked #6 or lower'},
  {id: 'comeback', icon: '🛟', label: 'Clear a board after 2 strikes'},
  {id: 'niche', icon: '🔬', label: 'Find an answer under 5%'},
  {id: 'streak3', icon: '🔥', label: 'Play 3 days in a row'},
]

export function isBingoSquareId(v: unknown): v is BingoSquareId {
  return typeof v === 'string' && BINGO_POOL.some(s => s.id === v)
}

/** The week's card: 16 pool squares in a seeded order (row by row). */
export function bingoCardFor(ms: number): BingoSquareDef[] {
  const week = isoWeekKey(ms)
  const order = [...BINGO_POOL]
  let seed = hash32(`agora:tile-bingo:${week}`)
  for (let i = order.length - 1; i > 0; i--) {
    seed = hash32(`${seed}:${i}`)
    const j = seed % (i + 1)
    ;[order[i], order[j]] = [
      order[j] as BingoSquareDef,
      order[i] as BingoSquareDef,
    ]
  }
  return order.slice(0, BINGO_SQUARES)
}

/** Every line on the card: rows, columns, then the two diagonals (cell indices). */
export const BINGO_LINES: readonly (readonly number[])[] = (() => {
  const n = BINGO_SIZE
  const lines: number[][] = []
  for (let r = 0; r < n; r++)
    lines.push(Array.from({length: n}, (_, c) => r * n + c))
  for (let c = 0; c < n; c++)
    lines.push(Array.from({length: n}, (_, r) => r * n + c))
  lines.push(Array.from({length: n}, (_, i) => i * n + i))
  lines.push(Array.from({length: n}, (_, i) => i * n + (n - 1 - i)))
  return lines
})()

/** Indices (into BINGO_LINES) of complete lines. */
export function completedLines(marked: readonly boolean[]): number[] {
  const out: number[] = []
  BINGO_LINES.forEach((line, i) => {
    if (line.every(c => marked[c] === true)) out.push(i)
  })
  return out
}

/** "Row 2", "Column 1", "Diagonal". */
export function lineName(index: number): string {
  if (index < BINGO_SIZE) return `Row ${index + 1}`
  if (index < 2 * BINGO_SIZE) return `Column ${index - BINGO_SIZE + 1}`
  return 'Diagonal'
}

function longestHitRun(history: readonly ('hit' | 'miss')[]): number {
  let best = 0
  let run = 0
  for (const h of history) {
    run = h === 'hit' ? run + 1 : 0
    best = Math.max(best, run)
  }
  return best
}

/** True when some hit came with exactly one strike left. */
function clutchHit(
  history: readonly ('hit' | 'miss')[],
  strikesMax: number,
): boolean {
  let misses = 0
  for (const h of history) {
    if (h === 'miss') misses++
    else if (strikesMax >= 1 && misses === strikesMax - 1) return true
  }
  return false
}

export type BingoGameFacts = {
  view: Pick<
    GuessView,
    'status' | 'strikes' | 'strikesMax' | 'tiles' | 'history'
  >
  /** Final score after adjustments. */
  score: number
  /** Finish time (epoch ms). */
  at: number
  streak: number
  /** Games finished this week, this one included. */
  gamesThisWeek: number
}

/** Squares one finished game achieves ('answer' comes from the answer hook only). */
export function featsOfGame(f: BingoGameFacts): Set<BingoSquareId> {
  const out = new Set<BingoSquareId>()
  const v = f.view
  const n = v.tiles.length
  const found = v.tiles.filter(t => t.found)
  const has = (rank: number) => found.some(t => t.rank === rank)
  const won = v.status === 'won'
  const hour = new Date(f.at).getUTCHours()
  const weekday = new Date(f.at).getUTCDay()
  if (v.status === 'playing' || n === 0) return out
  if (has(1)) out.add('top1')
  if (has(n)) out.add('last')
  if (won && v.strikes === 0) out.add('flawless')
  if (hour < 12) out.add('morning')
  if (hour >= 18) out.add('evening')
  if (v.history[0] === 'hit') out.add('first-hit')
  if (won) out.add('clear')
  if (found.length >= 6) out.add('find6')
  if ([1, 2, 3].filter(r => r <= n).every(has)) out.add('top3')
  if (clutchHit(v.history, v.strikesMax)) out.add('clutch')
  if (longestHitRun(v.history) >= Math.min(4, n)) out.add('run4')
  if (f.score >= 80) out.add('score80')
  if (weekday === 0 || weekday === 6) out.add('weekend')
  if (f.gamesThisWeek >= 3) out.add('games3')
  if (f.gamesThisWeek >= 5) out.add('games5')
  if (found.some(t => t.rank >= 6)) out.add('deep')
  if (won && v.strikes >= 2) out.add('comeback')
  if (found.some(t => t.share !== null && t.share < 5)) out.add('niche')
  if (f.streak >= 3) out.add('streak3')
  return out
}

// ------------------------------------------------------------------ contract

export type BingoSquare = {
  id: BingoSquareId
  icon: string
  label: string
  /** Epoch ms when marked; null while open. */
  markedAt: number | null
}

export type BingoCard = {
  week: string
  /** Row by row, BINGO_SQUARES long. */
  squares: BingoSquare[]
  /** Indices into BINGO_LINES of complete lines. */
  lines: number[]
  marked: number
  /** Next Monday 00:00 UTC. */
  endsAt: number
}

export type TileBingoRsp = {card: BingoCard}

/** StateRsp extras ({card}) and finish extras (with what this game marked). */
export type TileBingoExtras = {
  card: BingoCard
  newSquares: BingoSquareId[]
  /** Lines completed by this request. */
  newLines: number[]
}

export function isTileBingoExtras(v: unknown): v is TileBingoExtras {
  if (!v || typeof v !== 'object') return false
  const c = (v as TileBingoExtras).card
  return (
    !!c &&
    typeof c === 'object' &&
    Array.isArray(c.squares) &&
    Array.isArray(c.lines) &&
    Array.isArray((v as TileBingoExtras).newSquares)
  )
}

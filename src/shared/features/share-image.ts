// Feature "share-image": a spoiler-free PNG of the player's result drawn with <canvas> (prompt,
// board of found/missed tiles without labels, the hit/miss guess grid, score, rank, subreddit,
// Agora branding). Contract for GET api/f/share-image/card and the extras payload in
// StateRsp.extras['share-image'] / GuessRsp.extras['share-image'] (finish hook), plus the pure
// layout code: layoutShareImage() turns a model into a flat list of draw ops, which the client
// replays on a canvas. Keeping layout here makes it testable in node without a DOM.
import {plural} from '../util.ts'

export const SHARE_IMAGE_ID = 'share-image'

export const ShareImageEndpoint = {
  /** GET: the caller's trusted final score + rank on the viewed post (finished games only). */
  Card: 'api/f/share-image/card',
} as const

/** StateRsp.extras['share-image'], GuessRsp.extras['share-image'] and the Card response. */
export type ShareImageExtras = {
  /** Post day the numbers belong to. */
  day: number
  /** Score stored on the post leaderboard (after hints / hard mode...); null if unknown. */
  finalScore: number | null
  /** 1-based rank on the post leaderboard; null if not on it. */
  rank: number | null
  /** Players who finished this post's game. */
  players: number
}
export type ShareImageCardRsp = ShareImageExtras

// ------------------------------------------------------------------ model

export type ShareImageInput = {
  subreddit: string
  day: number
  prompt: string
  tiles: readonly {rank: number; found: boolean}[]
  history: readonly ('hit' | 'miss')[]
  status: 'playing' | 'won' | 'lost'
  /** Score to show (adjusted final score when known). */
  score: number
  /** Raw board score (sum of found shares). */
  boardScore: number
  seeded: boolean
  streak: number
  rank: number | null
  players: number
}

export type ShareImageModel = {
  brand: string
  subreddit: string
  dayText: string
  prompt: string
  /** One entry per board tile, in rank order. */
  board: {rank: number; found: boolean}[]
  history: ('hit' | 'miss')[]
  headline: string
  stats: {value: string; label: string}[]
  footer: string
  seeded: boolean
}

/** Longest prompt drawn; longer prompts are cut with an ellipsis. */
export const SHARE_IMAGE_PROMPT_MAX = 160
/** Most guess squares drawn (a game has few; this guards against bad data). */
export const SHARE_IMAGE_HISTORY_MAX = 40
/** Most board tiles drawn. */
export const SHARE_IMAGE_TILES_MAX = 12

/** Lowercase subreddit name safe for text and file names ("" for junk). */
export function cleanSubreddit(name: string): string {
  if (typeof name !== 'string') return ''
  return name
    .replace(/^\/?r\//i, '')
    .replace(/[^A-Za-z0-9_]/g, '')
    .slice(0, 21)
}

function cleanText(text: string, max: number): string {
  if (typeof text !== 'string') return ''
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  if (chars.length <= max) return flat
  return `${chars
    .slice(0, max - 1)
    .join('')
    .trimEnd()}…`
}

function int(n: number, fallback = 0): number {
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback
}

export function buildShareImageModel(input: ShareImageInput): ShareImageModel {
  const sub = cleanSubreddit(input.subreddit)
  const board = input.tiles
    .slice(0, SHARE_IMAGE_TILES_MAX)
    .map(t => ({rank: int(t.rank), found: t.found === true}))
  const history = input.history
    .filter(r => r === 'hit' || r === 'miss')
    .slice(0, SHARE_IMAGE_HISTORY_MAX)
  const found = board.filter(t => t.found).length
  const score = int(input.score)
  const headline =
    input.status === 'won'
      ? 'Board cleared!'
      : input.status === 'lost'
        ? found === 0
          ? 'Tough crowd today'
          : `Found ${found} of ${board.length}`
        : 'Still playing'
  const stats: ShareImageModel['stats'] = [
    {value: String(score), label: score === 1 ? 'point' : 'points'},
    {value: `${found}/${board.length}`, label: 'found'},
  ]
  const rank = input.rank === null ? null : int(input.rank)
  const players = int(input.players)
  if (rank !== null && rank > 0 && players > 0) {
    stats.push({
      value: `#${rank}`,
      label: `of ${plural(players, 'player', 'players')}`,
    })
  } else if (int(input.streak) >= 2) {
    stats.push({value: String(int(input.streak)), label: 'day streak'})
  }
  return {
    brand: 'Agora',
    subreddit: sub ? `r/${sub}` : 'Reddit',
    dayText: `Day ${int(input.day)}`,
    prompt: cleanText(input.prompt, SHARE_IMAGE_PROMPT_MAX),
    board,
    history,
    headline,
    stats,
    footer: sub ? `Play Agora daily on r/${sub}` : 'Play Agora daily on Reddit',
    seeded: input.seeded === true,
  }
}

/** Text alternative for the image (preview alt / screen readers). */
export function shareImageAltText(m: ShareImageModel): string {
  const hits = m.history.filter(r => r === 'hit').length
  const misses = m.history.length - hits
  const stats = m.stats.map(s => `${s.value} ${s.label}`).join(', ')
  const parts = [
    `Agora ${m.subreddit}, ${m.dayText}.`,
    m.prompt ? `Prompt: “${m.prompt}”.` : '',
    `${m.headline}.`,
    `${stats}.`,
    m.history.length > 0
      ? `${plural(hits, 'hit', 'hits')} and ${plural(misses, 'miss', 'misses')}.`
      : 'No guesses.',
    m.seeded ? 'Seeded board.' : '',
  ]
  return parts.filter(Boolean).join(' ')
}

/** "agora-r-funny-day-12.png" */
export function shareImageFileName(subreddit: string, day: number): string {
  const sub = cleanSubreddit(subreddit).toLowerCase()
  return `agora-${sub ? `r-${sub}-` : ''}day-${int(day)}.png`
}

// ------------------------------------------------------------------ palette

export type ShareImagePalette = {
  bg: string
  card: string
  line: string
  ink: string
  muted: string
  accent: string
  hit: string
  miss: string
  tileFound: string
  tileFoundInk: string
  tileHidden: string
  tileHiddenInk: string
}

/** Colours mirror public/styles.css (light and dark); colour-blind swaps hit/miss for blue/orange. */
export function shareImagePalette(
  theme: 'light' | 'dark',
  colorblind: boolean,
): ShareImagePalette {
  const dark = theme === 'dark'
  const base: ShareImagePalette = dark
    ? {
        bg: '#0f1113',
        card: '#171a1d',
        line: '#2a2f34',
        ink: '#e8eaed',
        muted: '#8f969e',
        accent: '#3fb59d',
        hit: '#3fb59d',
        miss: '#f07167',
        tileFound: '#3fb59d',
        tileFoundInk: '#06201a',
        tileHidden: '#1e2226',
        tileHiddenInk: '#8f969e',
      }
    : {
        bg: '#f1f2f4',
        card: '#ffffff',
        line: '#e1e4e8',
        ink: '#15181d',
        muted: '#646b75',
        accent: '#0d6b5b',
        hit: '#0d6b5b',
        miss: '#b42318',
        tileFound: '#0d6b5b',
        tileFoundInk: '#ffffff',
        tileHidden: '#f5f6f8',
        tileHiddenInk: '#646b75',
      }
  if (!colorblind) return base
  return dark
    ? {...base, hit: '#6fa8dc', miss: '#f0a040', tileFound: '#6fa8dc'}
    : {
        ...base,
        hit: '#2f6f9e',
        miss: '#d07a00',
        tileFound: '#2f6f9e',
      }
}

// ------------------------------------------------------------------ layout

export type FontSpec = {
  family: 'serif' | 'sans'
  size: number
  weight: 400 | 600 | 700
  italic?: boolean
}

export type DrawOp =
  | {
      op: 'rect'
      x: number
      y: number
      w: number
      h: number
      r: number
      fill?: string
      stroke?: string
      lineWidth?: number
    }
  | {
      op: 'text'
      x: number
      y: number
      text: string
      font: FontSpec
      fill: string
      align: 'left' | 'center' | 'right'
    }

export type Measure = (text: string, font: FontSpec) => number

export const SHARE_IMAGE_WIDTH = 1080
const PAD = 64
const INNER = 56
const PROMPT_MAX_LINES = 4

/** Splits text into lines no wider than maxWidth (long words are hard-broken); ellipsis past maxLines. */
export function wrapText(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
  maxLines: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  const lines: string[] = []
  let cur = ''
  const pushWord = (word: string) => {
    // Hard-break a word wider than a whole line.
    let rest = word
    while (measure(rest) > maxWidth && Array.from(rest).length > 1) {
      const chars = Array.from(rest)
      let n = chars.length - 1
      while (n > 1 && measure(chars.slice(0, n).join('')) > maxWidth) n--
      lines.push(chars.slice(0, n).join(''))
      rest = chars.slice(n).join('')
    }
    cur = rest
  }
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w
    if (measure(next) <= maxWidth) {
      cur = next
      continue
    }
    if (cur) lines.push(cur)
    cur = ''
    pushWord(w)
  }
  if (cur) lines.push(cur)
  if (maxLines < 1) return []
  if (lines.length <= maxLines) return lines
  const kept = lines.slice(0, maxLines)
  let last = `${kept[maxLines - 1] ?? ''}…`
  while (measure(last) > maxWidth && Array.from(last).length > 1) {
    const chars = Array.from(last)
    last = `${chars
      .slice(0, chars.length - 2)
      .join('')
      .trimEnd()}…`
  }
  kept[maxLines - 1] = last
  return kept
}

/** Items per row that fit `width` with cells of `cell` and `gap`, at most `max`. */
export function perRow(
  width: number,
  cell: number,
  gap: number,
  max: number,
): number {
  const fit = Math.floor((width + gap) / (cell + gap))
  return Math.max(1, Math.min(max, fit))
}

/**
 * Lays the image out top to bottom. Returns the canvas height and the ops to draw, in order.
 * Pure: `measure` comes from the canvas on the client and from a stub in tests.
 */
export function layoutShareImage(
  m: ShareImageModel,
  pal: ShareImagePalette,
  measure: Measure,
): {width: number; height: number; ops: DrawOp[]} {
  const W = SHARE_IMAGE_WIDTH
  const left = PAD + INNER
  const right = W - PAD - INNER
  const inner = right - left
  const ops: DrawOp[] = []
  const text = (
    s: string,
    x: number,
    y: number,
    font: FontSpec,
    fill: string,
    align: 'left' | 'center' | 'right' = 'left',
  ) => ops.push({op: 'text', x, y, text: s, font, fill, align})

  let y = PAD + INNER
  // Header: brand + subreddit/day.
  const brandFont: FontSpec = {family: 'serif', size: 56, weight: 700}
  const metaFont: FontSpec = {family: 'sans', size: 30, weight: 600}
  text(m.brand, left, y + 50, brandFont, pal.accent)
  const meta = `${m.subreddit} · ${m.dayText}`
  const brandW = measure(m.brand, brandFont)
  const metaMax = inner - brandW - 24
  const metaLines = wrapText(meta, metaMax, s => measure(s, metaFont), 1)
  text(metaLines[0] ?? '', right, y + 46, metaFont, pal.muted, 'right')
  y += 76
  ops.push({op: 'rect', x: left, y, w: inner, h: 4, r: 2, fill: pal.accent})
  y += 4 + 44

  // Prompt.
  if (m.prompt) {
    const pFont: FontSpec = {
      family: 'serif',
      size: 50,
      weight: 600,
      italic: true,
    }
    const lines = wrapText(
      `“${m.prompt}”`,
      inner,
      s => measure(s, pFont),
      PROMPT_MAX_LINES,
    )
    for (const line of lines) {
      text(line, left, y + 50, pFont, pal.ink)
      y += 64
    }
    y += 24
  }

  const labelFont: FontSpec = {family: 'sans', size: 24, weight: 700}
  // Board: found/missed tiles, ranks only (spoiler-free).
  if (m.board.length > 0) {
    text('THE BOARD', left, y + 24, labelFont, pal.muted)
    y += 44
    const cols =
      m.board.length <= 4 ? m.board.length : Math.ceil(m.board.length / 2)
    const gap = 16
    const cellW = Math.floor((inner - gap * (cols - 1)) / cols)
    const cellH = 88
    const rankFont: FontSpec = {family: 'serif', size: 36, weight: 700}
    m.board.forEach((t, i) => {
      const cx = left + (i % cols) * (cellW + gap)
      const cy = y + Math.floor(i / cols) * (cellH + gap)
      ops.push({
        op: 'rect',
        x: cx,
        y: cy,
        w: cellW,
        h: cellH,
        r: 14,
        fill: t.found ? pal.tileFound : pal.tileHidden,
        stroke: t.found ? undefined : pal.line,
        lineWidth: 3,
      })
      text(
        t.found ? `#${t.rank} ✓` : `#${t.rank}`,
        cx + cellW / 2,
        cy + cellH / 2 + 13,
        rankFont,
        t.found ? pal.tileFoundInk : pal.tileHiddenInk,
        'center',
      )
    })
    const rows = Math.ceil(m.board.length / cols)
    y += rows * cellH + (rows - 1) * gap + 40
  }

  // Guess grid.
  text('GUESSES', left, y + 24, labelFont, pal.muted)
  y += 44
  if (m.history.length === 0) {
    text(
      'No guesses',
      left,
      y + 34,
      {family: 'sans', size: 32, weight: 400},
      pal.muted,
    )
    y += 56
  } else {
    const cell = 64
    const gap = 12
    const n = perRow(inner, cell, gap, 12)
    m.history.forEach((r, i) => {
      ops.push({
        op: 'rect',
        x: left + (i % n) * (cell + gap),
        y: y + Math.floor(i / n) * (cell + gap),
        w: cell,
        h: cell,
        r: 12,
        fill: r === 'hit' ? pal.hit : pal.miss,
      })
    })
    const rows = Math.ceil(m.history.length / n)
    y += rows * cell + (rows - 1) * gap
  }
  y += 48

  // Stats.
  ops.push({op: 'rect', x: left, y, w: inner, h: 2, r: 1, fill: pal.line})
  y += 32
  text(
    m.headline,
    left,
    y + 40,
    {family: 'serif', size: 40, weight: 700},
    pal.ink,
  )
  y += 72
  const colW = inner / Math.max(1, m.stats.length)
  const valueFont: FontSpec = {family: 'serif', size: 72, weight: 700}
  const statLabelFont: FontSpec = {family: 'sans', size: 26, weight: 600}
  m.stats.forEach((s, i) => {
    const cx = left + colW * i + colW / 2
    const v =
      wrapText(s.value, colW - 16, t => measure(t, valueFont), 1)[0] ?? ''
    const l =
      wrapText(s.label, colW - 16, t => measure(t, statLabelFont), 1)[0] ?? ''
    text(v, cx, y + 70, valueFont, pal.accent, 'center')
    text(l, cx, y + 112, statLabelFont, pal.muted, 'center')
  })
  y += 140

  // Footer.
  const footFont: FontSpec = {family: 'sans', size: 26, weight: 400}
  if (m.seeded) {
    text(
      'Seeded board: sample answers, not real votes',
      left,
      y + 30,
      footFont,
      pal.muted,
    )
    y += 44
  }
  y += 12
  text(m.footer, left, y + 30, {family: 'sans', size: 28, weight: 600}, pal.ink)
  y += 44
  y += INNER

  const height = Math.ceil(y + PAD)
  // Background + card go first.
  ops.unshift(
    {op: 'rect', x: 0, y: 0, w: W, h: height, r: 0, fill: pal.bg},
    {
      op: 'rect',
      x: PAD,
      y: PAD,
      w: W - PAD * 2,
      h: y - PAD,
      r: 32,
      fill: pal.card,
      stroke: pal.line,
      lineWidth: 3,
    },
  )
  return {width: W, height, ops}
}

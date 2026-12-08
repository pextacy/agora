// Mod export (feature "mod-export"): moderators export one day's board as CSV: rank, label,
// share, answer count, players who found the tile and find rate, plus a day summary (players,
// finish rate). Aggregates only: no usernames, no raw answers. Contract for GET
// api/f/mod-export/board and the pure CSV builder shared by server, client and tests.

export const MOD_EXPORT_ID = 'mod-export'

export const ModExportEndpoint = {
  /** GET ?day=N (post day, 1..current) -> ModExportRsp (moderators only). */
  Board: 'api/f/mod-export/board',
} as const

export type ExportRow = {
  rank: number
  label: string
  /** Percent of the day's answers. */
  share: number
  /** Answers in this group. */
  answers: number
  /** Players who found this tile. */
  foundBy: number
  /** foundBy as a percent of counted finishers, one decimal; null with no finishers. */
  findRate: number | null
}

export type ExportSummary = {
  /** Post day the board was played on ("Day N"). */
  day: number
  prompt: string
  seeded: boolean
  /** Answers that built the board. */
  totalAnswers: number
  /** Players who started the board (finished or still playing), when known. */
  players: number
  /** Players who finished it. */
  finishers: number
  /** finishers / players as a percent, one decimal; null when players is 0. */
  finishRate: number | null
}

export type ModExportRsp = {
  summary: ExportSummary
  rows: ExportRow[]
  csv: string
  filename: string
}

export type ModExportExtras = {isMod: boolean}

export function isModExportExtras(v: unknown): v is ModExportExtras {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as {isMod?: unknown}).isMod === 'boolean'
  )
}

export const EXPORT_HEADER = [
  'rank',
  'label',
  'share_pct',
  'answer_count',
  'found_by',
  'find_rate_pct',
] as const

export const SUMMARY_HEADER = [
  'day',
  'prompt',
  'seeded',
  'total_answers',
  'players',
  'finishers',
  'finish_rate_pct',
] as const

export const round1 = (n: number) => Math.round(n * 10) / 10

/** Percent with one decimal, or null when the denominator is 0. */
export function pct(part: number, whole: number): number | null {
  if (!(whole > 0)) return null
  return round1((Math.max(0, part) / whole) * 100)
}

/**
 * One CSV cell. Quotes when needed, and defuses spreadsheet formulas: labels come from players,
 * so a leading = + - @ (or tab / CR) is prefixed with an apostrophe.
 */
export function csvCell(v: string | number | boolean | null): string {
  if (v === null) return ''
  let s = String(v)
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** CSV: tile table, a blank line, then a one-row day summary. "\n" line ends. */
export function exportCsv(
  rows: readonly ExportRow[],
  summary: ExportSummary,
): string {
  const lines = [EXPORT_HEADER.join(',')]
  for (const r of rows) {
    lines.push(
      [r.rank, r.label, r.share, r.answers, r.foundBy, r.findRate]
        .map(csvCell)
        .join(','),
    )
  }
  lines.push('')
  lines.push(SUMMARY_HEADER.join(','))
  lines.push(
    [
      summary.day,
      summary.prompt,
      summary.seeded,
      summary.totalAnswers,
      summary.players,
      summary.finishers,
      summary.finishRate,
    ]
      .map(csvCell)
      .join(','),
  )
  return `${lines.join('\n')}\n`
}

export function exportFilename(subreddit: string, day: number): string {
  const sub = subreddit.replace(/[^A-Za-z0-9_]/g, '') || 'agora'
  return `agora-${sub}-day-${day}.csv`
}

/** data: URL for a download link (works without blob URLs). */
export function csvDataUrl(csv: string): string {
  return `data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`
}

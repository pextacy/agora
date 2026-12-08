// Feature "board-records": subreddit-wide records about boards, not players: most answers in a
// day, strongest consensus (highest #1 share), most split board (lowest #1 share), highest
// average score and hardest board (lowest average score). Updated at rollover; averages come
// from finishes counted while the board's post was live. Contract for GET
// api/f/board-records/records and StateRsp.extras['board-records'].

export const BOARD_RECORDS_ID = 'board-records'

export const BoardRecordsEndpoint = {
  Records: 'api/f/board-records/records',
} as const

export const BOARD_RECORD_KINDS = [
  'mostAnswers',
  'strongestConsensus',
  'mostSplit',
  'highestAverage',
  'hardest',
] as const

export type BoardRecordKind = (typeof BOARD_RECORD_KINDS)[number]

/** Finishes a board needs before its average score can set a record. */
export const MIN_PLAYERS_FOR_AVERAGE = 5
/** Visible tiles a board needs to count as "split" (a 2-tile board is not a split crowd). */
export const MIN_TILES_FOR_SPLIT = 4

export type BoardRecordMeta = {
  icon: string
  label: string
  blurb: string
  /** 'max' keeps the highest value, 'min' the lowest. */
  best: 'max' | 'min'
}

export const BOARD_RECORD_META: Readonly<
  Record<BoardRecordKind, BoardRecordMeta>
> = {
  mostAnswers: {
    icon: '🗳️',
    label: 'Most answers in a day',
    blurb: 'The question that got the most answers.',
    best: 'max',
  },
  strongestConsensus: {
    icon: '🤝',
    label: 'Strongest consensus',
    blurb: 'The biggest share any #1 answer has taken.',
    best: 'max',
  },
  mostSplit: {
    icon: '🧩',
    label: 'Most split board',
    blurb: 'The smallest #1 share: nobody agreed.',
    best: 'min',
  },
  highestAverage: {
    icon: '🎯',
    label: 'Highest average score',
    blurb: `The board players read best (at least ${MIN_PLAYERS_FOR_AVERAGE} players).`,
    best: 'max',
  },
  hardest: {
    icon: '🧱',
    label: 'Hardest board',
    blurb: `The lowest average score (at least ${MIN_PLAYERS_FOR_AVERAGE} players).`,
    best: 'min',
  },
}

export function isBoardRecordKind(v: unknown): v is BoardRecordKind {
  return (
    typeof v === 'string' &&
    (BOARD_RECORD_KINDS as readonly string[]).includes(v)
  )
}

export type BoardRecordView = {
  kind: BoardRecordKind
  /** Null when nobody set this record yet. */
  value: number | null
  /** Board day (the day the question was asked). */
  day: number | null
  prompt: string | null
  /** The #1 answer (consensus / split), only once the board is fully public. */
  topLabel: string | null
  /** Players behind an average record. */
  players: number | null
  /** Set by the last rollover. */
  fresh: boolean
}

export type BoardRecordsRsp = {records: BoardRecordView[]}

/** StateRsp.extras['board-records']: records the last rollover set (hub badge). */
export type BoardRecordsExtras = {fresh: number}

/** "1,234 answers", "41%", "62.5 pts". */
export function formatRecordValue(kind: BoardRecordKind, v: number): string {
  switch (kind) {
    case 'mostAnswers':
      return `${v.toLocaleString('en-US')} answer${v === 1 ? '' : 's'}`
    case 'strongestConsensus':
    case 'mostSplit':
      return `${v}% for #1`
    default:
      return `${v.toLocaleString('en-US', {maximumFractionDigits: 1})} pts average`
  }
}

/** True when `next` beats `prev` for this kind (ties keep the older record). */
export function beats(
  kind: BoardRecordKind,
  next: number,
  prev: number | null,
): boolean {
  if (!Number.isFinite(next)) return false
  if (prev === null) return true
  return BOARD_RECORD_META[kind].best === 'max' ? next > prev : next < prev
}

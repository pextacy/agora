// Privacy panel (feature "my-data"): contract for GET api/f/my-data/info and
// GET api/f/my-data/export, plus the pure helper the client uses to find this game's
// per-device storage keys. Read-only on core data: nothing here deletes server records.
import type {GuessStatus} from '../api.ts'

export const MyDataEndpoint = {
  Info: 'api/f/my-data/info',
  Export: 'api/f/my-data/export',
} as const

/** Days (counting the current one) covered by an export. */
export const MY_DATA_WINDOW_DAYS = 30
/** Export requests allowed per user per minute (each reads ~30 days of records). */
export const MY_DATA_EXPORTS_PER_MINUTE = 4
/** Export format version, bumped when the shape changes. */
export const MY_DATA_EXPORT_VERSION = 1

/** One category of data the game stores about a player, as explained in the panel. */
export type MyDataCategory = {
  id: 'answers' | 'results' | 'guesses' | 'scores' | 'streak' | 'local'
  label: string
  description: string
  /** How long it is kept, in plain words. */
  retention: string
}

/** GET api/f/my-data/info. */
export type MyDataInfoRsp = {
  /** Days user-keyed records are kept after they were last written (userDataTtlDays). */
  retentionDays: number
  /** Days an export covers. */
  windowDays: number
  categories: MyDataCategory[]
  /** Whether the requester is logged in (an export needs a login). */
  loggedIn: boolean
}

/** "How did my answer do" record written at rollover. */
export type MyDataAnswerResult = {
  status: 'ranked' | 'seeded' | 'unranked' | null
  /** Group the answer was counted in. */
  label: string | null
  rank: number | null
  /** Whole-number percent of that day's answers. */
  share: number | null
  onBoard: boolean | null
}

/** Answer the player gave on `day`'s prompt. */
export type MyDataAnswer = {
  day: number
  prompt: string | null
  answer: string
  /** Null until the day rolls over (or once the result expired). */
  result: MyDataAnswerResult | null
}

/** Guess game the player played on the post of `day` (board built from day - 1's answers). */
export type MyDataGame = {
  day: number
  /** 'unknown' when only the leaderboard score survives (the game record expired first). */
  status: GuessStatus | 'unknown'
  /** Group keys of the answers found, in the order found. */
  found: string[]
  /** Wrong guesses as typed. */
  misses: string[]
  history: ('hit' | 'miss')[]
  strikesMax: number | null
  /** ISO time the game ended, or null while playing. */
  finishedAt: string | null
  /** Leaderboard score for that day, if recorded. */
  score: number | null
  /** Name shown on that day's leaderboard, if recorded. */
  leaderboardName: string | null
}

export type MyDataStreak = {current: number; best: number; lastDay: number}

/** GET api/f/my-data/export. */
export type MyDataExport = {
  format: 'agora-my-data'
  version: number
  /** ISO time the export was generated. */
  generatedAt: string
  subreddit: string
  user: {id: string; username: string | null}
  retentionDays: number
  /** Inclusive day range covered. */
  fromDay: number
  toDay: number
  answers: MyDataAnswer[]
  games: MyDataGame[]
  streak: MyDataStreak | null
  /** Name in the legacy global leaderboard name table, if still present. */
  legacyUsername: string | null
  notes: string[]
}

/** localStorage prefix used by every Agora per-device key ('agora:prefs:v1', 'agora:<feature>'...). */
export const LOCAL_PREFIX = 'agora'

/** True for a localStorage key Agora owns ("agora" followed by ':' / '-' / '_' / '.' or nothing). */
export function isAgoraLocalKey(key: string): boolean {
  if (!key.startsWith(LOCAL_PREFIX)) return false
  const next = key.charAt(LOCAL_PREFIX.length)
  return (
    next === '' || next === ':' || next === '-' || next === '_' || next === '.'
  )
}

/** The Agora keys among `keys`, sorted and de-duplicated. */
export function agoraLocalKeys(keys: Iterable<string>): string[] {
  return [...new Set([...keys].filter(isAgoraLocalKey))].sort()
}

/** File name for a downloaded export, e.g. "agora-my-data-r-sub-day-42.json". */
export function exportFileName(subreddit: string, toDay: number): string {
  const sub =
    subreddit
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'sub'
  const day = Number.isSafeInteger(toDay) && toDay > 0 ? toDay : 0
  return `agora-my-data-r-${sub}-day-${day}.json`
}

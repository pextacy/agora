// Speedrun (feature "speedrun"): the server times each game from the player's first counted
// guess to the finish (server-side timestamps only) and ranks the fastest PERFECT boards (every
// tile found) of each post day. Contract for GET api/f/speedrun/board, GET api/f/speedrun/me
// and the extras payload in StateRsp.extras.speedrun / GuessRsp.extras.speedrun.

export const SpeedrunEndpoint = {
  /** GET ?day=<postDay> (optional, defaults to the viewed post): fastest perfect boards. */
  Board: 'api/f/speedrun/board',
  /** GET: the caller's personal best and recent perfect runs (login required). */
  Me: 'api/f/speedrun/me',
} as const

/** Entries on the daily speedrun leaderboard. */
export const SPEEDRUN_TOP = 10
/** Recent perfect runs kept on a player's record. */
export const SPEEDRUN_RECENT_MAX = 7

/** One row of a day's speedrun leaderboard (fastest first). */
export type SpeedrunEntry = {
  /** 1-based rank (1 = fastest). */
  rank: number
  username: string
  /** Time from first guess to finish, in milliseconds. */
  ms: number
  /** True for the requesting player's own row. */
  me: boolean
}

/** The caller's own result on one post day. */
export type SpeedrunRun = {
  /** Elapsed ms, or null when no start time was recorded (no time is shown). */
  ms: number | null
  /** Every tile found: only perfect runs are ranked. */
  perfect: boolean
  /** 1-based rank among the day's perfect runs; null when not ranked. */
  rank: number | null
}

export type SpeedrunBest = {ms: number; day: number}

/** StateRsp.extras.speedrun and GuessRsp.extras.speedrun (logged-in players only). */
export type SpeedrunExtras = {
  /** Post day this data belongs to. */
  day: number
  /** 'idle' before the first guess, 'running' while the clock runs, 'done' once finished. */
  status: 'idle' | 'running' | 'done'
  /** This game's result once finished; null otherwise. */
  run: SpeedrunRun | null
  /** True when this run set a new personal best. */
  newBest: boolean
  /** Fastest perfect boards of the day (sent once the game is over; [] while playing). */
  top: SpeedrunEntry[]
  /** Perfect runs ranked on this day. */
  players: number
  /** Personal best over every day still on record. */
  best: SpeedrunBest | null
}

export type SpeedrunBoardRsp = {
  day: number
  players: number
  entries: SpeedrunEntry[]
  me: {rank: number; ms: number} | null
}

export type SpeedrunMeRsp = {
  best: SpeedrunBest | null
  /** Perfect boards finished with a recorded time. */
  perfectRuns: number
  /** Most recent perfect runs, newest first. */
  recent: SpeedrunBest[]
}

/**
 * Human time for a run: "8.4s", "1:05.2", "1:02:03". Tenths are truncated (never rounded up),
 * so a displayed time is never faster than the real one.
 */
export function formatSpeedrunTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const tenths = Math.floor(ms / 100)
  const t = tenths % 10
  const totalSec = Math.floor(tenths / 10)
  const s = totalSec % 60
  const totalMin = Math.floor(totalSec / 60)
  const m = totalMin % 60
  const hrs = Math.floor(totalMin / 60)
  if (hrs > 0) {
    return `${hrs}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  if (totalMin > 0) return `${m}:${String(s).padStart(2, '0')}.${t}`
  return `${s}.${t}s`
}

/** Screen-reader friendly time, e.g. "1 minute 5.2 seconds". */
export function speakSpeedrunTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'no time'
  const tenths = Math.floor(ms / 100)
  const totalSec = Math.floor(tenths / 10)
  const hrs = Math.floor(totalSec / 3600)
  const min = Math.floor((totalSec % 3600) / 60)
  const sec = totalSec % 60
  const parts: string[] = []
  const unit = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
  if (hrs > 0) parts.push(unit(hrs, 'hour'))
  if (min > 0) parts.push(unit(min, 'minute'))
  if (hrs > 0) {
    if (sec > 0) parts.push(unit(sec, 'second'))
  } else {
    parts.push(`${sec}.${tenths % 10} seconds`)
  }
  return parts.join(' ')
}

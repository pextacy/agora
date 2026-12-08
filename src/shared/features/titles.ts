// Titles (feature "titles"): earned honorifics a citizen can equip, e.g. "Philosopher" after 10
// games. Shared definitions + endpoint/extras contract. The server evaluates the rules from its
// own counters; the client only renders these definitions.

export const TitlesEndpoint = {
  /** GET: the full title list with progress (works logged out, everything locked). */
  Me: 'api/f/titles/me',
  /** POST {id: TitleId | null}: equip an earned title (null unequips). */
  Equip: 'api/f/titles/equip',
  /** POST {ids: TitleId[]}: acknowledge unlock toasts. */
  Seen: 'api/f/titles/seen',
} as const

/** Counter that drives a title's progress. */
export type TitleCounter =
  | 'games'
  | 'perfect'
  | 'flawless'
  | 'streak'
  | 'answers'
  | 'early'
  | 'bestScore'

export type TitleId =
  | 'initiate'
  | 'philosopher'
  | 'hoplite'
  | 'strategos'
  | 'oracle'
  | 'sibyl'
  | 'stoic'
  | 'pilgrim'
  | 'marathoner'
  | 'early-bird'
  | 'orator'
  | 'olympian'

export type TitleDef = {
  id: TitleId
  name: string
  icon: string
  /** What you did (shown once earned). */
  description: string
  /** How to earn it (shown while locked). */
  hint: string
  counter: TitleCounter
  goal: number
}

/** Thresholds shared by the server rules and the client copy. */
export const TITLE_RULES = {
  /** An answer counts for Early Bird when given within this long after the day opened. */
  earlyBirdWindowMs: 60 * 60 * 1000,
  /** Equip / seen writes per user per minute. */
  writesPerMinute: 20,
} as const

export const TITLES: readonly TitleDef[] = [
  {
    id: 'initiate',
    name: 'Initiate',
    icon: '🌱',
    description: 'Finished a first board in the Agora.',
    hint: 'Finish any guess board, win or lose.',
    counter: 'games',
    goal: 1,
  },
  {
    id: 'philosopher',
    name: 'Philosopher',
    icon: '📜',
    description: 'Finished 10 boards.',
    hint: 'Finish 10 guess boards.',
    counter: 'games',
    goal: 10,
  },
  {
    id: 'hoplite',
    name: 'Hoplite',
    icon: '🛡️',
    description: 'Finished 50 boards.',
    hint: 'Finish 50 guess boards.',
    counter: 'games',
    goal: 50,
  },
  {
    id: 'strategos',
    name: 'Strategos',
    icon: '⚔️',
    description: 'Finished 100 boards.',
    hint: 'Finish 100 guess boards.',
    counter: 'games',
    goal: 100,
  },
  {
    id: 'oracle',
    name: 'Oracle',
    icon: '🔮',
    description: 'Cleared 3 perfect boards.',
    hint: 'Find every answer on 3 boards (a perfect board).',
    counter: 'perfect',
    goal: 3,
  },
  {
    id: 'sibyl',
    name: 'Sibyl',
    icon: '🌀',
    description: 'Cleared 10 perfect boards.',
    hint: 'Find every answer on 10 boards.',
    counter: 'perfect',
    goal: 10,
  },
  {
    id: 'stoic',
    name: 'The Stoic',
    icon: '🗿',
    description: 'Cleared 3 boards without a single strike.',
    hint: 'Find every answer without a wrong guess, 3 times.',
    counter: 'flawless',
    goal: 3,
  },
  {
    id: 'pilgrim',
    name: 'Pilgrim',
    icon: '🥾',
    description: 'Played 7 days in a row.',
    hint: 'Finish the daily board 7 days in a row.',
    counter: 'streak',
    goal: 7,
  },
  {
    id: 'marathoner',
    name: 'Marathoner',
    icon: '🏃',
    description: 'Played 14 days in a row.',
    hint: 'Finish the daily board 14 days in a row.',
    counter: 'streak',
    goal: 14,
  },
  {
    id: 'early-bird',
    name: 'Early Bird',
    icon: '🐦',
    description: 'Answered 5 questions within their first hour.',
    hint: 'Answer the day’s question within an hour of it opening, 5 times.',
    counter: 'early',
    goal: 5,
  },
  {
    id: 'orator',
    name: 'Orator',
    icon: '🗣️',
    description: 'Answered 25 daily questions.',
    hint: 'Answer 25 daily questions.',
    counter: 'answers',
    goal: 25,
  },
  {
    id: 'olympian',
    name: 'Olympian',
    icon: '🏅',
    description: 'Scored 90 or more points in one game.',
    hint: 'Score at least 90 points on a single board.',
    counter: 'bestScore',
    goal: 90,
  },
]

const TITLE_IDS: ReadonlySet<string> = new Set(TITLES.map(t => t.id))

export function isTitleId(v: unknown): v is TitleId {
  return typeof v === 'string' && TITLE_IDS.has(v)
}

export function titleDef(id: string): TitleDef | undefined {
  return TITLES.find(t => t.id === id)
}

/** One earned title. */
export type TitleUnlock = {
  id: TitleId
  /** Game day on which it was earned. */
  day: number
  /** Epoch ms when it was earned. */
  at: number
}

/** Per-user counters behind the titles. */
export type TitleCounts = Record<TitleCounter, number>

/** StateRsp.extras.titles and GuessRsp.extras.titles (on finish). */
export type TitlesExtras = {
  loggedIn: boolean
  /** Currently equipped title, if any. */
  equipped: TitleId | null
  /** Number of titles earned. */
  earned: number
  total: number
  /** Earned but not yet announced to the player; ack with POST TitlesEndpoint.Seen. */
  newly: TitleUnlock[]
  /** Closest locked title (highest progress fraction), for the results card. */
  next: {id: TitleId; progress: number; goal: number} | null
}

export type TitleEntry = {
  id: TitleId
  earned: TitleUnlock | null
  /** Current progress toward `goal` (capped at goal). */
  progress: number
  goal: number
}

/** GET TitlesEndpoint.Me */
export type TitlesRsp = {
  loggedIn: boolean
  equipped: TitleId | null
  titles: TitleEntry[]
  counts: TitleCounts
  newly: TitleUnlock[]
}

/** POST TitlesEndpoint.Equip */
export type EquipReq = {id: TitleId | null}
export type EquipRsp = {equipped: TitleId | null}

/** POST TitlesEndpoint.Seen */
export type TitlesSeenReq = {ids: TitleId[]}
export type TitlesSeenRsp = {ok: true; cleared: number}

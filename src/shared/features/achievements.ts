// Achievements (badges): shared definitions + endpoint/extras contract.
// Server evaluates the rules; the client only renders these definitions.

export type BadgeId =
  | 'first-steps'
  | 'oracle'
  | 'flawless'
  | 'clutch'
  | 'bullseye'
  | 'mind-reader'
  | 'streak-3'
  | 'streak-7'
  | 'streak-30'
  | 'regular'
  | 'centurion'
  | 'podium'
  | 'early-bird'
  | 'trendsetter'
  | 'original'
  | 'voice'
  | 'night-owl'
  | 'historian'

export type BadgeCategory = 'play' | 'skill' | 'streak' | 'community'

export type BadgeDef = {
  id: BadgeId
  name: string
  icon: string
  category: BadgeCategory
  /** What you did (shown once earned). */
  description: string
  /** How to earn it (shown while locked). */
  hint: string
  /** Progress target for counter badges (games, answers, streak days). */
  goal?: number
  /** Which counter drives progress. */
  progress?: 'games' | 'answers' | 'streak'
}

/** Thresholds shared by the server rules and the client copy. */
export const BADGE_RULES = {
  regularGames: 10,
  centurionGames: 100,
  voiceAnswers: 10,
  mindReaderScore: 75,
  earlyBirdRank: 10,
  podiumRank: 3,
  podiumMinPlayers: 5,
  nightOwlMinutes: 60,
} as const

export const BADGES: readonly BadgeDef[] = [
  {
    id: 'first-steps',
    name: 'First Steps',
    icon: '👣',
    category: 'play',
    description: 'Finished your first Agora board.',
    hint: 'Finish any guess board, win or lose.',
  },
  {
    // Id kept for stored unlocks; named "Full House" so it is not confused with the
    // prediction game's "Oracle of Delphi" result.
    id: 'oracle',
    name: 'Full House',
    icon: '🔮',
    category: 'skill',
    description: 'Found every tile on a board.',
    hint: 'Reveal every tile on a board before you run out of strikes.',
  },
  {
    id: 'flawless',
    name: 'Flawless',
    icon: '💎',
    category: 'skill',
    description: 'Cleared a board without a single strike.',
    hint: 'Find every tile without one wrong guess.',
  },
  {
    id: 'clutch',
    name: 'Clutch',
    icon: '😅',
    category: 'skill',
    description: 'Cleared a board on your very last strike.',
    hint: 'Find every tile with only one strike left.',
  },
  {
    id: 'bullseye',
    name: 'Bullseye',
    icon: '🎯',
    category: 'skill',
    description: 'Your first guess was the #1 answer.',
    hint: 'Hit the #1 tile with your very first guess.',
  },
  {
    id: 'mind-reader',
    name: 'Mind Reader',
    icon: '🧠',
    category: 'skill',
    description: `Scored ${BADGE_RULES.mindReaderScore}+ points in one game.`,
    hint: `Score at least ${BADGE_RULES.mindReaderScore} points on a single board.`,
  },
  {
    id: 'streak-3',
    name: 'On a Roll',
    icon: '🔥',
    category: 'streak',
    description: 'Played 3 days in a row.',
    hint: 'Finish the daily board 3 days in a row.',
    goal: 3,
    progress: 'streak',
  },
  {
    id: 'streak-7',
    name: 'Devoted',
    icon: '🏺',
    category: 'streak',
    description: 'Played 7 days in a row.',
    hint: 'Finish the daily board 7 days in a row.',
    goal: 7,
    progress: 'streak',
  },
  {
    id: 'streak-30',
    name: 'Pillar of the Agora',
    icon: '🏛️',
    category: 'streak',
    description: 'Played 30 days in a row.',
    hint: 'Finish the daily board 30 days in a row.',
    goal: 30,
    progress: 'streak',
  },
  {
    id: 'regular',
    name: 'Regular',
    icon: '🪑',
    category: 'play',
    description: `Finished ${BADGE_RULES.regularGames} games.`,
    hint: `Finish ${BADGE_RULES.regularGames} games.`,
    goal: BADGE_RULES.regularGames,
    progress: 'games',
  },
  {
    id: 'centurion',
    name: 'Centurion',
    icon: '🛡️',
    category: 'play',
    description: `Finished ${BADGE_RULES.centurionGames} games.`,
    hint: `Finish ${BADGE_RULES.centurionGames} games.`,
    goal: BADGE_RULES.centurionGames,
    progress: 'games',
  },
  {
    id: 'podium',
    name: 'Podium',
    icon: '🥇',
    category: 'skill',
    description: 'Finished a day in the top 3 of its leaderboard.',
    hint: `Be in the top ${BADGE_RULES.podiumRank} of a day’s leaderboard (at least ${BADGE_RULES.podiumMinPlayers} players) when it closes.`,
  },
  {
    id: 'early-bird',
    name: 'Early Bird',
    icon: '🐦',
    category: 'community',
    description: `Among the first ${BADGE_RULES.earlyBirdRank} players to answer a question.`,
    hint: `Be one of the first ${BADGE_RULES.earlyBirdRank} people to answer a day’s question.`,
  },
  {
    id: 'trendsetter',
    name: 'Trendsetter',
    icon: '📣',
    category: 'community',
    description: 'Your answer became the #1 answer of the day.',
    hint: 'Give the answer most people give (on a real, non-seeded board).',
  },
  {
    id: 'original',
    name: 'Original',
    icon: '🦄',
    category: 'community',
    description: 'Nobody else gave your answer.',
    hint: 'Give an answer no one else gives (on a real, non-seeded board).',
  },
  {
    id: 'voice',
    name: 'Voice of the People',
    icon: '🗳️',
    category: 'community',
    description: `Answered ${BADGE_RULES.voiceAnswers} daily questions.`,
    hint: `Answer ${BADGE_RULES.voiceAnswers} daily questions.`,
    goal: BADGE_RULES.voiceAnswers,
    progress: 'answers',
  },
  {
    id: 'night-owl',
    name: 'Night Owl',
    icon: '🦉',
    category: 'play',
    description: 'Finished a board in its final hour.',
    hint: `Finish today’s board in the last ${BADGE_RULES.nightOwlMinutes} minutes before it closes.`,
  },
  {
    id: 'historian',
    name: 'Historian',
    icon: '📜',
    category: 'play',
    description: 'Finished a board from an earlier day.',
    hint: 'Finish the board on an older day’s post.',
  },
]

export const BADGE_CATEGORY_LABEL: Record<BadgeCategory, string> = {
  play: 'Play',
  skill: 'Skill',
  streak: 'Streaks',
  community: 'Community',
}

export function badgeDef(id: string): BadgeDef | undefined {
  return BADGES.find(b => b.id === id)
}

/** One earned badge. */
export type BadgeUnlock = {
  id: BadgeId
  /** Game day on which it was earned. */
  day: number
  /** Epoch ms when it was earned. */
  at: number
}

/** StateRsp.extras.achievements, GuessRsp.extras.achievements. */
export type AchievementsExtras = {
  loggedIn: boolean
  /** Number of badges earned (0 when logged out). */
  earned: number
  total: number
  /** Earned but not yet celebrated by a client; ack with POST api/f/achievements/seen. */
  newly: BadgeUnlock[]
}

export type CabinetBadge = {
  id: BadgeId
  earned: BadgeUnlock | null
  /** Current progress toward `goal` for counter badges (capped at goal). */
  progress: number | null
  /** How many citizens of this community have earned it (all-time counter). */
  holders: number
}

/** GET api/f/achievements/me */
export type CabinetRsp = {
  loggedIn: boolean
  badges: CabinetBadge[]
  counts: {games: number; answers: number; bestStreak: number}
  /** Citizens who earned First Steps (denominator for rarity). */
  citizens: number
  newly: BadgeUnlock[]
}

/** POST api/f/achievements/seen */
export type SeenReq = {ids: string[]}
export type SeenRsp = {ok: true; cleared: number}

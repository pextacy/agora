// Welcome back (feature "welcome-back"): a player who returns after 7 or more game days away gets
// a card summing up what they missed. Contract for StateRsp.extras['welcome-back'] and
// POST api/f/welcome-back/dismiss.

export const WelcomeBackEndpoint = {
  Dismiss: 'api/f/welcome-back/dismiss',
} as const

export const WELCOME_BACK_ID = 'welcome-back'
/** Game days since the last visit that count as "away". */
export const AWAY_MIN_DAYS = 7
/** Missed boards listed on the card. */
export const MISSED_TOP = 3

export type MissedBoard = {
  /** Post day the board was played on. */
  day: number
  prompt: string
  /** Players who finished it. */
  players: number
  /** The crowd's #1 answer. */
  topAnswer: string | null
}

export type WelcomeBackStreak = {
  /** Streak length before the break (0 when there was none). */
  lost: number
  best: number
  /** Last game day the streak counted. */
  lastDay: number | null
}

export type WelcomeBackCard = {
  /** Game day of the visit before this one. */
  lastSeenDay: number
  /** Game days since then. */
  awayDays: number
  /** Boards that ran while away. */
  missedCount: number
  /** Most played of those boards, most players first. */
  top: MissedBoard[]
  streak: WelcomeBackStreak
}

/** StateRsp.extras['welcome-back']: only present on the day of a return, until dismissed. */
export type WelcomeBackExtras = {card: WelcomeBackCard; day: number}

export type WelcomeBackDismissReq = {day: number}
export type WelcomeBackDismissRsp = {dismissed: true}

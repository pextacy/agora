// Referrals (feature "referrals"): every player gets a short invite code; a new player may enter
// one code (before their 3rd game) and the code's owner is credited when the newcomer finishes
// their first game. Contract for GET api/f/referrals/me, POST api/f/referrals/redeem, the
// StateRsp.extras.referrals payload and the finish-hook payload in GuessRsp.extras.referrals.

export const REFERRALS_ID = 'referrals'

export const ReferralsEndpoint = {
  Me: 'api/f/referrals/me',
  Redeem: 'api/f/referrals/redeem',
} as const

/** Characters of an invite code: no vowels (no accidental words), no 0/O/1/I look-alikes. */
export const REFERRAL_CODE_ALPHABET = '23456789BCDFGHJKLMNPQRSTVWXZ'
export const REFERRAL_CODE_LENGTH = 6
/** A code may be entered only while the player has finished fewer games than this. */
export const REFERRAL_REDEEM_BEFORE_GAMES = 3
/** Most recent newcomers listed by name in the panel. */
export const REFERRAL_RECENT_MAX = 5

const CODE_RE = new RegExp(
  `^[${REFERRAL_CODE_ALPHABET}]{${REFERRAL_CODE_LENGTH}}$`,
)

/** True for a well-formed (normalised) code. */
export function isReferralCode(v: unknown): v is string {
  return typeof v === 'string' && CODE_RE.test(v)
}

/**
 * Normalises what a player typed ("bk7 q2m", "AGORA-BK7Q2M", "bk7-q2m") into a bare upper-case
 * code; null when it cannot be one (wrong length or a character outside the alphabet).
 */
export function normaliseReferralCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 40) return null
  let s = raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (s.length === REFERRAL_CODE_LENGTH + 5 && s.startsWith('AGORA')) {
    s = s.slice(5)
  }
  return isReferralCode(s) ? s : null
}

/** Comment-ready invite text. */
export function referralShareText(code: string, subreddit: string): string {
  const sub = subreddit ? `r/${subreddit}` : 'Reddit'
  return `🏛️ Join me in the Agora on ${sub}: guess what the crowd said, one board a day. New here? Enter my invite code ${code} (“✦ More” → Invite) before your 3rd game.`
}

/** GET api/f/referrals/me (also embedded in the redeem response). */
export type ReferralsMeRsp = {
  /** This player's invite code. */
  code: string
  shareText: string
  /** "Citizens you brought": newcomers who entered your code and finished a game. */
  brought: number
  /** Usernames of the latest newcomers you brought, newest first (at most REFERRAL_RECENT_MAX). */
  recent: string[]
  /** Newcomers who entered your code but have not finished a game yet. */
  pending: number
  /** Who brought you (username), or null. */
  referredBy: string | null
  /** True once your referrer was credited for you. */
  credited: boolean
  /** True when you may still enter a code. */
  canRedeem: boolean
  /** Games you have finished (as far as the server can tell). */
  gamesPlayed: number
  redeemBeforeGames: number
}

export type ReferralsRedeemReq = {code: string}
export type ReferralsRedeemRsp = {
  me: ReferralsMeRsp
  /** Username of the code's owner. */
  referrer: string
  /** True when the referrer was credited right away (you had already finished a game). */
  creditedNow: boolean
}

/** StateRsp.extras.referrals (logged-in players only). */
export type ReferralsExtras = {
  brought: number
  canRedeem: boolean
}

/** GuessRsp.extras.referrals on the finish that credits your referrer. */
export type ReferralsFinishExtras = {
  /** Username of the referrer who was just credited. */
  credited: string
}

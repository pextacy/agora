// Gift a freeze (feature "gift-freeze"): give one of your banked streak freezes to another
// player by username, at most once a week. The freeze moves between the two players' streak-freeze
// banks (feature "streak-freeze"). Contract for GET api/f/gift-freeze/me and
// POST api/f/gift-freeze/send.

export const GIFT_FREEZE_ID = 'gift-freeze'

export const GiftFreezeEndpoint = {
  /** GET -> GiftFreezeMeRsp */
  Me: 'api/f/gift-freeze/me',
  /** POST GiftFreezeSendReq -> GiftFreezeSendRsp */
  Send: 'api/f/gift-freeze/send',
} as const

/** One gift per this window (rolling, from the last gift). */
export const GIFT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000

export type GiftFreezeMeRsp = {
  /** Freezes you have banked (what you could give). */
  freezes: number
  max: number
  /** Epoch ms when you may gift again, or null when you may gift now. */
  nextGiftAt: number | null
  /** Your most recent gift inside the cooldown window, or null. */
  lastGift: {to: string; at: number} | null
}

export type GiftFreezeSendReq = {username: string}
export type GiftFreezeSendRsp = {
  to: string
  freezes: number
  nextGiftAt: number
}

/** "in 3 days", "tomorrow", "in a few hours" until `at`. */
export function untilText(at: number, now: number): string {
  const ms = at - now
  if (ms <= 0) return 'now'
  const days = Math.ceil(ms / 86_400_000)
  if (ms < 12 * 3_600_000) return 'in a few hours'
  if (days <= 1) return 'tomorrow'
  return `in ${days} days`
}

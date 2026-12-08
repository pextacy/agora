// Drachma shop (feature "drachma-shop"): contract for GET api/f/drachma-shop/shop,
// POST api/f/drachma-shop/buy, POST api/f/drachma-shop/equip, the extras payload in
// StateRsp.extras['drachma-shop'] and the finish payload in GuessRsp.extras['drachma-shop'].
// Drachmas are granted only by the server when a game finishes (once per post); the client never
// sends a balance, a price or a score. The catalogue and earning maths live here so both sides agree.

export const DrachmaShopEndpoint = {
  Shop: 'api/f/drachma-shop/shop',
  Buy: 'api/f/drachma-shop/buy',
  Equip: 'api/f/drachma-shop/equip',
} as const

/** Final-score points per drachma earned (rounded down). */
export const DRACHMA_POINTS_PER_COIN = 10
/** Bonus drachmas for finding every tile on the board. */
export const DRACHMA_PERFECT_BONUS = 5
/** Final scores above this are clamped before conversion (defensive; shares sum to ~100). */
export const DRACHMA_SCORE_CAP = 200
/** Data attribute set on <html> with the equipped skin id. */
export const DRACHMA_SKIN_ATTR = 'data-drachma-shop-skin'

/** The free skin every player owns (the game's default stone look). */
export const DEFAULT_SKIN = 'classic'

export type SkinId = 'classic' | 'marble' | 'papyrus' | 'night-sky' | 'olive'

export type SkinDef = {
  id: SkinId
  name: string
  icon: string
  /** Price in drachmas (0 = free, owned by everyone). */
  price: number
  blurb: string
}

/** The catalogue, in shop order. Prices are authoritative on the server. */
export const SKINS: readonly SkinDef[] = [
  {
    id: 'classic',
    name: 'Agora stone',
    icon: '🏛️',
    price: 0,
    blurb: 'The weathered plaques of the market square.',
  },
  {
    id: 'marble',
    name: 'Parian marble',
    icon: '🗿',
    price: 25,
    blurb: 'Polished white stone with grey veins.',
  },
  {
    id: 'papyrus',
    name: 'Papyrus',
    icon: '📜',
    price: 40,
    blurb: 'Reed paper from the scribes of Alexandria.',
  },
  {
    id: 'olive',
    name: 'Olive grove',
    icon: '🫒',
    price: 50,
    blurb: 'Silver-green leaves of Athena’s tree.',
  },
  {
    id: 'night-sky',
    name: 'Night sky',
    icon: '✨',
    price: 75,
    blurb: 'The stars the astronomers mapped over the Aegean.',
  },
]

const SKIN_IDS: ReadonlySet<string> = new Set(SKINS.map(s => s.id))

/** Type guard for an untrusted skin id. */
export function isSkinId(v: unknown): v is SkinId {
  return typeof v === 'string' && SKIN_IDS.has(v)
}

export function skinById(id: string): SkinDef | undefined {
  return SKINS.find(s => s.id === id)
}

export type DrachmaBreakdown = {
  /** floor(min(score, cap) / DRACHMA_POINTS_PER_COIN). */
  score: number
  /** DRACHMA_PERFECT_BONUS for a perfect board, else 0. */
  perfect: number
}

/** Drachmas earned by one finished game. Pure; non-finite or negative scores earn nothing. */
export function drachmasForGame(input: {score: number; perfect: boolean}): {
  total: number
  parts: DrachmaBreakdown
} {
  const s = Number.isFinite(input.score)
    ? Math.max(0, Math.min(DRACHMA_SCORE_CAP, input.score))
    : 0
  const parts: DrachmaBreakdown = {
    score: Math.floor(s / DRACHMA_POINTS_PER_COIN),
    perfect: input.perfect ? DRACHMA_PERFECT_BONUS : 0,
  }
  return {total: parts.score + parts.perfect, parts}
}

/** A player's wallet as the client sees it. */
export type DrachmaWallet = {
  balance: number
  /** Drachmas earned all-time (within the data-retention window). */
  earned: number
  /** Owned skin ids (always includes DEFAULT_SKIN), in catalogue order. */
  owned: SkinId[]
  equipped: SkinId
}

/** Drachmas granted for one post's game. */
export type DrachmaAward = {
  postDay: number
  gained: number
  parts: DrachmaBreakdown
  /** Balance right after the award. */
  balance: number
  at: number
}

/** StateRsp.extras['drachma-shop'] (logged-in players only). */
export type DrachmaStateExtras = {
  wallet: DrachmaWallet
  /** Award for the viewed post, if the game is finished. */
  today: DrachmaAward | null
}

/** GuessRsp.extras['drachma-shop'] when a game finishes. */
export type DrachmaFinishExtras = {award: DrachmaAward; wallet: DrachmaWallet}

export type DrachmaShopRsp = {wallet: DrachmaWallet; skins: readonly SkinDef[]}

export type DrachmaBuyReq = {skin: SkinId; equip?: boolean}
export type DrachmaBuyRsp = {wallet: DrachmaWallet; bought: SkinId}

export type DrachmaEquipReq = {skin: SkinId}
export type DrachmaEquipRsp = {wallet: DrachmaWallet}

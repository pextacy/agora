// Avatars (feature "avatars"): contract for POST api/f/avatars/set, GET api/f/avatars/lookup and
// the extras payload in StateRsp.extras.avatars. Players pick one emoji from a curated Greek-themed
// set; the server stores the avatar id (never raw client text) keyed by username.

export const AvatarsEndpoint = {
  /** POST {avatar: AvatarId | null} → AvatarSetRsp. Logged-in only. */
  Set: 'api/f/avatars/set',
  /** GET ?users=a,b,c (max AVATAR_LOOKUP_MAX) → AvatarLookupRsp. Public. */
  Lookup: 'api/f/avatars/lookup',
} as const

export const AVATARS_ID = 'avatars'

/** Most usernames one lookup request may ask for. */
export const AVATAR_LOOKUP_MAX = 50

/** The curated set, in display order. Ids are stable storage values; never reorder-rename them. */
export const AVATARS = [
  {id: 'temple', emoji: '🏛️', label: 'Temple'},
  {id: 'owl', emoji: '🦉', label: 'Owl of Athena'},
  {id: 'amphora', emoji: '⚱️', label: 'Amphora'},
  {id: 'grapes', emoji: '🍇', label: 'Grapes'},
  {id: 'olive', emoji: '🫒', label: 'Olive'},
  {id: 'swords', emoji: '⚔️', label: 'Crossed swords'},
  {id: 'shield', emoji: '🛡️', label: 'Hoplite shield'},
  {id: 'laurel', emoji: '🌿', label: 'Laurel'},
  {id: 'lyre', emoji: '🪕', label: 'Lyre'},
  {id: 'scroll', emoji: '📜', label: 'Scroll'},
  {id: 'trident', emoji: '🔱', label: 'Trident of Poseidon'},
  {id: 'lightning', emoji: '⚡', label: 'Thunderbolt of Zeus'},
  {id: 'sun', emoji: '☀️', label: 'Sun of Apollo'},
  {id: 'moon', emoji: '🌙', label: 'Moon of Artemis'},
  {id: 'bow', emoji: '🏹', label: 'Bow'},
  {id: 'wine', emoji: '🍷', label: 'Wine of Dionysus'},
  {id: 'horse', emoji: '🐎', label: 'Horse'},
  {id: 'snake', emoji: '🐍', label: 'Serpent'},
  {id: 'bull', emoji: '🐂', label: 'Bull of Crete'},
  {id: 'dove', emoji: '🕊️', label: 'Dove of Aphrodite'},
  {id: 'wave', emoji: '🌊', label: 'Aegean wave'},
  {id: 'mountain', emoji: '⛰️', label: 'Mount Olympus'},
  {id: 'torch', emoji: '🔥', label: 'Olympic flame'},
  {id: 'masks', emoji: '🎭', label: 'Theatre masks'},
] as const

export type AvatarDef = (typeof AVATARS)[number]
export type AvatarId = AvatarDef['id']

const BY_ID: ReadonlyMap<string, AvatarDef> = new Map(
  AVATARS.map(a => [a.id, a]),
)

export function isAvatarId(v: unknown): v is AvatarId {
  return typeof v === 'string' && BY_ID.has(v)
}

/** The definition for `id`, or null for unknown / missing ids. */
export function avatarDef(id: unknown): AvatarDef | null {
  return typeof id === 'string' ? (BY_ID.get(id) ?? null) : null
}

/** StateRsp.extras.avatars. */
export type AvatarsExtras = {
  /** The requesting player's avatar; null when none is picked or logged out. */
  avatar: AvatarId | null
}

export type AvatarSetReq = {avatar: AvatarId | null}
export type AvatarSetRsp = {avatar: AvatarId | null}

/** One looked-up avatar. */
export type AvatarLookupEntry = {id: AvatarId; emoji: string}

export type AvatarLookupRsp = {
  /** Lower-cased username (no "u/") → avatar. Users without an avatar are absent. */
  avatars: {[username: string]: AvatarLookupEntry}
}

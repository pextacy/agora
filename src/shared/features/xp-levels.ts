// XP + levels (feature "xp-levels"): contract for GET api/f/xp-levels/profile, the extras
// payload in StateRsp.extras['xp-levels'] and the finish payload in GuessRsp.extras['xp-levels'].
// XP is granted only by the server when a game finishes (once per post); the client never
// sends XP or scores. The level ladder and its maths live here so both sides agree.

export const XpLevelsEndpoint = {
  Profile: 'api/f/xp-levels/profile',
} as const

/** XP every finished game earns. */
export const XP_BASE = 10
/** Final score is divided by this (rounded down) for the score part. */
export const XP_SCORE_DIVISOR = 2
/** Final scores above this are clamped before conversion (defensive; shares sum to ~100). */
export const XP_SCORE_CAP = 200
/** XP per day of the current streak. */
export const XP_PER_STREAK_DAY = 5
/** Streak days that count towards the streak part. */
export const XP_STREAK_DAYS_CAP = 10
/** Bonus for finding every tile on the board. */
export const XP_PERFECT_BONUS = 20

export type LevelDef = {
  /** 1-based level number. */
  level: number
  name: string
  icon: string
  /** Total XP needed to reach this level. */
  min: number
  /** One-line flavour shown in the ladder. */
  blurb: string
}

/** The ladder, lowest first. Thresholds are total XP. */
export const LEVELS: readonly LevelDef[] = [
  {
    level: 1,
    name: 'Citizen',
    icon: '🏺',
    min: 0,
    blurb: 'A voice in the square.',
  },
  {
    level: 2,
    name: 'Orator',
    icon: '📜',
    min: 150,
    blurb: 'The crowd starts to listen.',
  },
  {
    level: 3,
    name: 'Magistrate',
    icon: '⚖️',
    min: 400,
    blurb: 'Trusted to read the mood of the polis.',
  },
  {
    level: 4,
    name: 'Philosopher',
    icon: '🦉',
    min: 900,
    blurb: 'Knows what everyone thinks before they say it.',
  },
  {
    level: 5,
    name: 'Strategos',
    icon: '🛡️',
    min: 1800,
    blurb: 'Commands the agora, board after board.',
  },
  {
    level: 6,
    name: 'Archon',
    icon: '🏛️',
    min: 3500,
    blurb: 'First among citizens.',
  },
]

/** Where a total XP sits on the ladder. */
export type LevelProgress = {
  xp: number
  level: number
  name: string
  icon: string
  /** XP threshold of the current level. */
  min: number
  /** Threshold of the next level; null at the top level. */
  nextMin: number | null
  nextName: string | null
  /** XP still needed for the next level (0 at the top). */
  toNext: number
  /** 0..100, whole percent through the current level (100 at the top). */
  pct: number
}

/** Pure: ladder position for `xp` (negative / non-finite values count as 0). */
export function levelFor(xp: number): LevelProgress {
  const total = Number.isFinite(xp) ? Math.max(0, Math.floor(xp)) : 0
  let idx = 0
  for (let i = 0; i < LEVELS.length; i++) {
    const def = LEVELS[i]
    if (def && total >= def.min) idx = i
  }
  const cur = LEVELS[idx] ?? (LEVELS[0] as LevelDef)
  const next = LEVELS[idx + 1] ?? null
  const span = next ? next.min - cur.min : 0
  const pct = next
    ? Math.max(0, Math.min(99, Math.floor(((total - cur.min) / span) * 100)))
    : 100
  return {
    xp: total,
    level: cur.level,
    name: cur.name,
    icon: cur.icon,
    min: cur.min,
    nextMin: next ? next.min : null,
    nextName: next ? next.name : null,
    toNext: next ? next.min - total : 0,
    pct,
  }
}

/** How one game's XP was made up. */
export type XpBreakdown = {
  base: number
  score: number
  streak: number
  perfect: number
}

/** Pure: XP for a finished game. */
export function xpForGame(input: {
  score: number
  streak: number
  perfect: boolean
}): {total: number; parts: XpBreakdown} {
  const score = Number.isFinite(input.score)
    ? Math.max(0, Math.min(XP_SCORE_CAP, Math.floor(input.score)))
    : 0
  const streakDays = Number.isFinite(input.streak)
    ? Math.max(0, Math.min(XP_STREAK_DAYS_CAP, Math.floor(input.streak)))
    : 0
  const parts: XpBreakdown = {
    base: XP_BASE,
    score: Math.floor(score / XP_SCORE_DIVISOR),
    streak: streakDays * XP_PER_STREAK_DAY,
    perfect: input.perfect ? XP_PERFECT_BONUS : 0,
  }
  return {
    total: parts.base + parts.score + parts.streak + parts.perfect,
    parts,
  }
}

/** XP granted for one post (GuessRsp.extras['xp-levels'] on finish; `today` in state). */
export type XpAward = {
  postDay: number
  gained: number
  parts: XpBreakdown
  /** Total XP before / after this award. */
  before: number
  after: number
  levelBefore: number
  levelAfter: number
  leveledUp: boolean
  at: number
}

/** A player's XP profile. */
export type XpProfile = {
  progress: LevelProgress
  games: number
  perfect: number
  /** Biggest single-game award. */
  best: number
}

/** StateRsp.extras['xp-levels'] (logged-in users only). */
export type XpStateExtras = {
  profile: XpProfile
  /** Award for the viewed post, if this player already finished it. */
  today: XpAward | null
}

/** GuessRsp.extras['xp-levels'] when a game just finished. */
export type XpFinishExtras = {
  award: XpAward
  profile: XpProfile
}

/** GET api/f/xp-levels/profile. */
export type XpProfileRsp = {
  profile: XpProfile
  today: XpAward | null
}

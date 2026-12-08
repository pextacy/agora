// Personal bests (feature "personal-bests"): records kept per player with the day they were set.
// Contract for GET api/f/personal-bests/me and GuessRsp.extras['personal-bests'] on finish.

export const PersonalBestsEndpoint = {
  Me: 'api/f/personal-bests/me',
} as const

export const PERSONAL_BESTS_ID = 'personal-bests'

/** Record kinds, in display order. */
export const PB_KINDS = [
  'score',
  'found',
  'fewestStrikes',
  'streak',
  'perfect',
] as const
export type PbKind = (typeof PB_KINDS)[number]

/** Kinds where a new value can be "beaten" (the perfect count only ever grows, so it is not). */
export const PB_BEATABLE: readonly PbKind[] = [
  'score',
  'found',
  'fewestStrikes',
  'streak',
]

export type PbRecord = {
  value: number
  /** Game day the record was set on; null when it predates tracking. */
  day: number | null
  /** Epoch ms the record was set; null when unknown. */
  at: number | null
}

export type PbRecords = {[K in PbKind]: PbRecord | null}

export type PbBeaten = {kind: PbKind; value: number; prev: number}

export type PersonalBestsRsp =
  | {signedIn: false}
  | {signedIn: true; records: PbRecords; games: number}

/** GuessRsp.extras['personal-bests'] when a game finishes. */
export type PersonalBestsFinish = {
  /** Records this game beat (empty on a player's first tracked game). */
  beaten: PbBeaten[]
  records: PbRecords
}

export const PB_LABEL: Record<PbKind, string> = {
  score: 'Best score',
  found: 'Most answers found',
  fewestStrikes: 'Fewest strikes in a win',
  streak: 'Longest streak',
  perfect: 'Flawless boards (no strikes)',
}

/** Value as shown in the list: "87 pts", "8 answers", "0 strikes", "12 days", "3". */
export function pbValueText(kind: PbKind, v: number): string {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  switch (kind) {
    case 'score':
      return `${v} pts`
    case 'found':
      return plural(v, 'answer')
    case 'fewestStrikes':
      return plural(v, 'strike')
    case 'streak':
      return plural(v, 'day')
    case 'perfect':
      return String(v)
  }
}

/** One results-card line for a beaten record, e.g. "Best score: 87 pts (was 74 pts)". */
export function beatenText(b: PbBeaten): string {
  return `${PB_LABEL[b.kind]}: ${pbValueText(b.kind, b.value)} (was ${pbValueText(b.kind, b.prev)})`
}

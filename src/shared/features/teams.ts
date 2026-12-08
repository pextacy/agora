import {fnv1a, isoWeekId, isoWeekStart} from '../util.ts'
// Weekly tribes (feature "teams"): contract for GET api/f/teams/standings, the extras payload in
// StateRsp.extras.teams and the finish payload in GuessRsp.extras.teams, plus the pure helpers
// (ISO week, deterministic tribe assignment) shared by server and client.

export const TeamsEndpoint = {
  Standings: 'api/f/teams/standings',
} as const

export const TEAM_IDS = ['athena', 'ares', 'apollo', 'poseidon'] as const
export type TeamId = (typeof TEAM_IDS)[number]

export type TeamInfo = {
  id: TeamId
  /** Tribe name shown in the UI. */
  name: string
  /** Emblem emoji. */
  icon: string
  /** Plural noun for the members ("Owls"). */
  members: string
  /** One-line motto. */
  motto: string
}

export const TEAMS: Readonly<Record<TeamId, TeamInfo>> = {
  athena: {
    id: 'athena',
    name: 'Athena',
    icon: '🦉',
    members: 'Owls',
    motto: 'Wisdom finds the answer.',
  },
  ares: {
    id: 'ares',
    name: 'Ares',
    // No spear emoji exists; crossed blades read as Ares at a glance.
    icon: '⚔️',
    members: 'Spears',
    motto: 'Strike first, strike true.',
  },
  apollo: {
    id: 'apollo',
    name: 'Apollo',
    icon: '☀️',
    members: 'Suns',
    motto: 'Light reveals every tile.',
  },
  poseidon: {
    id: 'poseidon',
    name: 'Poseidon',
    icon: '🌊',
    members: 'Waves',
    motto: 'The tide always turns.',
  },
}

export function isTeamId(v: unknown): v is TeamId {
  return typeof v === 'string' && (TEAM_IDS as readonly string[]).includes(v)
}

// ------------------------------------------------------------------ ISO weeks

const dayMs = 24 * 60 * 60 * 1000
export const WEEK_MS = 7 * dayMs

/** True for a well-formed ISO week id like "2026-W49". */
export function isWeekId(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(v)
}

const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

/** "Dec 7 – Dec 13" for the ISO week containing `ms` (UTC dates). */
export function weekLabel(ms: number): string {
  const monday = isoWeekStart(ms)
  const fmt = (t: number) => {
    const d = new Date(t)
    return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`
  }
  return `${fmt(monday)} – ${fmt(monday + 6 * dayMs)}`
}

// ------------------------------------------------------------------ assignment

/** 32-bit FNV-1a hash of a string (UTF-16 code units), as an unsigned integer. */
export {fnv1a}

/**
 * The tribe of `userId` for the ISO week `weekId`: a deterministic hash, so the server and
 * client always agree and nobody can pick (or switch) sides mid-week. Tribes reshuffle weekly.
 */
export function teamFor(userId: string, weekId: string): TeamId {
  // Mix the week first so consecutive weeks do not keep neighbours together.
  const h = fnv1a(`agora-teams|${weekId}|${userId}`)
  // Final avalanche (murmur3 fmix32) so the low bits are well spread before the modulo.
  let x = h
  x ^= x >>> 16
  x = Math.imul(x, 0x85ebca6b)
  x ^= x >>> 13
  x = Math.imul(x, 0xc2b2ae35)
  x ^= x >>> 16
  return TEAM_IDS[(x >>> 0) % TEAM_IDS.length] as TeamId
}

// ------------------------------------------------------------------ payloads

export type TeamStanding = {
  team: TeamId
  /** 1-based rank; tied totals share a rank. */
  rank: number
  points: number
  /** Distinct players who scored for the tribe this week. */
  players: number
}

export type TeamsYou = {
  team: TeamId
  /** Points you added to your tribe this week. */
  points: number
  /** Games you finished for your tribe this week. */
  games: number
}

export type TeamsLastWeek = {
  week: string
  label: string
  /** Tribe(s) with the top total (several on a tie); empty when nobody played. */
  winners: TeamId[]
  points: number
}

/** StateRsp.extras.teams. */
export type TeamsExtras = {
  week: string
  label: string
  /** Epoch ms when this week's standings close (next Monday 00:00 UTC). */
  endsAt: number
  /** Your tribe this week; null when logged out. */
  you: TeamsYou | null
  /** All four tribes, best first. */
  standings: TeamStanding[]
  lastWeek: TeamsLastWeek | null
}

export type TeamContributor = {username: string; points: number}

/** GET api/f/teams/standings: the extras plus each tribe's top contributors. */
export type TeamsStandingsRsp = TeamsExtras & {
  top: Record<TeamId, TeamContributor[]>
}

/** GuessRsp.extras.teams after a finished game. */
export type TeamsFinishExtras = {
  team: TeamId
  week: string
  /** Points added to the tribe by this game (0 when the game did not count). */
  added: number
  /** Why nothing was added: an old post, or this game was already counted. */
  skipped: 'old_post' | 'duplicate' | null
  /** Tribe total after this game. */
  teamPoints: number
  /** Your weekly total after this game. */
  yourPoints: number
}

/** Ranks standings best first; equal totals share a rank (1, 1, 3...). Ties sort by tribe order. */
export function rankStandings(
  rows: readonly Omit<TeamStanding, 'rank'>[],
): TeamStanding[] {
  const sorted = [...rows].sort(
    (a, b) =>
      b.points - a.points ||
      TEAM_IDS.indexOf(a.team) - TEAM_IDS.indexOf(b.team),
  )
  let rank = 0
  let prev: number | null = null
  return sorted.map((r, i) => {
    if (r.points !== prev) {
      rank = i + 1
      prev = r.points
    }
    return {...r, rank}
  })
}

/** "1st", "2nd", "3rd", "4th". */
export function ordinal(n: number): string {
  const mod100 = n % 100
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`
  const suffix = ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'
  return `${n}${suffix}`
}

/** "3d 4h", "5h 12m" or "<1m" until `ms`. */
export function timeLeft(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return '<1m'
  const mins = Math.floor(ms / 60_000)
  const days = Math.floor(mins / 1440)
  const hours = Math.floor((mins % 1440) / 60)
  if (days > 0) return `${days}d ${hours}h`
  return hours > 0 ? `${hours}h ${mins % 60}m` : `${mins}m`
}

/** Applies a finish credit to the cached extras so the chip updates without a refetch. */
export function applyFinish(
  x: TeamsExtras,
  fin: TeamsFinishExtras,
): TeamsExtras {
  if (x.week !== fin.week || fin.added <= 0) return x
  const rows = x.standings.map(s =>
    s.team === fin.team
      ? {
          team: s.team,
          points: fin.teamPoints,
          players: s.players + (x.you && x.you.games === 0 ? 1 : 0),
        }
      : {team: s.team, points: s.points, players: s.players},
  )
  return {
    ...x,
    standings: rankStandings(rows),
    you: x.you
      ? {
          ...x.you,
          points: fin.yourPoints,
          games: x.you.games + 1,
        }
      : x.you,
  }
}

export {isoWeekId, isoWeekStart}

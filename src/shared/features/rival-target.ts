// Rival target (feature "rival-target"): while playing, pick a player who already finished this
// board (from its leaderboard, or a friend who finished it) as a target score. The guess card
// shows your running score against their final score, which is already public on the
// leaderboard. Contract for GET api/f/rival-target/options, POST api/f/rival-target/set,
// POST api/f/rival-target/clear and StateRsp.extras['rival-target'].

export const RIVAL_TARGET_ID = 'rival-target'

export const RivalTargetEndpoint = {
  /** GET -> RivalOptionsRsp */
  Options: 'api/f/rival-target/options',
  /** POST RivalSetReq -> RivalTargetRsp */
  Set: 'api/f/rival-target/set',
  /** POST -> RivalTargetRsp (target null) */
  Clear: 'api/f/rival-target/clear',
} as const

/** Leaderboard rows offered as targets. */
export const RIVAL_OPTIONS_MAX = 20

export type RivalView = {username: string; score: number}

export type RivalOption = RivalView & {friend: boolean}

export type RivalOptionsRsp = {
  day: number
  options: RivalOption[]
  target: RivalView | null
}

export type RivalSetReq = {username: string}
export type RivalTargetRsp = {target: RivalView | null}

/** StateRsp.extras['rival-target'] */
export type RivalTargetExtras = {target: RivalView | null}

export type RivalProgress = {
  /** Bar widths in percent of the larger of the two scores (0..100). */
  minePct: number
  theirsPct: number
  /** mine - theirs */
  diff: number
  line: string
}

/** Bars and a plain-language line comparing your running score with the target's final one. */
export function rivalProgress(
  mine: number,
  target: RivalView,
  finished: boolean,
): RivalProgress {
  const m = Math.max(0, Math.round(Number.isFinite(mine) ? mine : 0))
  const t = Math.max(0, Math.round(target.score))
  const scale = Math.max(m, t, 1)
  const diff = m - t
  const who = `u/${target.username}`
  let line: string
  if (finished) {
    line =
      diff > 0
        ? `You beat ${who} by ${diff}.`
        : diff === 0
          ? `You tied with ${who}.`
          : `${who} stays ahead by ${-diff}.`
  } else {
    line =
      diff > 0
        ? `You are past ${who} by ${diff}.`
        : diff === 0
          ? t === 0
            ? `${who} scored 0. Any answer puts you ahead.`
            : `Level with ${who}.`
          : `${-diff} to go to pass ${who}.`
  }
  return {
    minePct: Math.round((m / scale) * 100),
    theirsPct: Math.round((t / scale) * 100),
    diff,
    line,
  }
}

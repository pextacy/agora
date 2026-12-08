// Interactive tutorial (feature "tutorial-board"): a tiny fake 4-tile board ("Name a fruit")
// played entirely client-side with guided callouts. This module holds the contract for
// POST api/f/tutorial-board/complete, POST api/f/tutorial-board/dismiss,
// GET api/f/tutorial-board/stats (mods), the StateRsp.extras['tutorial-board'] payload, and the
// pure practice-board engine (no DOM, no Redis) shared by the client and the tests.
// The matcher is injected so this isomorphic module does not depend on src/cluster.
import type {GuessView, StreakView} from '../api.ts'

export const TutorialBoardEndpoint = {
  Complete: 'api/f/tutorial-board/complete',
  Dismiss: 'api/f/tutorial-board/dismiss',
  Stats: 'api/f/tutorial-board/stats',
} as const

/** Practice-board prompt. */
export const TUTORIAL_PROMPT = 'Name a fruit'
/** Strikes on the practice board (same default as the real game). */
export const TUTORIAL_STRIKES = 3
/** Max guess length, same as the real game's answer limit. */
export const TUTORIAL_GUESS_MAX = 30
/** localStorage key (prefixed 'agora:' by prefs.saveLocal) remembering the player's decision. */
export const TUTORIAL_LOCAL_KEY = 'f:tutorial-board:v1'

export type TutorialTile = {
  /** 1-based rank (1 = most popular). */
  rank: number
  label: string
  /** Whole-number percent share (fake crowd). */
  share: number
  /** Extra accepted spellings (the client's matcher also handles plurals and typos). */
  aliases: readonly string[]
}

/** The fake board. Shares sum to < 100: the rest of the "crowd" said other fruits. */
export const TUTORIAL_TILES: readonly TutorialTile[] = Object.freeze([
  {rank: 1, label: 'Apple', share: 38, aliases: ['green apple', 'red apple']},
  {rank: 2, label: 'Banana', share: 27, aliases: ['bananna', 'plantain']},
  {rank: 3, label: 'Orange', share: 18, aliases: ['mandarin', 'tangerine']},
  {
    rank: 4,
    label: 'Strawberry',
    share: 9,
    aliases: ['strawberries', 'strawberrys'],
  },
])

/**
 * What the client plugs in (the real game's matcher): answer key of a guess ('' when empty),
 * tile index (-1 = miss) and, optionally, a fuzzy "same as an earlier miss" check.
 */
export type TutorialJudge = {
  key(raw: string): string
  match(raw: string): number
  repeatMiss?(raw: string, missKeys: readonly string[]): boolean
}

export type TutorialStatus = 'playing' | 'won' | 'lost'

export type TutorialEvent =
  | {kind: 'hit'; index: number}
  | {kind: 'miss'; text: string}
  | {kind: 'repeat'; index: number | null}
  | {kind: 'invalid'; reason: 'empty' | 'too_long'}

export type TutorialGame = {
  found: boolean[]
  misses: string[]
  missKeys: string[]
  strikes: number
  status: TutorialStatus
  score: number
  hits: number
  /** Kinds of events seen so far (first hit / first miss get a longer explanation). */
  seen: {hit: boolean; miss: boolean; repeat: boolean}
}

export function newTutorialGame(): TutorialGame {
  return {
    found: TUTORIAL_TILES.map(() => false),
    misses: [],
    missKeys: [],
    strikes: 0,
    status: 'playing',
    score: 0,
    hits: 0,
    seen: {hit: false, miss: false, repeat: false},
  }
}

function trimDisplay(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

/**
 * Applies one guess to the practice game and returns the new game (the input is not mutated)
 * plus what happened. Guesses after the game ended are ignored (event null).
 */
export function applyTutorialGuess(
  game: TutorialGame,
  raw: unknown,
  judge: TutorialJudge,
): {game: TutorialGame; event: TutorialEvent | null} {
  if (game.status !== 'playing') return {game, event: null}
  const text = typeof raw === 'string' ? trimDisplay(raw) : ''
  if (!text) return {game, event: {kind: 'invalid', reason: 'empty'}}
  if (Array.from(text).length > TUTORIAL_GUESS_MAX) {
    return {game, event: {kind: 'invalid', reason: 'too_long'}}
  }
  let key = ''
  let index = -1
  try {
    key = judge.key(text)
    index = key ? judge.match(text) : -1
  } catch (err) {
    console.error('tutorial-board: judge failed', err)
    key = text.toLowerCase()
    index = -1
  }
  if (!key) return {game, event: {kind: 'invalid', reason: 'empty'}}
  const next: TutorialGame = {
    ...game,
    found: [...game.found],
    misses: [...game.misses],
    missKeys: [...game.missKeys],
    seen: {...game.seen},
  }
  if (index >= 0 && index < TUTORIAL_TILES.length) {
    if (next.found[index]) {
      next.seen.repeat = true
      return {game: next, event: {kind: 'repeat', index}}
    }
    next.found[index] = true
    next.hits += 1
    next.score += TUTORIAL_TILES[index]?.share ?? 0
    next.seen.hit = true
    if (next.found.every(Boolean)) next.status = 'won'
    return {game: next, event: {kind: 'hit', index}}
  }
  let repeat = next.missKeys.includes(key)
  if (!repeat && judge.repeatMiss) {
    try {
      repeat = judge.repeatMiss(text, next.missKeys)
    } catch (err) {
      console.error('tutorial-board: repeat check failed', err)
    }
  }
  if (repeat) {
    next.seen.repeat = true
    return {game: next, event: {kind: 'repeat', index: null}}
  }
  next.misses.push(text)
  next.missKeys.push(key)
  next.strikes += 1
  next.seen.miss = true
  if (next.strikes >= TUTORIAL_STRIKES) next.status = 'lost'
  return {game: next, event: {kind: 'miss', text}}
}

/** Part of the practice board a callout points at. */
export type CalloutTarget = 'board' | 'input' | 'strikes' | 'score'

export type Callout = {
  target: CalloutTarget
  title: string
  body: string
  /** Intro step that waits for "Next". */
  next?: boolean
}

/**
 * Guided callout for the current moment. `step` 0 is the board intro (with "Next"), step 1+
 * invites the first guess; after that the last event drives the message. `seenBefore` is the
 * `seen` flags BEFORE the event, so the first hit / miss / repeat gets the long explanation.
 */
export function tutorialCallout(
  game: TutorialGame,
  event: TutorialEvent | null,
  step: number,
  seenBefore: TutorialGame['seen'] = {hit: false, miss: false, repeat: false},
): Callout {
  const n = TUTORIAL_TILES.length
  if (game.status === 'won') {
    return {
      target: 'score',
      title: 'Board cleared',
      body: `You found all ${n} answers for ${game.score} points. The real board works the same way, with up to 8 answers built from what this community said yesterday.`,
    }
  }
  if (game.status === 'lost') {
    return {
      target: 'score',
      title: 'Out of strikes',
      body: `The board reveals the rest when your ${TUTORIAL_STRIKES} strikes are gone. You found ${game.hits} of ${n} for ${game.score} points. The real board works the same way, with up to 8 answers from this community.`,
    }
  }
  if (!event) {
    if (step <= 0) {
      return {
        target: 'board',
        title: 'A practice board',
        body: `Everyone answered “${TUTORIAL_PROMPT}”. These ${n} hidden plaques are the most popular answers, most popular first. Nothing here counts.`,
        next: true,
      }
    }
    return {
      target: 'input',
      title: 'Your turn',
      body: 'Type a fruit you think lots of people said, then press Enter.',
    }
  }
  switch (event.kind) {
    case 'invalid':
      return {
        target: 'input',
        title: event.reason === 'too_long' ? 'Too long' : 'Type something',
        body:
          event.reason === 'too_long'
            ? `Keep guesses to ${TUTORIAL_GUESS_MAX} characters, a word or two.`
            : 'Type a word or two, then press Enter.',
      }
    case 'repeat':
      return {
        target: 'input',
        title: 'Already tried',
        body: seenBefore.repeat
          ? 'Repeats are free. Try a different fruit.'
          : 'You already guessed that. Repeats never cost a strike, so try another fruit.',
      }
    case 'hit': {
      const t = TUTORIAL_TILES[event.index]
      const label = t?.label ?? 'That'
      const share = t?.share ?? 0
      if (!seenBefore.hit) {
        return {
          target: 'board',
          title: 'Hit',
          body: `“${label}” was answer #${t?.rank ?? '?'}. Its plaque flips and its ${share}% share is added to your score. Plurals and small typos count too.`,
        }
      }
      const left = n - game.hits
      return {
        target: 'board',
        title: `+${share} points`,
        body: `${left} ${left === 1 ? 'answer' : 'answers'} left to find.`,
      }
    }
    case 'miss': {
      const left = TUTORIAL_STRIKES - game.strikes
      if (!seenBefore.miss) {
        return {
          target: 'strikes',
          title: 'Miss',
          body: `“${event.text}” isn’t on the board, so it broke one of your ${TUTORIAL_STRIKES} strikes. ${left} left. When they’re all gone, the board reveals itself.`,
        }
      }
      const nudge =
        game.hits === 0 ? ' Hint: think of the most common fruit.' : ''
      return {
        target: 'strikes',
        title: `${left} ${left === 1 ? 'strike' : 'strikes'} left`,
        body: `Not on the board.${nudge}`,
      }
    }
  }
}

/** True when the player has a guess on the board in front of them (or finished it). */
export function hasGuessed(guess: GuessView | null | undefined): boolean {
  if (!guess) return false
  return (
    guess.status !== 'playing' ||
    guess.history.length > 0 ||
    guess.misses.length > 0 ||
    guess.tiles.some(t => t.found)
  )
}

/** First-time player: no best streak ever and no guess on this board. */
export function isFirstTimer(
  streak: Pick<StreakView, 'best'> | null | undefined,
  guess: GuessView | null | undefined,
): boolean {
  return (streak?.best ?? 0) === 0 && !hasGuessed(guess)
}

/** What the player decided about the practice board. */
export type TutorialChoice = 'done' | 'dismissed'

/** localStorage value under TUTORIAL_LOCAL_KEY. */
export type TutorialLocal = {v: 1; how: TutorialChoice; at: number}

export function parseTutorialLocal(v: unknown): TutorialLocal | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Partial<TutorialLocal>
  if (o.how !== 'done' && o.how !== 'dismissed') return null
  const at =
    typeof o.at === 'number' && Number.isFinite(o.at) && o.at >= 0 ? o.at : 0
  return {v: 1, how: o.how, at}
}

/** StateRsp.extras['tutorial-board']. */
export type TutorialBoardExtras = {
  /** No best streak and no guess on this post's board. */
  firstTime: boolean
  /** Server-side record of this player's choice (any device); null if none or logged out. */
  choice: TutorialChoice | null
}

export function isTutorialExtras(v: unknown): v is TutorialBoardExtras {
  if (!v || typeof v !== 'object') return false
  const o = v as TutorialBoardExtras
  return (
    typeof o.firstTime === 'boolean' &&
    (o.choice === null || o.choice === 'done' || o.choice === 'dismissed')
  )
}

/**
 * Whether to auto-offer the practice board: a first-timer (per the state itself, and per the
 * server extras when present) who has not completed or dismissed it on this device or account.
 */
export function shouldOfferTutorial(input: {
  streak: Pick<StreakView, 'best'> | null | undefined
  guess: GuessView | null | undefined
  local: TutorialLocal | null
  extras: TutorialBoardExtras | null | undefined
}): boolean {
  if (input.local) return false
  if (input.extras) {
    if (input.extras.choice !== null) return false
    if (!input.extras.firstTime) return false
  }
  return isFirstTimer(input.streak, input.guess)
}

/** POST complete body. `found` is informational only (clamped server-side, never scored). */
export type TutorialCompleteReq = {found?: number}
export type TutorialChoiceRsp = {
  choice: TutorialChoice
  /** False when the request changed nothing (already recorded). */
  changed: boolean
}
/** Mod-only aggregate counts (each player counted once per choice). */
export type TutorialStatsRsp = {completed: number; dismissed: number}

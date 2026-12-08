// Spoken announcements (feature "speech"): an opt-in accessibility aid that reads hits, misses,
// strikes left and the game result aloud through window.speechSynthesis. Preferences live in
// localStorage (per device, off by default); logged-in players may also sync them through
// GET api/f/speech/prefs, POST api/f/speech/save and POST api/f/speech/reset so a new device starts with them.
// The phrase builders are pure so client and tests share one wording.
import type {GuessResult, GuessView} from '../api.ts'
import {plural} from '../util.ts'

export const SpeechEndpoint = {
  Prefs: 'api/f/speech/prefs',
  Save: 'api/f/speech/save',
  Reset: 'api/f/speech/reset',
} as const

/** 'full' adds share, rank, progress and strikes; 'brief' says only what happened. */
export type SpeechDetail = 'full' | 'brief'

export type SpeechPrefs = {
  enabled: boolean
  /** Speaking rate, SPEECH_RATE_MIN..SPEECH_RATE_MAX (1 = normal). */
  rate: number
  /** Pitch, SPEECH_PITCH_MIN..SPEECH_PITCH_MAX (1 = normal). */
  pitch: number
  /** Volume 0..1. */
  volume: number
  /** SpeechSynthesisVoice.voiceURI, or '' for the system default voice. */
  voice: string
  detail: SpeechDetail
}

export const SPEECH_RATE_MIN = 0.5
export const SPEECH_RATE_MAX = 2
export const SPEECH_PITCH_MIN = 0.5
export const SPEECH_PITCH_MAX = 2
/** Longest stored voice identifier (voiceURI); longer ones are rejected by the server. */
export const SPEECH_VOICE_MAX = 200

export const DEFAULT_SPEECH_PREFS: Readonly<SpeechPrefs> = Object.freeze({
  enabled: false,
  rate: 1,
  pitch: 1,
  volume: 1,
  voice: '',
  detail: 'full',
})

/** StateRsp.extras.speech (logged-in players with synced prefs only) and the prefs routes. */
export type SpeechSyncView = {
  prefs: SpeechPrefs | null
  /** Epoch ms of the last sync, null when nothing is stored. */
  updatedAt: number | null
}

/** Body of POST api/f/speech/save: every SpeechPrefs field is required. */
export type SpeechSaveReq = SpeechPrefs
export type SpeechSaveRsp = SpeechSyncView
export type SpeechResetRsp = {reset: true}

// ------------------------------------------------------------------ validation

const CONTROL = /\p{Cc}/gu

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

/** Rounds to one decimal so slider noise never produces 1.0000000002. */
function round1(n: number): number {
  return Math.round(n * 10) / 10
}

/** Rounds to two decimals (volume). */
function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function cleanVoice(v: string): string {
  return v.replace(CONTROL, '').trim()
}

/**
 * Lenient: turns anything (old localStorage JSON, server extras) into valid prefs, clamping
 * numbers and falling back to defaults field by field. Never throws.
 */
export function sanitizeSpeechPrefs(v: unknown): SpeechPrefs {
  const d = DEFAULT_SPEECH_PREFS
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {...d}
  const o = v as Record<string, unknown>
  const num = (x: unknown, lo: number, hi: number, fb: number) =>
    typeof x === 'number' && Number.isFinite(x) ? clamp(x, lo, hi) : fb
  const voice = typeof o.voice === 'string' ? cleanVoice(o.voice) : d.voice
  return {
    enabled: o.enabled === true,
    rate: round1(num(o.rate, SPEECH_RATE_MIN, SPEECH_RATE_MAX, d.rate)),
    pitch: round1(num(o.pitch, SPEECH_PITCH_MIN, SPEECH_PITCH_MAX, d.pitch)),
    volume: round2(num(o.volume, 0, 1, d.volume)),
    voice: voice.length <= SPEECH_VOICE_MAX ? voice : d.voice,
    detail: o.detail === 'brief' ? 'brief' : 'full',
  }
}

/**
 * Strict (server input): returns the normalised prefs, or an error message naming the first
 * bad field. Out-of-range numbers are errors here, not clamped.
 */
export function parseSpeechPrefs(
  v: unknown,
): {ok: true; prefs: SpeechPrefs} | {ok: false; error: string} {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return {ok: false, error: 'Send your speech settings.'}
  }
  const o = v as Record<string, unknown>
  if (typeof o.enabled !== 'boolean') {
    return {ok: false, error: 'enabled must be true or false.'}
  }
  const inRange = (x: unknown, lo: number, hi: number) =>
    typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi
  if (!inRange(o.rate, SPEECH_RATE_MIN, SPEECH_RATE_MAX)) {
    return {
      ok: false,
      error: `rate must be between ${SPEECH_RATE_MIN} and ${SPEECH_RATE_MAX}.`,
    }
  }
  if (!inRange(o.pitch, SPEECH_PITCH_MIN, SPEECH_PITCH_MAX)) {
    return {
      ok: false,
      error: `pitch must be between ${SPEECH_PITCH_MIN} and ${SPEECH_PITCH_MAX}.`,
    }
  }
  if (!inRange(o.volume, 0, 1)) {
    return {ok: false, error: 'volume must be between 0 and 1.'}
  }
  if (typeof o.voice !== 'string') {
    return {ok: false, error: 'voice must be a string.'}
  }
  const voice = cleanVoice(o.voice)
  if (voice.length > SPEECH_VOICE_MAX) {
    return {ok: false, error: 'voice name is too long.'}
  }
  if (o.detail !== 'full' && o.detail !== 'brief') {
    return {ok: false, error: "detail must be 'full' or 'brief'."}
  }
  return {
    ok: true,
    prefs: {
      enabled: o.enabled,
      rate: round1(o.rate as number),
      pitch: round1(o.pitch as number),
      volume: round2(o.volume as number),
      voice,
      detail: o.detail,
    },
  }
}

export function sameSpeechPrefs(a: SpeechPrefs, b: SpeechPrefs): boolean {
  return (
    a.enabled === b.enabled &&
    a.rate === b.rate &&
    a.pitch === b.pitch &&
    a.volume === b.volume &&
    a.voice === b.voice &&
    a.detail === b.detail
  )
}

export function isSpeechSyncView(v: unknown): v is SpeechSyncView {
  if (!v || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return (
    (o.prefs === null ||
      (typeof o.prefs === 'object' && !Array.isArray(o.prefs))) &&
    (o.updatedAt === null || typeof o.updatedAt === 'number')
  )
}

// ------------------------------------------------------------------ phrases

/** Strips characters that synthesisers read out literally ("asterisk", "underscore"...). */
export function speakable(text: string): string {
  return text
    .replace(CONTROL, ' ')
    .replace(/[*_#~`|<>[\]{}\\^]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "2 strikes left" / "Last strike!" / "" when no strike was used yet in brief mode. */
export function strikesPhrase(view: GuessView, detail: SpeechDetail): string {
  const left = Math.max(0, view.strikesMax - view.strikes)
  if (view.status !== 'playing') return ''
  if (left === 1) return 'Last strike left.'
  if (detail === 'brief' && view.strikes === 0) return ''
  return `${plural(left, 'strike', 'strikes')} left.`
}

/**
 * What to say after one guess (the end-of-game result is said separately by resultPhrase).
 * Empty string = nothing to say.
 */
export function guessPhrase(
  result: GuessResult,
  tileIndex: number | null,
  view: GuessView,
  detail: SpeechDetail,
  raw?: string,
): string {
  const tile =
    tileIndex !== null && tileIndex >= 0 && tileIndex < view.tiles.length
      ? view.tiles[tileIndex]
      : null
  const label = tile?.label ? speakable(tile.label) : ''
  const parts: string[] = []
  if (result === 'hit') {
    if (!label) parts.push('Hit!')
    else if (detail === 'brief') parts.push(`Hit! ${label}.`)
    else {
      const share = tile?.share
      parts.push(
        share === null || share === undefined
          ? `Hit! ${label}, number ${tile?.rank}.`
          : `Hit! ${label}, number ${tile?.rank}, ${share} percent.`,
      )
      const found = view.tiles.filter(t => t.found).length
      if (view.status === 'playing') {
        parts.push(`${found} of ${view.tiles.length} found.`)
      }
    }
  } else if (result === 'miss') {
    const said = raw ? speakable(raw) : ''
    parts.push(
      detail === 'full' && said
        ? `Miss. ${said} is not on the board.`
        : 'Miss.',
    )
  } else if (result === 'repeat') {
    parts.push(label ? `Already found ${label}.` : 'Already tried that.')
    return parts.join(' ')
  } else {
    return 'That guess doesn’t count.'
  }
  const strikes = strikesPhrase(view, detail)
  if (strikes) parts.push(strikes)
  return parts.join(' ')
}

/** The end-of-game announcement. `finalScore` is the adjusted score when known. */
export function resultPhrase(
  view: GuessView,
  finalScore: number | undefined,
  detail: SpeechDetail,
): string {
  const found = view.tiles.filter(t => t.found).length
  const total = view.tiles.length
  const score =
    typeof finalScore === 'number' && Number.isFinite(finalScore)
      ? Math.round(finalScore)
      : view.score
  const pts = plural(score, 'point', 'points')
  if (view.status === 'won') {
    return detail === 'brief'
      ? `You won! ${pts}.`
      : `You won! All ${total} answers found. Final score ${pts}.`
  }
  if (view.status === 'lost') {
    return detail === 'brief'
      ? `Game over. ${pts}.`
      : `Game over. You found ${found} of ${total}. Final score ${pts}.`
  }
  return ''
}

// Tiny WebAudio synthesiser for Agora's sound effects. No audio files: every cue is built from
// oscillators, filtered noise and gain envelopes. The AudioContext is created lazily (browsers
// only allow audio after a user gesture) and shared by every cue.

export type Cue =
  | {kind: 'hit'; rank: number; boardSize: number}
  | {kind: 'miss'}
  | {kind: 'win'; perfect: boolean}
  | {kind: 'loss'}
  | {kind: 'answer'}
  | {kind: 'toggle'}

type Ctor = typeof AudioContext

/** Overall loudness. Kept low: these are UI accents, not music. */
const MASTER_VOLUME = 0.22

let ctx: AudioContext | null = null
let master: GainNode | null = null
let bus: DynamicsCompressorNode | null = null
let noiseBuf: AudioBuffer | null = null
let unsupported = false

function audioCtor(): Ctor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    AudioContext?: Ctor
    webkitAudioContext?: Ctor
  }
  return w.AudioContext ?? w.webkitAudioContext ?? null
}

export function audioSupported(): boolean {
  return !unsupported && audioCtor() !== null
}

/** Creates (or resumes) the shared context. Call only from a user gesture or after one. */
export function ensureAudio(): AudioContext | null {
  if (unsupported) return null
  if (!ctx) {
    const C = audioCtor()
    if (!C) {
      unsupported = true
      return null
    }
    try {
      ctx = new C()
    } catch (err) {
      console.warn('sound: AudioContext unavailable', err)
      unsupported = true
      return null
    }
    const comp = ctx.createDynamicsCompressor()
    comp.threshold.value = -18
    comp.knee.value = 12
    comp.ratio.value = 4
    comp.attack.value = 0.003
    comp.release.value = 0.2
    bus = comp
    master = ctx.createGain()
    master.gain.value = MASTER_VOLUME
    master.connect(comp)
    comp.connect(ctx.destination)
  }
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
  return ctx
}

export function audioStarted(): boolean {
  return ctx !== null
}

/** Fades out anything still ringing (used when the player mutes mid-cue). */
export function silence(): void {
  if (!ctx || !master || !bus) return
  const old = master
  const t = ctx.currentTime
  old.gain.cancelScheduledValues(t)
  old.gain.setValueAtTime(old.gain.value, t)
  old.gain.linearRampToValueAtTime(0, t + 0.04)
  setTimeout(() => old.disconnect(), 80)
  // Voices already scheduled stay attached to the old (now silent) bus; new cues get a fresh one.
  master = ctx.createGain()
  master.gain.value = MASTER_VOLUME
  master.connect(bus)
}

function noise(c: AudioContext): AudioBuffer {
  if (noiseBuf && noiseBuf.sampleRate === c.sampleRate) return noiseBuf
  const len = Math.floor(c.sampleRate * 0.5)
  const buf = c.createBuffer(1, len, c.sampleRate)
  const data = buf.getChannelData(0)
  // Deterministic LCG so the texture is identical each time (no Math.random needed).
  let seed = 0x2545f491
  for (let i = 0; i < len; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0
    data[i] = seed / 0x80000000 - 1
  }
  noiseBuf = buf
  return buf
}

type ToneOpts = {
  freq: number
  /** Optional glide target (Hz) reached at the end of the note. */
  to?: number
  start: number
  dur: number
  type?: OscillatorType
  gain?: number
  attack?: number
  detune?: number
}

/** One enveloped oscillator voice routed to the master bus. */
function tone(c: AudioContext, out: AudioNode, o: ToneOpts): void {
  const osc = c.createOscillator()
  const g = c.createGain()
  osc.type = o.type ?? 'sine'
  osc.frequency.setValueAtTime(o.freq, o.start)
  if (o.to !== undefined)
    osc.frequency.exponentialRampToValueAtTime(o.to, o.start + o.dur)
  if (o.detune) osc.detune.setValueAtTime(o.detune, o.start)
  const peak = o.gain ?? 0.5
  const attack = o.attack ?? 0.005
  g.gain.setValueAtTime(0.0001, o.start)
  g.gain.exponentialRampToValueAtTime(peak, o.start + attack)
  g.gain.exponentialRampToValueAtTime(0.0001, o.start + o.dur)
  osc.connect(g)
  g.connect(out)
  osc.start(o.start)
  osc.stop(o.start + o.dur + 0.05)
}

/** A burst of filtered noise (thuds, clicks). */
function burst(
  c: AudioContext,
  out: AudioNode,
  o: {
    start: number
    dur: number
    filter: BiquadFilterType
    freq: number
    q?: number
    gain: number
  },
): void {
  const src = c.createBufferSource()
  src.buffer = noise(c)
  const f = c.createBiquadFilter()
  f.type = o.filter
  f.frequency.setValueAtTime(o.freq, o.start)
  f.Q.value = o.q ?? 0.8
  const g = c.createGain()
  g.gain.setValueAtTime(o.gain, o.start)
  g.gain.exponentialRampToValueAtTime(0.0001, o.start + o.dur)
  src.connect(f)
  f.connect(g)
  g.connect(out)
  src.start(o.start)
  src.stop(o.start + o.dur + 0.02)
}

/** C major pentatonic from C5 upward: pleasant whatever order hits arrive in. */
const PENTA = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24]
const C5 = 523.25
function note(semitones: number, base: number = C5): number {
  return base * 2 ** (semitones / 12)
}

/**
 * Hit chime: a bell-like two-partial note. Pitch rises with the tile's rank (deeper, rarer tiles
 * ring higher), so a full run climbs the scale.
 */
function hit(
  c: AudioContext,
  out: AudioNode,
  rank: number,
  size: number,
): void {
  const steps = Math.max(1, Math.min(size, PENTA.length))
  const idx = Math.max(0, Math.min(steps - 1, Math.round(rank) - 1))
  const f = note(PENTA[idx] ?? 0)
  const t = c.currentTime + 0.01
  tone(c, out, {freq: f, start: t, dur: 0.9, gain: 0.5, attack: 0.004})
  tone(c, out, {freq: f * 2.01, start: t, dur: 0.45, gain: 0.16})
  tone(c, out, {
    freq: f * 1.5,
    start: t + 0.07,
    dur: 0.6,
    type: 'triangle',
    gain: 0.18,
  })
}

/** Miss thud: a short downward sine drop with a muffled noise knock. */
function miss(c: AudioContext, out: AudioNode): void {
  const t = c.currentTime + 0.01
  tone(c, out, {freq: 150, to: 52, start: t, dur: 0.32, gain: 0.85})
  burst(c, out, {
    start: t,
    dur: 0.12,
    filter: 'lowpass',
    freq: 420,
    gain: 0.5,
  })
}

/** Win fanfare: rising arpeggio then a held major chord (with an extra sparkle when perfect). */
function win(c: AudioContext, out: AudioNode, perfect: boolean): void {
  const t = c.currentTime + 0.02
  const arp = [0, 4, 7, 12]
  arp.forEach((s, i) => {
    tone(c, out, {
      freq: note(s),
      start: t + i * 0.11,
      dur: 0.28,
      type: 'triangle',
      gain: 0.42,
    })
  })
  const chordAt = t + arp.length * 0.11
  for (const s of [0, 4, 7, 12]) {
    tone(c, out, {
      freq: note(s),
      start: chordAt,
      dur: 1.4,
      type: 'triangle',
      gain: 0.22,
      attack: 0.02,
    })
    tone(c, out, {
      freq: note(s),
      start: chordAt,
      dur: 1.2,
      type: 'sine',
      gain: 0.12,
      detune: 6,
    })
  }
  if (perfect) {
    ;[19, 24, 28, 31].forEach((s, i) => {
      tone(c, out, {
        freq: note(s),
        start: chordAt + 0.18 + i * 0.07,
        dur: 0.5,
        gain: 0.14,
      })
    })
  }
}

/** Loss motif: a gentle descending minor figure, not a harsh buzzer. */
function loss(c: AudioContext, out: AudioNode): void {
  const t = c.currentTime + 0.02
  const seq = [7, 3, 0, -5]
  seq.forEach((s, i) => {
    const last = i === seq.length - 1
    tone(c, out, {
      freq: note(s, 392),
      start: t + i * 0.24,
      dur: last ? 1.1 : 0.34,
      type: 'triangle',
      gain: last ? 0.38 : 0.32,
      attack: 0.015,
    })
  })
}

/** Answer submitted: a crisp paper-like click plus a soft high blip. */
function click(c: AudioContext, out: AudioNode): void {
  const t = c.currentTime + 0.005
  burst(c, out, {
    start: t,
    dur: 0.04,
    filter: 'bandpass',
    freq: 3200,
    q: 1.5,
    gain: 0.7,
  })
  tone(c, out, {freq: 1320, start: t + 0.01, dur: 0.12, gain: 0.22})
  tone(c, out, {freq: 1760, start: t + 0.07, dur: 0.16, gain: 0.16})
}

/** Feedback for the sound toggle itself (two quick rising notes). */
function toggleCue(c: AudioContext, out: AudioNode): void {
  const t = c.currentTime + 0.01
  tone(c, out, {freq: note(7), start: t, dur: 0.14, gain: 0.3})
  tone(c, out, {freq: note(12), start: t + 0.08, dur: 0.22, gain: 0.3})
}

/** Plays a cue now. Silently does nothing if audio is unavailable. */
export function play(cue: Cue): void {
  const c = ensureAudio()
  if (!c || !master) return
  if (c.state === 'closed') return
  try {
    switch (cue.kind) {
      case 'hit':
        hit(c, master, cue.rank, cue.boardSize)
        break
      case 'miss':
        miss(c, master)
        break
      case 'win':
        win(c, master, cue.perfect)
        break
      case 'loss':
        loss(c, master)
        break
      case 'answer':
        click(c, master)
        break
      case 'toggle':
        toggleCue(c, master)
        break
    }
  } catch (err) {
    console.warn('sound: cue failed', err)
  }
}

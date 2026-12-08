// Client feature registry. Feature modules (src/client/features/<id>.ts) call registerFeature()
// at import time; src/client/game.ts drives the lifecycle. A throwing feature is logged and
// skipped so it can never break the core game.
import type {
  AnswerRsp,
  GuessRsp,
  LeaderboardRsp,
  StateRsp,
} from '../../shared/api.ts'
import {type ApiResult, request} from '../api.ts'
import type {ShareArgs} from '../results.ts'

export type Slots = {
  /** Icon buttons in the header (help, stats, settings...). Use toolbarButton(). */
  toolbar: HTMLElement
  /** Full-width area under the header (banners, countdown). */
  header: HTMLElement
  /** Under the guess board card. */
  guessExtra: HTMLElement
  /** Under the results card (shown after the game ends). */
  resultsExtra: HTMLElement
  /** Under the ask card. */
  askExtra: HTMLElement
  /** Bottom of the page (archive, community, mod tools...). */
  footer: HTMLElement
}

export type FeatureCtx = {
  /** Latest state from the server (null before the first load). */
  state(): StateRsp | null
  /** This feature's own server data: state().extras?.[id]. */
  extras<T>(id: string): T | undefined
  get<T>(path: string): Promise<ApiResult<T>>
  post<T>(path: string, body?: unknown): Promise<ApiResult<T>>
  slots: Slots
  /** Opens a modal dialog; returns a close function. */
  openModal(
    title: string,
    content: HTMLElement,
    opts?: {wide?: boolean; onClose?: () => void},
  ): () => void
  toast(message: string): void
  /** Re-fetches state and re-renders everything (core + features). */
  refresh(): Promise<void>
  /** Submit a guess through the core flow (used by keyboard/voice helpers). */
  guess(text: string): Promise<boolean>
}

/** True once state has loaded and shows no signed-in player. */
export function loggedOut(ctx: FeatureCtx): boolean {
  return ctx.state()?.username === null
}

export type ClientFeature = {
  id: string
  /** Called once after the first successful state load. */
  mount?(ctx: FeatureCtx): void
  /** Called after every state load / re-render. */
  onState?(state: StateRsp, ctx: FeatureCtx): void
  /** Called after every guess response. */
  onGuess?(rsp: GuessRsp, ctx: FeatureCtx): void
  /** Called once when this view saw the game finish. */
  onFinish?(rsp: GuessRsp, ctx: FeatureCtx): void
  onAnswer?(rsp: AnswerRsp, ctx: FeatureCtx): void
  onLeaderboard?(lb: LeaderboardRsp, ctx: FeatureCtx): void
  /** Rewrites the share text (e.g. colour-blind emoji). Applied in registration order. */
  transformShare?(text: string, args: ShareArgs): string
}

const features: ClientFeature[] = []

/**
 * Maps the shared context to the one a given feature sees. game.ts uses it to give features that
 * are not part of the main screen their own off-screen slots (opened from the menu instead).
 */
let ctxFor: ((id: string, base: FeatureCtx) => FeatureCtx | null) | null = null

/** Features that are switched off: none of their hooks or share transforms run. */
let switchedOff: (id: string) => boolean = () => false

/** `fn` returns null for a feature that is switched off: its hooks are skipped. */
export function setFeatureCtxResolver(
  fn: (id: string, base: FeatureCtx) => FeatureCtx | null,
  off: (id: string) => boolean = () => false,
): void {
  ctxFor = fn
  switchedOff = off
}

export function registerFeature(f: ClientFeature): void {
  if (features.some(x => x.id === f.id))
    throw Error(`duplicate feature ${f.id}`)
  features.push(f)
}

export function allFeatures(): readonly ClientFeature[] {
  return features
}

function safe(id: string, what: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    console.error(`feature ${id} ${what} failed`, err)
  }
}

export function emit<
  K extends
    | 'mount'
    | 'onState'
    | 'onGuess'
    | 'onFinish'
    | 'onAnswer'
    | 'onLeaderboard',
>(hook: K, ...args: Parameters<NonNullable<ClientFeature[K]>>): void {
  for (const f of features) {
    const fn = f[hook] as ((...a: unknown[]) => void) | undefined
    if (!fn) continue
    // Every hook takes the context as its last argument.
    const last = args.length - 1
    let a: unknown[] = args
    if (ctxFor && last >= 0) {
      const own = ctxFor(f.id, args[last] as FeatureCtx)
      if (!own) continue
      a = [...args.slice(0, last), own]
    }
    safe(f.id, hook, () => fn.apply(f, a))
  }
}

export function applyShareTransforms(text: string, args: ShareArgs): string {
  let out = text
  for (const f of features) {
    if (!f.transformShare || switchedOff(f.id)) continue
    try {
      out = f.transformShare(out, args)
    } catch (err) {
      console.error(`feature ${f.id} transformShare failed`, err)
    }
  }
  return out
}

/** A header icon button with an accessible label. */
export function toolbarButton(
  icon: string,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'tool-btn'
  b.textContent = icon
  b.title = label
  b.setAttribute('aria-label', label)
  b.addEventListener('click', onClick)
  return b
}

export function featureApi(): Pick<FeatureCtx, 'get' | 'post'> {
  return {
    get: <T>(path: string) => request<T>(path, 'GET'),
    post: <T>(path: string, body?: unknown) =>
      request<T>(path, 'POST', body ?? {}),
  }
}

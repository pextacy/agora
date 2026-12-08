// Pure / DOM-light client logic exercised in node: share transforms (colour-blind, hard mode,
// timer, adjusted score), the Reddit-comment variant, the results bar chart, the ask grouping
// preview and the splash view-model (pips, CTAs, quick-answer checks).
//
// Client modules are loaded with non-literal dynamic imports: the test project does not reference
// src/client (it type-checks with server conditions), so their shapes are declared locally below.
// '@devvit/web/client' resolves to a panic stub outside the browser; a module resolve hook swaps
// it for a small spy module, and a minimal fake DOM stands in for `document`.
import assert from 'node:assert/strict'
import {registerHooks} from 'node:module'
import {after, before, beforeEach, describe, test} from 'node:test'
import {answerKey} from '../src/cluster/cluster.ts'
import {limits} from '../src/server/config.ts'
import {filterAnswer} from '../src/server/moderation.ts'
import type {
  ErrorCode,
  GuessView,
  StateRsp,
  StreakView,
  TileView,
} from '../src/shared/api.ts'
import {
  formatElapsed,
  HARD_MODE_BONUS_PCT,
  HardModeEndpoint,
  type HardModeExtras,
  hardModeBonus,
  hardModeStrikes,
  spokenElapsed,
} from '../src/shared/features/hard-mode.ts'

// ------------------------------------------------------------------ @devvit/web/client stub

type Call = {name: string; args: unknown[]}
const devvitCalls: Call[] = []
let shareSheetImpl: (opts: unknown) => Promise<void> = async () => {}

const stub = {
  showShareSheet: (opts: unknown) => {
    devvitCalls.push({name: 'showShareSheet', args: [opts]})
    return shareSheetImpl(opts)
  },
  showLoginPrompt: (...args: unknown[]) => {
    devvitCalls.push({name: 'showLoginPrompt', args})
  },
  navigateTo: (...args: unknown[]) => {
    devvitCalls.push({name: 'navigateTo', args})
  },
  connectRealtime: (...args: unknown[]) => {
    devvitCalls.push({name: 'connectRealtime', args})
    return {disconnect: async () => {}}
  },
  disconnectRealtime: async (...args: unknown[]) => {
    devvitCalls.push({name: 'disconnectRealtime', args})
  },
}
;(globalThis as Record<string, unknown>).__agoraDevvitClientStub = stub

const STUB_URL = `data:text/javascript,${encodeURIComponent(
  [
    'const s = globalThis.__agoraDevvitClientStub',
    ...Object.keys(stub).map(k => `export const ${k} = (...a) => s.${k}(...a)`),
  ].join('\n'),
)}`

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@devvit/web/client') {
      return {url: STUB_URL, shortCircuit: true, format: 'module'}
    }
    return nextResolve(specifier, context)
  },
})

// ------------------------------------------------------------------ minimal fake DOM

type Listener = (ev: {type: string; target: FakeElement}) => void

class FakeText {
  readonly nodeType = 3
  parentNode: FakeElement | null = null
  data: string
  constructor(data: string) {
    this.data = data
  }
  get textContent(): string {
    return this.data
  }
}

type FakeNode = FakeElement | FakeText

class FakeClassList {
  private readonly el: FakeElement
  constructor(el: FakeElement) {
    this.el = el
  }
  private get list(): string[] {
    return this.el.className.split(/\s+/).filter(Boolean)
  }
  contains(c: string): boolean {
    return this.list.includes(c)
  }
  add(...cs: string[]): void {
    const l = this.list
    for (const c of cs) if (!l.includes(c)) l.push(c)
    this.el.className = l.join(' ')
  }
  remove(...cs: string[]): void {
    this.el.className = this.list.filter(c => !cs.includes(c)).join(' ')
  }
  toggle(c: string, force?: boolean): boolean {
    const on = force ?? !this.contains(c)
    if (on) this.add(c)
    else this.remove(c)
    return on
  }
}

class FakeStyle {
  readonly props = new Map<string, string>();
  [k: string]: unknown
  setProperty(name: string, value: string): void {
    this.props.set(name, value)
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? ''
  }
}

let fakeDocument: FakeDocument

class FakeElement {
  readonly nodeType = 1
  readonly tagName: string
  parentNode: FakeElement | null = null
  childNodes: FakeNode[] = []
  className = ''
  hidden = false
  disabled = false
  value = ''
  readonly dataset: Record<string, string> = {}
  readonly style = new FakeStyle()
  readonly classList = new FakeClassList(this)
  readonly attrs = new Map<string, string>()
  readonly listeners = new Map<string, Listener[]>()

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get children(): FakeElement[] {
    return this.childNodes.filter(
      (n): n is FakeElement => n instanceof FakeElement,
    )
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null
  }
  get lastElementChild(): FakeElement | null {
    return this.children.at(-1) ?? null
  }
  get parentElement(): FakeElement | null {
    return this.parentNode
  }
  get isConnected(): boolean {
    let n: FakeElement | null = this
    while (n) {
      if (n === fakeDocument.documentElement) return true
      n = n.parentNode
    }
    return false
  }
  get textContent(): string {
    return this.childNodes.map(n => n.textContent).join('')
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null
    this.childNodes = v === '' ? [] : [this.adopt(new FakeText(v))]
  }
  private adopt<N extends FakeNode>(n: N): N {
    if (n.parentNode) n.parentNode.removeChild(n)
    n.parentNode = this
    return n
  }
  private toNode(c: FakeNode | string): FakeNode {
    return typeof c === 'string' ? new FakeText(c) : c
  }
  append(...cs: (FakeNode | string)[]): void {
    for (const c of cs) this.childNodes.push(this.adopt(this.toNode(c)))
  }
  appendChild(c: FakeNode): FakeNode {
    this.append(c)
    return c
  }
  prepend(...cs: (FakeNode | string)[]): void {
    const nodes = cs.map(c => this.adopt(this.toNode(c)))
    this.childNodes.unshift(...nodes)
  }
  after(...cs: (FakeNode | string)[]): void {
    const p = this.parentNode
    if (!p) return
    const nodes = cs.map(c => this.toNode(c))
    for (const n of nodes) if (n.parentNode) n.parentNode.removeChild(n)
    const i = p.childNodes.indexOf(this)
    for (const n of nodes) n.parentNode = p
    p.childNodes.splice(i + 1, 0, ...nodes)
  }
  removeChild(c: FakeNode): FakeNode {
    const i = this.childNodes.indexOf(c)
    if (i >= 0) this.childNodes.splice(i, 1)
    c.parentNode = null
    return c
  }
  remove(): void {
    this.parentNode?.removeChild(this)
  }
  contains(n: unknown): boolean {
    let cur = n as FakeNode | null
    while (cur) {
      if (cur === this) return true
      cur = cur.parentNode
    }
    return false
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value))
    if (name === 'class') this.className = String(value)
  }
  getAttribute(name: string): string | null {
    if (name === 'class') return this.className
    return this.attrs.get(name) ?? null
  }
  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name)
  }
  addEventListener(type: string, fn: Listener): void {
    const l = this.listeners.get(type) ?? []
    l.push(fn)
    this.listeners.set(type, l)
  }
  removeEventListener(type: string, fn: Listener): void {
    const l = this.listeners.get(type) ?? []
    this.listeners.set(
      type,
      l.filter(x => x !== fn),
    )
  }
  fire(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn({type, target: this})
  }
  focus(): void {
    fakeDocument.activeElement = this
  }
  select(): void {}
  setSelectionRange(): void {}
  /** Descendants in document order. */
  descendants(): FakeElement[] {
    const out: FakeElement[] = []
    for (const c of this.children) out.push(c, ...c.descendants())
    return out
  }
  querySelectorAll(sel: string): FakeElement[] {
    return this.descendants().filter(el => matches(el, sel, this))
  }
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null
  }
}

/** Matches one compound selector: tag, .class, [attr] and [attr="value"]. */
function matchCompound(el: FakeElement, sel: string): boolean {
  const re = /^[a-z0-9-]+|\.[\w-]+|\[([\w-]+)(?:="([^"]*)")?\]/giy
  let m: RegExpExecArray | null
  let pos = 0
  re.lastIndex = 0
  while (pos < sel.length) {
    m = re.exec(sel)
    if (m === null) break
    const tok = m[0]
    pos = re.lastIndex
    if (tok.startsWith('.')) {
      if (!el.classList.contains(tok.slice(1))) return false
    } else if (tok.startsWith('[')) {
      const name = m[1] ?? ''
      const v = name.startsWith('data-')
        ? (el.dataset[
            name
              .slice(5)
              .replace(/-([a-z])/g, (_x, c: string) => c.toUpperCase())
          ] ?? el.getAttribute(name))
        : el.getAttribute(name)
      if (v === null || v === undefined) return false
      if (m[2] !== undefined && v !== m[2]) return false
    } else if (el.tagName !== tok.toUpperCase()) {
      return false
    }
  }
  assert.equal(pos, sel.length, `fake DOM cannot parse selector "${sel}"`)
  return true
}

/** Compound selectors joined by descendant combinators (spaces). */
function matches(el: FakeElement, sel: string, root: FakeElement): boolean {
  const parts = sel.trim().split(/\s+/)
  const last = parts.pop()
  if (last === undefined || !matchCompound(el, last)) return false
  let cur = el.parentNode
  while (parts.length > 0) {
    const want = parts.at(-1) ?? ''
    while (cur && cur !== root && !matchCompound(cur, want))
      cur = cur.parentNode
    if (!cur || cur === root) return false
    parts.pop()
    cur = cur.parentNode
  }
  return true
}

class FakeDocument {
  readonly documentElement = new FakeElement('html')
  readonly body = new FakeElement('body')
  activeElement: FakeElement | null = null
  visibilityState = 'visible'
  readonly listeners = new Map<string, Listener[]>()
  constructor() {
    this.documentElement.append(this.body)
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag)
  }
  getElementById(id: string): FakeElement | null {
    return (
      this.documentElement
        .descendants()
        .find(el => el.getAttribute('id') === id) ?? null
    )
  }
  querySelector(sel: string): FakeElement | null {
    return this.documentElement.querySelector(sel)
  }
  addEventListener(type: string, fn: Listener): void {
    const l = this.listeners.get(type) ?? []
    l.push(fn)
    this.listeners.set(type, l)
  }
  removeEventListener(): void {}
  execCommand(): boolean {
    return true
  }
}

const storage = new Map<string, string>()
const g = globalThis as Record<string, unknown>
const savedGlobals = new Map<string, PropertyDescriptor | undefined>()

function setGlobal(name: string, value: unknown): void {
  if (!savedGlobals.has(name)) {
    savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  }
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  })
}

fakeDocument = new FakeDocument()
setGlobal('document', fakeDocument)
setGlobal('HTMLElement', FakeElement)
setGlobal('localStorage', {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, String(v)),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
})
const clipboardWrites: string[] = []
let clipboardFails = false
setGlobal('navigator', {
  clipboard: {
    writeText: async (t: string) => {
      if (clipboardFails) throw Error('denied')
      clipboardWrites.push(t)
    },
  },
})
/** Animation frames are queued, never run automatically (tests flush them when needed). */
const frames: ((t: number) => void)[] = []
setGlobal('requestAnimationFrame', (fn: (t: number) => void) => {
  frames.push(fn)
  return frames.length
})

// ------------------------------------------------------------------ client module shapes

type ShareArgs = {
  subreddit: string
  view: GuessView
  streak: StreakView
  postDay: number
}
type ResultsArgs = ShareArgs & {
  yourAnswer: StateRsp['yourAnswer']
  justFinished: boolean
}
type FeatureCtxLike = {
  state(): StateRsp | null
  extras<T>(id: string): T | undefined
  get(path: string): Promise<unknown>
  post(path: string, body?: unknown): Promise<unknown>
  slots: Record<
    | 'toolbar'
    | 'header'
    | 'guessExtra'
    | 'resultsExtra'
    | 'askExtra'
    | 'footer',
    FakeElement
  >
  openModal(title: string, content: unknown): () => void
  toast(message: string): void
  refresh(): Promise<void>
  guess(text: string): Promise<boolean>
}
type ClientFeatureLike = {
  id: string
  mount?(ctx: FeatureCtxLike): void
  onState?(state: StateRsp, ctx: FeatureCtxLike): void
  transformShare?(text: string, args: ShareArgs): string
}
type RegistryMod = {
  allFeatures(): readonly ClientFeatureLike[]
  applyShareTransforms(text: string, args: ShareArgs): string
}
type ResultsMod = {
  buildShareText(args: ShareArgs): string
  buildRedditComment(args: ShareArgs): string
  escapeMarkdown(text: string): string
  displayScore(view: GuessView, postDay: number): number
  setFinalScore(postDay: number, score: number | null): void
  renderResults(root: FakeElement, args: ResultsArgs): void
}
type PrefsMod = {
  getPrefs(): Record<string, unknown>
  setPrefs(patch: Record<string, unknown>): Record<string, unknown>
}
type SettingsMod = {
  colorblindShare(text: string): string
  motionIsReduced(p?: Record<string, unknown>): boolean
}
type Preview = {
  kind: 'idle' | 'ok' | 'warn' | 'block'
  text: string
  key?: string
}
type AskMod = {
  ANSWER_MAX: number
  previewAnswer(raw: string, max?: number): Preview
  ordinal(n: number): string
}
type PipState = 'found' | 'hidden' | 'missed'
type SplashMod = {
  SPLASH_ANSWER_MAX: number
  pipStates(g: GuessView): PipState[]
  foundCount(g: GuessView): number
  pipsLabel(g: GuessView): string
  boardNote(s: StateRsp): string
  boardNoteLabel(s: StateRsp): string
  statusLine(s: StateRsp): string
  ctaFor(s: StateRsp): {label: string; aria: string}
  countdownText(s: StateRsp, now: number): string | null
  teaser(s: StateRsp): string
  canQuickAnswer(s: StateRsp): boolean
  checkAnswer(
    raw: string,
  ): {ok: true; text: string} | {ok: false; message: string}
  answerErrorText(code: ErrorCode | undefined, fallback: string): string
  answeredText(answer: string, count: number): string
}

async function load<T>(rel: string): Promise<T> {
  const url: string = new URL(rel, import.meta.url).href
  return (await import(url)) as T
}

let registry: RegistryMod
let results: ResultsMod
let prefs: PrefsMod
let settings: SettingsMod
let ask: AskMod
let splash: SplashMod

before(async () => {
  registry = await load<RegistryMod>('../src/client/features/registry.ts')
  results = await load<ResultsMod>('../src/client/results.ts')
  prefs = await load<PrefsMod>('../src/client/prefs.ts')
  // Same relative order as src/client/features/index.ts: settings (colour-blind) registers last.
  await load('../src/client/features/hard-mode.ts')
  settings = await load<SettingsMod>('../src/client/features/settings.ts')
  ask = await load<AskMod>('../src/client/ask.ts')
  splash = await load<SplashMod>('../src/client/features/splash-view.ts')
})

after(() => {
  // Leave hard mode with a finished game so its 1 s clock ticker is stopped.
  hardModeCtxState = finishedState
  feature('hard-mode').onState?.(finishedState, hardCtx)
  hooks.deregister()
  for (const [name, desc] of savedGlobals) {
    if (desc) Object.defineProperty(globalThis, name, desc)
    else delete g[name]
  }
  delete g.__agoraDevvitClientStub
})

// ------------------------------------------------------------------ fixtures

function tile(
  rank: number,
  label: string | null,
  share: number | null,
  found: boolean,
): TileView {
  return {rank, label, share, found}
}

function guessView(over: Partial<GuessView> = {}): GuessView {
  return {
    boardDay: 6,
    prompt: 'Name something you lose all the time',
    seeded: false,
    totalAnswers: 120,
    strikesMax: 3,
    strikes: 1,
    status: 'won',
    score: 60,
    tiles: [
      tile(1, 'Phone', 40, true),
      tile(2, 'Keys | spares', 20, true),
      tile(3, 'Wallet', 10, false),
    ],
    misses: ['socks'],
    history: ['hit', 'miss', 'hit'],
    ...over,
  }
}

const streak: StreakView = {current: 4, best: 9, playedToday: true}

function shareArgs(over: Partial<ShareArgs> = {}): ShareArgs {
  return {subreddit: 'testsub', view: guessView(), streak, postDay: 7, ...over}
}

function state(over: Partial<StateRsp> = {}): StateRsp {
  return {
    subreddit: 'testsub',
    username: 'alice',
    day: 7,
    currentDay: 7,
    isCurrentDay: true,
    guess: guessView({status: 'playing', history: [], strikes: 0, score: 0}),
    ask: {
      day: 7,
      prompt: 'Name a snack',
      open: true,
      myAnswer: null,
      answerCount: 0,
      closesAt: 1_000_000_000_000,
    },
    streak,
    yourAnswer: null,
    ...over,
  }
}

function hardExtras(over: Partial<HardModeExtras> = {}): HardModeExtras {
  return {
    signedIn: true,
    hard: false,
    locked: false,
    canToggle: false,
    strikes: 2,
    normalStrikes: 3,
    bonusPct: HARD_MODE_BONUS_PCT,
    bonus: null,
    startedAt: null,
    endedAt: null,
    elapsedMs: null,
    serverNow: Date.now(),
    ...over,
  }
}

function feature(id: string): ClientFeatureLike {
  const f = registry.allFeatures().find(x => x.id === id)
  assert.ok(f, `feature ${id} registered`)
  return f
}

// Fake feature context shared by the hard-mode tests.
const finishedState = state({guess: guessView()})
let hardModeCtxState: StateRsp | null = finishedState
let hardModeCtxExtras: HardModeExtras | undefined
const toasts: string[] = []
const posts: {path: string; body: unknown}[] = []
let refreshes = 0
const postRsp: unknown = {ok: true, data: hardExtras({hard: true})}
const slots = {
  toolbar: new FakeElement('div'),
  header: new FakeElement('div'),
  guessExtra: new FakeElement('div'),
  resultsExtra: new FakeElement('div'),
  askExtra: new FakeElement('div'),
  footer: new FakeElement('div'),
}
const hardCtx: FeatureCtxLike = {
  state: () => hardModeCtxState,
  extras: <T>(id: string) =>
    (id === 'hard-mode' ? hardModeCtxExtras : undefined) as T | undefined,
  get: async () => ({ok: false}),
  post: async (path, body) => {
    posts.push({path, body})
    return postRsp
  },
  slots,
  openModal: () => () => {},
  toast: m => void toasts.push(m),
  refresh: async () => {
    refreshes++
  },
  guess: async () => false,
}
let hardMounted = false
function mountHard(): void {
  if (hardMounted) return
  hardMounted = true
  feature('hard-mode').mount?.(hardCtx)
}

/** Lets pending promise callbacks (fake post → toast → refresh) run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r))
}

beforeEach(() => {
  prefs.setPrefs({colorblind: false, motion: 'reduced'})
  hardModeCtxExtras = undefined
  hardModeCtxState = finishedState
  devvitCalls.length = 0
  toasts.length = 0
  posts.length = 0
  clipboardWrites.length = 0
  clipboardFails = false
  shareSheetImpl = async () => {}
  for (const d of [5, 6, 7, 8]) results.setFinalScore(d, null)
})

// ================================================================== share text

describe('share text', () => {
  test('base share text: header, found/score line, hit/miss grid, streak', () => {
    const text = results.buildShareText(shareArgs())
    assert.equal(
      text,
      [
        'Agora r/testsub · Day 7',
        '2/3 found · 60 pts',
        '🟩🟥🟩',
        '4-day streak',
      ].join('\n'),
    )
  })

  test('seeded boards stay labelled; short streaks and empty history are omitted', () => {
    const text = results.buildShareText(
      shareArgs({
        view: guessView({seeded: true, history: []}),
        streak: {current: 1, best: 1, playedToday: true},
      }),
    )
    assert.deepEqual(text.split('\n'), [
      'Agora r/testsub · Day 7',
      '2/3 found · 60 pts',
      'Seeded board',
    ])
  })

  test('colour-blind mode swaps 🟩→🟦 and 🟥→🟧 only when the preference is on', () => {
    assert.equal(settings.colorblindShare('🟩🟥🟩 ok 🟨'), '🟦🟧🟦 ok 🟨')
    assert.ok(results.buildShareText(shareArgs()).includes('🟩🟥🟩'))
    prefs.setPrefs({colorblind: true})
    const text = results.buildShareText(shareArgs())
    assert.ok(text.includes('🟦🟧🟦'), text)
    assert.ok(!/🟩|🟥/u.test(text))
    assert.equal(feature('settings').transformShare?.('🟥', shareArgs()), '🟧')
  })

  test('adjusted final score (hints / hard mode) is shown with the board score', () => {
    results.setFinalScore(7, 75)
    assert.equal(results.displayScore(guessView(), 7), 75)
    // Only for finished games, and only for that day.
    assert.equal(results.displayScore(guessView({status: 'playing'}), 7), 60)
    assert.equal(results.displayScore(guessView(), 8), 60)
    const text = results.buildShareText(shareArgs())
    assert.ok(text.includes('2/3 found · 75 pts (board 60)'), text)
    results.setFinalScore(7, -3.4)
    assert.equal(results.displayScore(guessView(), 7), 0)
    results.setFinalScore(7, Number.NaN)
    assert.equal(results.displayScore(guessView(), 7), 60)
  })

  test('the hard mode line is appended for a finished game on the viewed day', () => {
    mountHard()
    hardModeCtxState = finishedState
    hardModeCtxExtras = hardExtras({
      hard: true,
      locked: true,
      bonus: 15,
      startedAt: 1000,
      endedAt: 103_000,
      elapsedMs: 102_000,
    })
    const text = results.buildShareText(shareArgs())
    assert.equal(text.split('\n').at(-1), 'Hard mode (+25%)')
    assert.ok(!text.includes('Solved in'), text)
  })

  test('no timer line for a lost game; no hard line when hard mode was not locked in', () => {
    mountHard()
    hardModeCtxState = state({guess: guessView({status: 'lost'})})
    hardModeCtxExtras = hardExtras({
      hard: true,
      locked: false,
      elapsedMs: 3_725_000,
    })
    const text = results.buildShareText(
      shareArgs({view: guessView({status: 'lost'})}),
    )
    assert.ok(!text.includes('Played for'), text)
    assert.ok(!text.includes('Hard mode'))
  })

  test('hard-mode transform leaves games in progress and other days untouched', () => {
    mountHard()
    hardModeCtxExtras = hardExtras({hard: true, locked: true, elapsedMs: 5000})
    hardModeCtxState = finishedState
    const playing = shareArgs({view: guessView({status: 'playing'})})
    assert.ok(!results.buildShareText(playing).includes('Hard mode'))
    const otherDay = shareArgs({postDay: 6})
    assert.ok(!results.buildShareText(otherDay).includes('Hard mode'))
    hardModeCtxExtras = undefined
    assert.ok(!results.buildShareText(shareArgs()).includes('Hard mode'))
  })

  test('all transforms compose: hard mode + timer + colour-blind + adjusted score', () => {
    mountHard()
    prefs.setPrefs({colorblind: true})
    results.setFinalScore(7, 75)
    hardModeCtxState = finishedState
    hardModeCtxExtras = hardExtras({
      hard: true,
      locked: true,
      bonus: 15,
      elapsedMs: 42_000,
    })
    assert.deepEqual(results.buildShareText(shareArgs()).split('\n'), [
      'Agora r/testsub · Day 7',
      '2/3 found · 75 pts (board 60)',
      '🟦🟧🟦',
      '4-day streak',
      'Hard mode (+25%)',
    ])
  })

  test('a throwing transform is skipped, the others still apply', () => {
    prefs.setPrefs({colorblind: true})
    mountHard()
    hardModeCtxState = finishedState
    hardModeCtxExtras = hardExtras({elapsedMs: 1000})
    const err = console.error
    console.error = () => {}
    const realState = hardCtx.state
    hardCtx.state = () => {
      throw Error('boom')
    }
    try {
      const text = registry.applyShareTransforms('🟩', shareArgs())
      assert.equal(text, '🟦')
    } finally {
      hardCtx.state = realState
      console.error = err
    }
  })
})

// ================================================================== reddit comment

describe('Reddit-comment share variant', () => {
  test('escapeMarkdown escapes markdown, table pipes and spoiler bangs', () => {
    assert.equal(
      results.escapeMarkdown('  *a*  | [b](c) #d!  '),
      '\\*a\\* \\| \\[b\\]\\(c\\) \\#d\\!',
    )
  })

  test('board table with spoiler-tagged labels, hidden tiles, seeded note', () => {
    const view = guessView({
      seeded: true,
      tiles: [
        tile(1, 'Phone', 40, true),
        tile(2, 'Keys | spares', 20, false),
        tile(3, null, null, false),
      ],
    })
    const c = results.buildRedditComment(shareArgs({view}))
    const parts = c.split('\n\n')
    // Share lines joined with markdown hard breaks.
    assert.ok(parts[0]?.startsWith('Agora r/testsub · Day 7  \n1/3'), parts[0])
    assert.equal(parts[1], '*“Name something you lose all the time”*')
    assert.deepEqual(parts[2]?.split('\n'), [
      '|#|Answer|Share|Found|',
      '|:-:|:-|-:|:-:|',
      '|1|>!Phone!<|40%|Yes|',
      '|2|>!Keys \\| spares!<|20%||',
      '|3|?|?||',
    ])
    assert.equal(parts[3], '^(Seeded board: sample answers, not real votes.)')
  })

  test('lines that would start a markdown block are escaped', () => {
    const c = results.buildRedditComment(
      shareArgs({view: guessView({seeded: false})}),
    )
    for (const line of c.split('\n')) {
      assert.ok(!/^\s*(#|>[^!]|\d+[.)]\s)/.test(line), line)
    }
  })
})

// ================================================================== results card

describe('results card', () => {
  test('reduced motion: no grow-in; full motion animates once per day', () => {
    prefs.setPrefs({motion: 'reduced'})
    const a = new FakeElement('div')
    results.renderResults(a, {
      ...shareArgs({postDay: 5}),
      yourAnswer: null,
      justFinished: true,
    })
    const cardA = a.querySelector('.card')
    assert.ok(cardA)
    assert.equal(cardA.classList.contains('f-results-polish-animate'), false)
    assert.equal(
      a.querySelector('.f-results-polish-hero-score .f-results-polish-count')
        ?.textContent,
      '60',
    )
    // No confetti under reduced motion.
    assert.equal(fakeDocument.body.querySelector('.confetti-piece'), null)

    prefs.setPrefs({motion: 'full'})
    const b = new FakeElement('div')
    results.renderResults(b, {
      ...shareArgs({postDay: 8}),
      yourAnswer: null,
      justFinished: false,
    })
    assert.equal(
      b.querySelector('.card')?.classList.contains('f-results-polish-animate'),
      true,
    )
    const c = new FakeElement('div')
    results.renderResults(c, {
      ...shareArgs({postDay: 8}),
      yourAnswer: null,
      justFinished: false,
    })
    assert.equal(
      c.querySelector('.card')?.classList.contains('f-results-polish-animate'),
      false,
      'second render of the same day does not replay the grow-in',
    )
    frames.length = 0
  })

  test('setFinalScore re-renders the visible results card with the adjusted score', () => {
    const root = new FakeElement('div')
    fakeDocument.body.append(root)
    try {
      results.renderResults(root, {
        ...shareArgs(),
        yourAnswer: null,
        justFinished: false,
      })
      assert.equal(
        root.querySelector('.f-results-polish-hero-score .visually-hidden')
          ?.textContent,
        '60',
      )
      results.setFinalScore(7, 45)
      assert.equal(
        root.querySelector('.f-results-polish-hero-score .visually-hidden')
          ?.textContent,
        '45',
      )
      assert.ok(
        root.textContent.includes(
          'Board score 60 pts, adjusted by bonuses and penalties.',
        ),
      )
    } finally {
      root.remove()
    }
  })

  test('your-answer recap wording (ranked, off-board, seeded)', () => {
    const recap = (yourAnswer: StateRsp['yourAnswer'], seeded = false) => {
      const root = new FakeElement('div')
      results.renderResults(root, {
        ...shareArgs({view: guessView({seeded})}),
        yourAnswer,
        justFinished: false,
      })
      return root.querySelector('.your-answer')?.textContent ?? null
    }
    const ans = {
      answer: 'phone',
      label: 'Phone',
      rank: 1,
      share: 40,
      onBoard: true,
    }
    assert.equal(
      recap(ans),
      'Your answer “phone” was #1 with 40% of r/testsub.',
    )
    assert.equal(
      recap({...ans, rank: 14, share: 1, onBoard: false}),
      'Your answer “phone” didn’t make the top 3 (1%): a true original.',
    )
    assert.equal(
      recap(ans, true),
      'Yesterday’s board was seeded, so your answer wasn’t ranked.',
    )
    assert.equal(recap(null), null)
  })

  test('Share uses the native share sheet; falls back to the clipboard when it fails', async () => {
    const root = new FakeElement('div')
    results.renderResults(root, {
      ...shareArgs(),
      yourAnswer: null,
      justFinished: false,
    })
    const btn = (label: string) =>
      root.querySelectorAll('button').find(b => b.textContent === label)
    const share = btn('Share')
    assert.ok(share)
    share.fire('click')
    await settle()
    const call = devvitCalls.find(c => c.name === 'showShareSheet')
    assert.deepEqual(call?.args[0], {
      title: 'My Agora result',
      text: results.buildShareText(shareArgs()),
    })
    assert.deepEqual(clipboardWrites, [])
    assert.equal(share.disabled, false)

    shareSheetImpl = async () => {
      throw Error('unsupported')
    }
    const warn = console.warn
    console.warn = () => {}
    try {
      share.fire('click')
      await settle()
    } finally {
      console.warn = warn
    }
    assert.deepEqual(clipboardWrites, [results.buildShareText(shareArgs())])

    btn('Copy for Reddit')?.fire('click')
    await settle()
    assert.equal(clipboardWrites[1], results.buildRedditComment(shareArgs()))
  })
})

// ================================================================== hard mode UI + timer

describe('hard mode toggle and game timer', () => {
  test('pure helpers: bonus, strikes, elapsed formatting', () => {
    assert.equal(hardModeBonus(60), 15)
    assert.equal(hardModeBonus(0), 0)
    assert.equal(hardModeBonus(-10), 0)
    assert.equal(hardModeStrikes(3), 2)
    assert.equal(hardModeStrikes(5), 2)
    assert.equal(hardModeStrikes(2), 1)
    assert.equal(hardModeStrikes(1), 1)
    assert.equal(formatElapsed(7_900), '0:07')
    assert.equal(formatElapsed(102_000), '1:42')
    assert.equal(formatElapsed(725_000), '12:05')
    assert.equal(formatElapsed(3_729_000), '1:02:09')
    assert.equal(formatElapsed(-5), '0:00')
    assert.equal(formatElapsed(Number.NaN), '0:00')
    assert.equal(spokenElapsed(102_000), '1 minute 42 seconds')
    assert.equal(spokenElapsed(3_600_000), '1 hour')
    assert.equal(spokenElapsed(0), '0 seconds')
    assert.equal(spokenElapsed(61_000), '1 minute 1 second')
  })

  test('toggle card before the first guess posts to the toggle endpoint', async () => {
    mountHard()
    const f = feature('hard-mode')
    hardModeCtxState = state()
    hardModeCtxExtras = hardExtras({canToggle: true})
    f.onState?.(hardModeCtxState, hardCtx)
    const box = slots.guessExtra.querySelector('.f-hard-mode-guess')
    assert.ok(box)
    assert.equal(box.hidden, false)
    const sw = box.querySelector('[role="switch"]')
    assert.equal(sw?.getAttribute('aria-checked'), 'false')
    assert.equal(
      box.querySelector('.f-hard-mode-desc')?.textContent,
      'Only 2 strikes instead of 3 · +25% score. Locks in at your first guess.',
    )
    const before = refreshes
    sw?.fire('click')
    await settle()
    assert.deepEqual(posts, [{path: HardModeEndpoint.Toggle, body: {on: true}}])
    assert.deepEqual(toasts, ['Hard mode on: 2 strikes, +25% score.'])
    assert.equal(refreshes, before + 1)
  })

  test('logged-out players get a login prompt instead of a request', async () => {
    mountHard()
    const f = feature('hard-mode')
    hardModeCtxState = state()
    hardModeCtxExtras = hardExtras({canToggle: true, signedIn: false})
    f.onState?.(hardModeCtxState, hardCtx)
    const sw = slots.guessExtra.querySelector('[role="switch"]')
    assert.ok(sw)
    sw.fire('click')
    await settle()
    assert.deepEqual(posts, [])
    assert.deepEqual(toasts, ['Log in to play hard mode.'])
    assert.ok(devvitCalls.some(c => c.name === 'showLoginPrompt'))
  })

  test('live clock corrects server clock skew; results show the final time', () => {
    mountHard()
    const f = feature('hard-mode')
    const now = Date.now()
    hardModeCtxState = state({guess: guessView({status: 'playing'})})
    // Server clock runs 60 s ahead of this device: the clock must not read 1:42 here.
    hardModeCtxExtras = hardExtras({
      hard: true,
      locked: true,
      startedAt: now - 42_000 + 60_000,
      serverNow: now + 60_000,
    })
    f.onState?.(hardModeCtxState, hardCtx)
    const box = slots.guessExtra.querySelector('.f-hard-mode-guess')
    assert.equal(box?.querySelector('.f-hard-mode-time')?.textContent, '0:42')
    assert.equal(
      box?.querySelector('.f-hard-mode-badge')?.textContent,
      'HARD · 2 strikes',
    )

    hardModeCtxState = finishedState
    hardModeCtxExtras = hardExtras({
      hard: true,
      locked: true,
      bonus: 15,
      startedAt: now - 102_000,
      endedAt: now,
      elapsedMs: 102_000,
    })
    f.onState?.(finishedState, hardCtx)
    assert.equal(
      box?.hidden,
      true,
      'clock hidden (and stopped) once the game ends',
    )
    const res = slots.resultsExtra.querySelector('.f-hard-mode-results')
    assert.equal(res?.hidden, false)
    const lines = res?.querySelectorAll('p.f-hard-mode-result') ?? []
    assert.equal(lines.length, 1)
    assert.ok(
      lines[0]?.textContent.includes(
        'Hard mode bonus: +15 pts (25%) on the leaderboard.',
      ),
    )
  })
})

// ================================================================== ask grouping preview

describe('ask grouping preview', () => {
  test('variants preview the same grouping key as the server clustering', () => {
    for (const raw of ['Phone', 'phones', 'My phone', 'the PHONE!!']) {
      const p = ask.previewAnswer(raw)
      assert.equal(p.kind, 'ok', raw)
      assert.equal(p.key, answerKey(raw), raw)
      assert.equal(p.key, 'phone', raw)
      assert.equal(p.text, 'Will count with: “phone”')
    }
    assert.equal(
      ask.previewAnswer('my keys').key,
      ask.previewAnswer('Keys').key,
    )
  })

  test('idle, too long, empty and ungroupable inputs', () => {
    assert.equal(ask.previewAnswer('   ').kind, 'idle')
    assert.equal(ask.previewAnswer('!!!').kind, 'block')
    const long = ask.previewAnswer('a'.repeat(31))
    assert.equal(long.kind, 'block')
    assert.equal(long.text, 'Too long. Keep it to 30 characters or fewer.')
    assert.equal(ask.previewAnswer('a'.repeat(30)).kind, 'ok')
    assert.equal(ask.previewAnswer('abcdef', 5).kind, 'block')
    assert.equal(ask.previewAnswer('the').kind, 'warn')
  })

  test('links, emails, handles and phone numbers get a soft warning', () => {
    for (const raw of [
      'www.x.com',
      'x@y.com',
      'u/spez',
      '@bob',
      '555 123 4567',
    ]) {
      assert.equal(ask.previewAnswer(raw).kind, 'warn', raw)
    }
  })

  test('preview agrees with the server filter on hard rejections and limits', () => {
    assert.equal(ask.ANSWER_MAX, limits.answerMaxLength)
    assert.equal(splash.SPLASH_ANSWER_MAX, limits.answerMaxLength)
    for (const raw of ['!!!', 'a'.repeat(31), '🍕'.repeat(31)]) {
      assert.equal(ask.previewAnswer(raw).kind, 'block', raw)
      assert.equal(filterAnswer(raw, limits.answerMaxLength).ok, false, raw)
    }
    for (const raw of [
      'Phone',
      'Pizza night 🍕🍕🍕🍕🍕🍕🍕🍕🍕🍕',
      'Crème brûlée',
    ]) {
      assert.equal(ask.previewAnswer(raw).kind, 'ok', raw)
      assert.equal(filterAnswer(raw, limits.answerMaxLength).ok, true, raw)
    }
  })

  test('ordinal suffixes', () => {
    assert.deepEqual(
      [1, 2, 3, 4, 11, 12, 13, 21, 22, 58, 101, 111, 112, 113].map(ask.ordinal),
      [
        '1st',
        '2nd',
        '3rd',
        '4th',
        '11th',
        '12th',
        '13th',
        '21st',
        '22nd',
        '58th',
        '101st',
        '111th',
        '112th',
        '113th',
      ],
    )
  })
})

// ================================================================== splash view-model

describe('splash pips and labels', () => {
  const playing = guessView({
    status: 'playing',
    strikes: 1,
    tiles: [
      tile(1, 'Phone', 40, true),
      tile(2, null, null, false),
      tile(3, null, null, false),
    ],
    history: ['hit', 'miss'],
  })

  test('pip state per tile: found / hidden while playing / missed after the game', () => {
    assert.deepEqual(splash.pipStates(playing), ['found', 'hidden', 'hidden'])
    const lost = guessView({
      status: 'lost',
      tiles: [tile(1, 'Phone', 40, true), tile(2, 'Keys', 20, false)],
    })
    assert.deepEqual(splash.pipStates(lost), ['found', 'missed'])
    assert.equal(splash.foundCount(lost), 1)
    assert.equal(
      splash.pipsLabel(playing),
      'Your board: 1 of 3 answers found, 2 hidden.',
    )
    assert.equal(
      splash.pipsLabel(lost),
      'Your board: 1 of 2 answers found, 1 missed.',
    )
  })

  test('board note and its accessible label', () => {
    const s = state({guess: playing})
    assert.equal(splash.boardNote(s), '1 of 3 found · ✕○○')
    assert.equal(splash.boardNoteLabel(s), '1 of 3 found, 2 strikes left.')
    const fresh = state({guess: {...playing, history: [], strikes: 0}})
    assert.equal(splash.boardNote(fresh), '3 answers to find · ○○○')
    assert.equal(splash.boardNoteLabel(fresh), '3 answers to find, 3 strikes.')
    assert.equal(
      splash.boardNote(
        state({
          guess: guessView({status: 'won', tiles: [tile(1, 'A', 50, true)]}),
        }),
      ),
      'All 1 found · 60 pts',
    )
    const none = state({guess: null})
    assert.equal(
      splash.boardNote(none),
      'No board yet · today’s answers build tomorrow’s board',
    )
    assert.equal(
      splash.boardNote(
        state({guess: null, ask: {...none.ask, answerCount: 1}}),
      ),
      'No board yet · 1 answer so far toward tomorrow’s board',
    )
  })

  test('CTA label per state', () => {
    assert.equal(
      splash.ctaFor(state({guess: guessView()})).label,
      'See results',
    )
    assert.equal(splash.ctaFor(state({guess: playing})).label, 'Keep playing')
    assert.equal(
      splash.ctaFor(state({guess: {...playing, history: []}})).label,
      'Play today’s board',
    )
    assert.equal(
      splash.ctaFor(
        state({guess: {...playing, history: []}, isCurrentDay: false, day: 4}),
      ).label,
      'Play Day 4’s board',
    )
    const ask = state().ask
    assert.equal(
      splash.ctaFor(state({guess: null})).label,
      'Answer today’s question',
    )
    assert.equal(
      splash.ctaFor(state({guess: null, ask: {...ask, myAnswer: 'chips'}}))
        .label,
      'Open Agora',
    )
  })

  test('status line, countdown, teaser (seeded label)', () => {
    const ask = state().ask
    assert.equal(
      splash.statusLine(state({guess: playing})),
      '2 strikes left. Keep going.',
    )
    assert.equal(
      splash.statusLine(state({guess: guessView()})),
      'Played · board cleared',
    )
    assert.equal(
      splash.statusLine(state({guess: null, ask: {...ask, myAnswer: 'x'}})),
      'Answered',
    )
    assert.equal(
      splash.statusLine(state({isCurrentDay: false, day: 3, currentDay: 7})),
      'Day 3 post · today’s game is Day 7',
    )
    const s = state()
    const h = 3_600_000
    assert.equal(
      splash.countdownText(s, s.ask.closesAt - 3 * h - 12 * 60_000),
      'Next board in 3h 12m',
    )
    assert.equal(
      splash.countdownText(s, s.ask.closesAt + 1),
      'Next board any moment now',
    )
    assert.equal(splash.countdownText(state({isCurrentDay: false}), 0), null)
    assert.equal(
      splash.teaser(state({guess: guessView({seeded: true})})),
      'Seeded board: can you guess the top 3 answers to “Name something you lose all the time”?',
    )
    assert.equal(
      splash.teaser(state({guess: guessView()})),
      'r/testsub answered “Name something you lose all the time”. Can you guess the top 3?',
    )
  })

  test('quick answer: availability, validation, messages', () => {
    const ask = state().ask
    assert.equal(splash.canQuickAnswer(state()), true)
    assert.equal(
      splash.canQuickAnswer(state({ask: {...ask, myAnswer: 'x'}})),
      false,
    )
    assert.equal(
      splash.canQuickAnswer(state({ask: {...ask, open: false}})),
      false,
    )
    assert.equal(splash.canQuickAnswer(state({isCurrentDay: false})), false)
    assert.deepEqual(splash.checkAnswer('  Hot   chips '), {
      ok: true,
      text: 'Hot chips',
    })
    assert.equal(splash.checkAnswer('   ').ok, false)
    assert.equal(splash.checkAnswer('a'.repeat(31)).ok, false)
    assert.equal(splash.checkAnswer('a'.repeat(30)).ok, true)
    assert.equal(
      splash.answerErrorText('blocked', 'x'),
      'That answer can’t be used. Try another.',
    )
    assert.equal(
      splash.answerErrorText(undefined, 'Server said no'),
      'Server said no',
    )
    assert.equal(
      splash.answerErrorText(undefined, ''),
      'Something went wrong. Try again.',
    )
    assert.equal(
      splash.answeredText('chips', 58),
      'Answered “chips” · 58 answers so far',
    )
    assert.equal(splash.answeredText('chips', 0), 'Answered “chips”')
  })

  test('quick answer length counts characters like the server (emoji are one each)', () => {
    // 22 code points but 32 UTF-16 units: the server accepts it, so the splash must too.
    const raw = 'Pizza night 🍕🍕🍕🍕🍕🍕🍕🍕🍕🍕'
    assert.equal(filterAnswer(raw, limits.answerMaxLength).ok, true)
    assert.deepEqual(splash.checkAnswer(raw), {ok: true, text: raw})
    assert.equal(splash.checkAnswer('🍕'.repeat(31)).ok, false)
  })
})

// Settings helper used by board/results animations.
test('motionIsReduced honours the in-game setting over the OS', () => {
  assert.equal(settings.motionIsReduced({motion: 'reduced'}), true)
  assert.equal(settings.motionIsReduced({motion: 'full'}), false)
  // No matchMedia in node: 'system' means full motion.
  assert.equal(settings.motionIsReduced({motion: 'system'}), false)
})

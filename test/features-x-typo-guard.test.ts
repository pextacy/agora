// Feature tests: typo-guard. The duplicate-miss matcher is unit-tested (server copy, and the
// client copy for parity); the report route and the state hook are exercised end to end through
// the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks; the client guard
// (capture-phase submit listener + chip) runs against a tiny fake DOM. The server module is
// imported for its side-effect registration (the registry index does not list it yet).
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {registerHooks} from 'node:module'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, describe, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  scheduler,
  settings,
} from '@devvit/web/server'
import '../src/server/features/typo-guard.ts'
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import {
  nextGameTally,
  parseGameTally,
  parseReport,
  TGK,
  TYPO_GUARD_REPORTS_PER_MINUTE,
} from '../src/server/features/typo-guard.ts'
import {closestMiss, guardKey} from '../src/server/features/typo-guard-match.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  isTypoGuardOutcome,
  makeTally,
  TYPO_GUARD_MAX_PER_GAME,
  TypoGuardEndpoint,
  type TypoGuardExtras,
  type TypoGuardReportRsp,
  type TypoGuardTally,
} from '../src/shared/features/typo-guard.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'typo-guard'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, username?: string) {
  ctx = {
    postId: 't3_post1',
    userId,
    username: userId ? (username ?? `Name_${userId}`) : undefined,
  }
}

function stub<T extends object>(target: T, name: string, value: unknown) {
  const own = Object.getOwnPropertyDescriptor(target, name)
  Object.defineProperty(target, name, {
    value,
    configurable: true,
    writable: true,
  })
  restore.push(() => {
    if (own) Object.defineProperty(target, name, own)
    else delete (target as Record<string, unknown>)[name]
  })
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => ({}))
  stub(settings, 'get', async () => undefined)
  stub(scheduler, 'runJob', async () => 'job1')
  server = createServer(async (req, rsp) => {
    await runWithContext(
      {
        appName: 'agora',
        subredditName: 'testsub',
        subredditId: 't5_test',
        postId: ctx.postId,
        userId: ctx.userId,
        username: ctx.username,
      } as unknown as Context,
      () => onReq(req, rsp),
    )
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  for (const r of restore.reverse()) r()
  if (!server.listening) return
  await new Promise<void>((resolve, reject) => {
    server.close(err => (err ? reject(err) : resolve()))
  })
})

beforeEach(async () => {
  mem.reset()
  fake.reset()
  as(undefined)
  const rsp = await post(Endpoint.OnAppInstall, {})
  assert.equal(rsp.status, 200)
  as('t2_alice', 'Alice')
})

// ------------------------------------------------------------------ http helpers

async function get<T>(path: string): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`)
  return {status: rsp.status, body: (await rsp.json()) as T}
}

async function post<T>(
  path: string,
  body: unknown,
): Promise<{status: number; body: T}> {
  const rsp = await fetch(`${serverURL}/${path}`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  })
  return {status: rsp.status, body: (await rsp.json()) as T}
}

function ok<T extends object>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const guess = async (g: string) =>
  ok(await post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g}))
const report = (g: unknown, outcome: unknown) =>
  post<TypoGuardReportRsp | ErrorRsp>(TypoGuardEndpoint.Report, {
    guess: g,
    outcome,
  })
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const xOf = (s: StateRsp) => s.extras?.[ID] as TypoGuardExtras | undefined
const tally = (warned: number, overridden: number): TypoGuardTally => ({
  warned,
  overridden,
  prevented: warned - overridden,
})

const HITS = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

// ================================================================== pure helpers

const CASES: [string, string[], 'same' | 'close' | null][] = [
  ['Volcano', ['volcano'], 'same'],
  ['VOLCANOES', ['Volcano'], 'same'],
  ['  dinosaurs ', ['Dinosaur'], 'same'],
  ['Café', ['cafe'], 'same'],
  ['the trombone', ['Trombone'], 'same'],
  ['Volcanp', ['Volcano'], 'close'],
  ['Vlocano', ['Volcano'], 'close'],
  ['Volcanoo', ['Volcano'], 'close'],
  ['ice cream', ['icecream'], 'same'],
  ['icecreams', ['Ice cream'], 'same'],
  ['cat', ['car'], null],
  ['cake', ['coke'], 'close'],
  ['Volcano', ['Glacier', 'Spaceship'], null],
  ['Volcano', [], null],
  ['', ['Volcano'], null],
  ['!!!', ['???'], null],
  ['Spaceships', ['Spacship'], 'close'],
  ['Mountain', ['Fountain'], 'close'],
  ['Mountains', ['Fountains', 'mountain'], 'same'],
]

test('guardKey normalises case, plurals, accents and spaces', () => {
  assert.equal(guardKey('Volcanoes'), guardKey('volcano'))
  assert.equal(guardKey('Ice Cream'), 'icecream')
  assert.equal(guardKey('Café'), 'cafe')
  assert.equal(guardKey(''), '')
  assert.equal(guardKey(null as unknown as string), '')
})

test('closestMiss: same / close / none', () => {
  for (const [g, misses, kind] of CASES) {
    const m = closestMiss(g, misses)
    assert.equal(m?.kind ?? null, kind, `${g} vs ${misses.join(',')}`)
  }
  // An exact duplicate wins over an earlier near one, and the miss is returned as typed.
  assert.deepEqual(closestMiss('Mountains', ['Fountain', 'MOUNTAIN']), {
    miss: 'MOUNTAIN',
    kind: 'same',
  })
  // Junk entries are skipped.
  assert.equal(
    closestMiss('Volcano', [null, 3, 'Volcano'] as unknown as string[])?.kind,
    'same',
  )
})

test('shared tally helpers clamp junk', () => {
  assert.deepEqual(makeTally(3, 1), tally(3, 1))
  assert.deepEqual(makeTally('4', '9'), tally(4, 4))
  assert.deepEqual(makeTally(-2, Number.NaN), tally(0, 0))
  assert.deepEqual(makeTally(2.7, undefined), tally(2, 0))
  assert.ok(isTypoGuardOutcome('warned'))
  assert.ok(isTypoGuardOutcome('overridden'))
  for (const v of ['', 'WARNED', null, 1, {}]) assert.ok(!isTypoGuardOutcome(v))
})

test('parseGameTally / nextGameTally', () => {
  assert.deepEqual(parseGameTally(null), tally(0, 0))
  assert.deepEqual(parseGameTally('nope{'), tally(0, 0))
  assert.deepEqual(parseGameTally('null'), tally(0, 0))
  assert.deepEqual(parseGameTally('{"warned":2,"overridden":5}'), tally(2, 2))
  assert.deepEqual(nextGameTally(tally(0, 0), 'warned'), tally(1, 0))
  assert.equal(nextGameTally(tally(0, 0), 'overridden'), null)
  assert.deepEqual(nextGameTally(tally(2, 1), 'overridden'), tally(2, 2))
  assert.equal(nextGameTally(tally(2, 2), 'overridden'), null)
  assert.equal(nextGameTally(tally(TYPO_GUARD_MAX_PER_GAME, 0), 'warned'), null)
})

test('parseReport validates the body', () => {
  assert.deepEqual(parseReport({guess: ' Volcano ', outcome: 'warned'}), {
    guess: 'Volcano',
    outcome: 'warned',
  })
  const bad: [Record<string, unknown>, string][] = [
    [{guess: 'x', outcome: 'nope'}, 'empty'],
    [{guess: 'x'}, 'empty'],
    [{guess: '   ', outcome: 'warned'}, 'empty'],
    [{guess: 5, outcome: 'warned'}, 'empty'],
    [{guess: 'a'.repeat(41), outcome: 'warned'}, 'too_long'],
  ]
  for (const [body, code] of bad) {
    assert.throws(
      () => parseReport(body),
      (e: unknown) => e instanceof FeatureError && e.code === code,
      JSON.stringify(body),
    )
  }
})

// ================================================================== routes

test('report requires login', async () => {
  as(undefined)
  err(await report('Volcano', 'warned'), 401, 'login_required')
})

test('report rejects bad input', async () => {
  await guess('Volcano')
  err(await report('', 'warned'), 400, 'empty')
  err(await report('Volcano', 'bogus'), 400, 'empty')
  err(await report('a'.repeat(60), 'warned'), 400, 'too_long')
})

test('warned needs a game with misses and a real duplicate', async () => {
  err(await report('Volcano', 'warned'), 404, 'not_found')
  await guess('Volcano')
  err(await report('Glacier', 'warned'), 400, 'blocked')
  const r = ok(await report('volcanoes', 'warned'))
  assert.equal(r.counted, true)
  assert.deepEqual(r.game, tally(1, 0))
  assert.deepEqual(r.total, tally(1, 0))
  assert.equal(mem.ttls.get(TGK.game(1, 't2_alice')), userDataTtlSeconds)
  assert.equal(mem.ttls.get(TGK.total('t2_alice')), userDataTtlSeconds)
})

test('overrides never exceed warnings', async () => {
  await guess('Volcano')
  const none = ok(await report('Volcano', 'overridden'))
  assert.equal(none.counted, false)
  assert.deepEqual(none.game, tally(0, 0))
  ok(await report('Volcanp', 'warned'))
  ok(await report('Volcano', 'warned'))
  const o = ok(await report('Volcano', 'overridden'))
  assert.equal(o.counted, true)
  assert.deepEqual(o.game, tally(2, 1))
  assert.deepEqual(o.total, tally(2, 1))
  ok(await report('Volcano', 'overridden'))
  const extra = ok(await report('Volcano', 'overridden'))
  assert.equal(extra.counted, false)
  assert.deepEqual(extra.total, tally(2, 2))
})

test('warnings are capped per game but the request still succeeds', async () => {
  await guess('Volcano')
  await redis.set(
    TGK.game(1, 't2_alice'),
    JSON.stringify({warned: TYPO_GUARD_MAX_PER_GAME, overridden: 0}),
  )
  const r = ok(await report('Volcano', 'warned'))
  assert.equal(r.counted, false)
  assert.equal(r.game.warned, TYPO_GUARD_MAX_PER_GAME)
  assert.deepEqual(r.total, tally(0, 0))
})

test('warned is refused once the game is over; overridden still counts', async () => {
  await guess('Volcano')
  ok(await report('Volcano', 'warned'))
  await guess('Glacier')
  await guess('Trombone')
  const s = await state()
  assert.equal(s.guess?.status, 'lost')
  err(await report('Volcano', 'warned'), 409, 'game_over')
  const o = ok(await report('Volcano', 'overridden'))
  assert.deepEqual(o.game, tally(1, 1))
})

test('reports are rate-limited per user', async () => {
  await guess('Volcano')
  for (let i = 0; i < TYPO_GUARD_REPORTS_PER_MINUTE; i++) {
    const r = await report('Volcano', 'overridden')
    assert.equal(r.status, 200)
  }
  err(await report('Volcano', 'warned'), 429, 'rate_limited')
  // Another player has their own bucket.
  as('t2_bob')
  await guess('Glacier')
  ok(await report('glaciers', 'warned'))
})

test('state extras: per game + totals, logged-in only', async () => {
  as(undefined)
  assert.equal(xOf(await state()), undefined)
  as('t2_alice')
  const fresh = xOf(await state())
  assert.deepEqual(fresh, {game: tally(0, 0), total: tally(0, 0)})
  await guess('Volcano')
  ok(await report('Volcano', 'warned'))
  ok(await report('Volcano', 'overridden'))
  ok(await report('volcanoes', 'warned'))
  assert.deepEqual(xOf(await state()), {
    game: tally(2, 1),
    total: tally(2, 1),
  })
  // Other players see only their own tallies.
  as('t2_bob')
  assert.deepEqual(xOf(await state()), {
    game: tally(0, 0),
    total: tally(0, 0),
  })
})

test('state extras survive junk in redis', async () => {
  await redis.set(TGK.game(1, 't2_alice'), '{oops')
  await redis.hSet(TGK.total('t2_alice'), {warned: 'x', overridden: '-3'})
  assert.deepEqual(xOf(await state()), {
    game: tally(0, 0),
    total: tally(0, 0),
  })
})

test('a hit is not a miss: guessing a found answer again is not a duplicate', async () => {
  const first = HITS[0] ?? 'Keys'
  await guess(first)
  err(await report(first, 'warned'), 404, 'not_found')
})

// ================================================================== client

// '@devvit/web/client' resolves to a panic stub outside the browser; swap it for a spy.
const devvitCalls: string[] = []
;(globalThis as Record<string, unknown>).__typoGuardDevvitStub = {
  showLoginPrompt: () => devvitCalls.push('showLoginPrompt'),
}
const STUB_URL = `data:text/javascript,${encodeURIComponent(
  'const s = globalThis.__typoGuardDevvitStub\nexport const showLoginPrompt = (...a) => s.showLoginPrompt(...a)',
)}`
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@devvit/web/client') {
      return {url: STUB_URL, shortCircuit: true, format: 'module'}
    }
    return nextResolve(specifier, context)
  },
})
after(() => hooks.deregister())

// ---- minimal fake DOM

type Ev = {
  type: string
  target: unknown
  key?: string
  defaultPrevented: boolean
  stopped: boolean
  preventDefault(): void
  stopImmediatePropagation(): void
  stopPropagation(): void
}
type L = (ev: Ev) => void

class El {
  tagName: string
  className = ''
  hidden = false
  readOnly = false
  disabled = false
  checked = false
  value = ''
  attrs = new Map<string, string>()
  children: (El | string)[] = []
  listeners = new Map<string, L[]>()
  private ownText = ''
  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
  }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean)
    return {contains: (c: string) => list().includes(c)}
  }
  set textContent(t: string) {
    this.children = []
    this.ownText = t
  }
  get textContent(): string {
    return (
      this.ownText +
      this.children
        .map(c => (typeof c === 'string' ? c : c.textContent))
        .join('')
    )
  }
  setAttribute(n: string, v: string) {
    this.attrs.set(n, v)
  }
  getAttribute(n: string) {
    return this.attrs.get(n) ?? null
  }
  removeAttribute(n: string) {
    this.attrs.delete(n)
  }
  addEventListener(t: string, fn: L) {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn])
  }
  append(...c: (El | string)[]) {
    this.children.push(...c)
  }
  prepend(...c: (El | string)[]) {
    this.children.unshift(...c)
  }
  replaceChildren(...c: (El | string)[]) {
    this.ownText = ''
    this.children = [...c]
  }
  focus() {
    doc.activeElement = this
  }
  select() {}
  all(): El[] {
    return this.children.flatMap(c =>
      typeof c === 'string' ? [] : [c, ...c.all()],
    )
  }
  find(cls: string): El | undefined {
    return this.all().find(e => e.classList.contains(cls))
  }
  click() {
    const ev = makeEv('click', this)
    for (const fn of this.listeners.get('click') ?? []) fn(ev)
  }
  querySelector(sel: string): El | null {
    const cls = sel.replace(/^[a-z]+/, '').split(/[.[]/)[1] ?? ''
    return this.find(cls) ?? null
  }
}
class FakeForm extends El {
  submitted: string[] = []
  requestSubmit() {
    const ev = makeEv('submit', this)
    doc.dispatch(ev)
    if (!ev.defaultPrevented) {
      this.submitted.push((this.querySelector('.guess-input') as El).value)
    }
  }
}
class FakeInput extends El {}

function makeEv(type: string, target: unknown, key?: string): Ev {
  return {
    type,
    target,
    key,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      this.defaultPrevented = true
    },
    stopImmediatePropagation() {
      this.stopped = true
    },
    stopPropagation() {
      this.stopped = true
    },
  }
}

const doc = {
  activeElement: null as El | null,
  documentElement: {dataset: {} as Record<string, string>},
  captureListeners: new Map<string, L[]>(),
  form: null as FakeForm | null,
  createElement(tag: string): El {
    if (tag === 'form') return new FakeForm(tag)
    if (tag === 'input') return new FakeInput(tag)
    return new El(tag)
  },
  addEventListener(t: string, fn: L, capture?: boolean) {
    assert.equal(capture, true, 'typo-guard listens in the capture phase')
    this.captureListeners.set(t, [...(this.captureListeners.get(t) ?? []), fn])
  },
  dispatch(ev: Ev) {
    for (const fn of this.captureListeners.get(ev.type) ?? []) fn(ev)
  },
  querySelector(sel: string) {
    return sel === 'form.guess-form' ? this.form : null
  },
  getElementById() {
    return null
  },
}
const store = new Map<string, string>()

type ClientMod = {
  closestMiss: typeof closestMiss
  guardKey: typeof guardKey
  parseLocal(v: unknown): {enabled: boolean; warned: number; overridden: number}
  warningText(m: {miss: string; kind: 'same' | 'close'}): string
  tallyLine(t: TypoGuardTally): string
}
type RegistryMod = {
  allFeatures(): readonly {
    id: string
    mount?(ctx: unknown): void
    onState?(s: unknown, ctx: unknown): void
    onGuess?(r: unknown, ctx: unknown): void
  }[]
}
type HubMod = {hubItems(): readonly {id: string; open(ctx: unknown): void}[]}
type PrefsMod = {setPrefs(patch: Record<string, unknown>): unknown}

async function load<T>(rel: string): Promise<T> {
  const url: string = new URL(rel, import.meta.url).href
  return (await import(url)) as T
}

describe('client guard', () => {
  let client: ClientMod
  let registry: RegistryMod
  let hub: HubMod
  let prefs: PrefsMod
  const posts: {path: string; body: unknown}[] = []
  let view: GuessView
  let username: string | null = 'Alice'
  let guessExtra: El
  let form: FakeForm
  let input: FakeInput
  let fctx: Record<string, unknown>

  before(async () => {
    const g = globalThis as Record<string, unknown>
    g.document = doc
    g.HTMLElement = El
    g.HTMLFormElement = FakeForm
    g.HTMLInputElement = FakeInput
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    }
    client = await load<ClientMod>('../src/client/features/typo-guard.ts')
    registry = await load<RegistryMod>('../src/client/features/registry.ts')
    hub = await load<HubMod>('../src/client/features/hub.ts')
    prefs = await load<PrefsMod>('../src/client/prefs.ts')
    view = {
      boardDay: 0,
      prompt: 'p',
      seeded: true,
      totalAnswers: 0,
      strikesMax: 3,
      strikes: 1,
      status: 'playing',
      score: 0,
      tiles: [],
      misses: ['Volcano'],
      history: ['miss'],
    }
    guessExtra = new El('div')
    fctx = {
      state: () => ({day: 1, username, guess: view}),
      extras: () => undefined,
      post: async (path: string, body: unknown) => {
        posts.push({path, body})
        return {ok: false, error: {code: 'server', error: 'x', status: 500}}
      },
      get: async () => ({ok: false}),
      slots: {guessExtra},
      openModal: (title: string, content: El) => {
        modal = {title, content}
        return () => {}
      },
      toast: () => {},
      refresh: async () => {},
      guess: async () => true,
    }
    const f = registry.allFeatures().find(x => x.id === ID)
    assert.ok(f, 'client feature registered')
    f.mount?.(fctx)
  })

  let modal: {title: string; content: El} | null = null

  beforeEach(() => {
    // prefs are cached in memory: reset the feature's slot, then the backing store.
    prefs.setPrefs({typoGuard: undefined})
    store.clear()
    posts.length = 0
    username = 'Alice'
    view = {...view, status: 'playing', misses: ['Volcano']}
    form = doc.createElement('form') as FakeForm
    form.className = 'guess-form row'
    input = doc.createElement('input') as FakeInput
    input.className = 'guess-input'
    form.append(input)
    doc.form = form
    // A fresh render clears any chip.
    const f = registry.allFeatures().find(x => x.id === ID)
    f?.onState?.({day: 1}, fctx)
  })

  const chipRoot = () => guessExtra.find('f-typo-guard') as El
  const typeAndSubmit = (v: string) => {
    input.value = v
    form.requestSubmit()
  }
  const local = () =>
    client.parseLocal(
      (JSON.parse(store.get('agora:prefs:v1') ?? '{}') as {typoGuard?: unknown})
        .typoGuard,
    )

  test('client matcher agrees with the server matcher', () => {
    for (const [g, misses] of CASES) {
      assert.deepEqual(
        client.closestMiss(g, misses),
        closestMiss(g, misses),
        `${g} vs ${misses.join(',')}`,
      )
      assert.equal(client.guardKey(g), guardKey(g))
    }
  })

  test('pure client helpers', () => {
    assert.deepEqual(client.parseLocal(undefined), {
      enabled: true,
      warned: 0,
      overridden: 0,
    })
    assert.deepEqual(
      client.parseLocal({enabled: false, warned: 3, overridden: 9}),
      {enabled: false, warned: 3, overridden: 3},
    )
    assert.match(
      client.warningText({miss: 'Volcano', kind: 'close'}),
      /You already tried something like that: “Volcano”/,
    )
    assert.match(
      client.warningText({miss: 'Volcano', kind: 'same'}),
      /You already tried that/,
    )
    assert.equal(client.tallyLine(tally(0, 0)), 'No repeats caught yet.')
    assert.equal(client.tallyLine(tally(1, 0)), '1 repeat caught · all skipped')
    assert.equal(
      client.tallyLine(tally(3, 1)),
      '3 repeats caught · 2 skipped, 1 sent anyway',
    )
  })

  test('chip is mounted at the top of guessExtra, hidden', () => {
    assert.equal(guessExtra.children[0], chipRoot())
    assert.equal(chipRoot().hidden, true)
  })

  test('a fresh guess passes straight through', () => {
    typeAndSubmit('Glacier')
    assert.deepEqual(form.submitted, ['Glacier'])
    assert.equal(chipRoot().hidden, true)
    assert.equal(posts.length, 0)
  })

  test('a duplicate is held back with a warning chip', () => {
    typeAndSubmit('Volcanoes')
    assert.deepEqual(form.submitted, [])
    const root = chipRoot()
    assert.equal(root.hidden, false)
    assert.match(root.textContent, /You already tried that: “Volcano”/)
    assert.equal(input.getAttribute('aria-describedby'), 'f-typo-guard-text')
    assert.equal(root.find('f-typo-guard-text')?.getAttribute('role'), 'alert')
    assert.deepEqual(posts, [
      {
        path: TypoGuardEndpoint.Report,
        body: {guess: 'Volcanoes', outcome: 'warned'},
      },
    ])
    assert.equal(local().warned, 1)
  })

  test('"Guess anyway" sends the guess and counts an override', () => {
    typeAndSubmit('Volcanp')
    assert.match(chipRoot().textContent, /something like that/)
    ;(chipRoot().find('f-typo-guard-anyway') as El).click()
    assert.deepEqual(form.submitted, ['Volcanp'])
    assert.equal(chipRoot().hidden, true)
    assert.equal(local().overridden, 1)
    assert.deepEqual(
      posts.map(p => (p.body as {outcome: string}).outcome),
      ['warned', 'overridden'],
    )
  })

  test('Enter again on the same guess confirms', () => {
    typeAndSubmit('volcano')
    typeAndSubmit(' Volcano ')
    assert.deepEqual(form.submitted, [' Volcano '])
    assert.equal(local().warned, 1)
    assert.equal(local().overridden, 1)
  })

  test('editing the guess hides the chip; a new duplicate warns again', () => {
    typeAndSubmit('Volcano')
    input.value = 'Volcanos'
    doc.dispatch(makeEv('input', input))
    assert.equal(chipRoot().hidden, false, 'same key keeps the chip')
    input.value = 'Glac'
    doc.dispatch(makeEv('input', input))
    assert.equal(chipRoot().hidden, true)
    assert.equal(input.getAttribute('aria-describedby'), null)
    typeAndSubmit('Volcanoo')
    assert.deepEqual(form.submitted, [])
    assert.equal(local().warned, 2)
  })

  test('Escape in the input dismisses the chip', () => {
    typeAndSubmit('Volcano')
    const ev = makeEv('keydown', input, 'Escape')
    doc.dispatch(ev)
    assert.equal(chipRoot().hidden, true)
    assert.equal(ev.stopped, true)
  })

  test('"Edit guess" hides the chip and focuses the input', () => {
    typeAndSubmit('Volcano')
    ;(chipRoot().find('f-typo-guard-edit') as El).click()
    assert.equal(chipRoot().hidden, true)
    assert.equal(doc.activeElement, input)
    assert.deepEqual(form.submitted, [])
  })

  test('busy form, finished game, disabled guard and logged-out reports', () => {
    input.readOnly = true
    typeAndSubmit('Volcano')
    assert.deepEqual(form.submitted, ['Volcano'])
    input.readOnly = false

    view = {...view, status: 'won'}
    typeAndSubmit('Volcano')
    assert.equal(form.submitted.length, 2)
    view = {...view, status: 'playing'}

    store.set('agora:prefs:v1', JSON.stringify({typoGuard: {enabled: false}}))
    // prefs are cached in memory: flip through the hub panel instead.
    modal = null
    hub
      .hubItems()
      .find(i => i.id === ID)
      ?.open(fctx)
    assert.ok(modal)
    const toggle = (modal as {content: El}).content.find(
      'f-typo-guard-toggle',
    ) as El
    assert.equal(toggle.checked, true)
    toggle.checked = false
    for (const fn of toggle.listeners.get('change') ?? []) {
      fn(makeEv('change', toggle))
    }
    typeAndSubmit('Volcano')
    assert.equal(form.submitted.length, 3)
    toggle.checked = true
    for (const fn of toggle.listeners.get('change') ?? []) {
      fn(makeEv('change', toggle))
    }

    username = null
    typeAndSubmit('Volcano')
    assert.equal(form.submitted.length, 3, 'still guarded when logged out')
    assert.equal(posts.length, 0, 'no server report when logged out')
  })

  test('the hub panel shows local stats and a login button when logged out', () => {
    username = null
    typeAndSubmit('Volcano')
    typeAndSubmit('Volcano')
    modal = null
    hub
      .hubItems()
      .find(i => i.id === ID)
      ?.open(fctx)
    const m = modal as unknown as {title: string; content: El}
    assert.equal(m.title, 'Typo guard')
    assert.match(m.content.textContent, /This device/)
    assert.match(m.content.textContent, /1 repeat caught · 0 skipped, 1 sent/)
    assert.match(m.content.textContent, /Log in to sync stats/)
    const login = m.content
      .all()
      .find(e => e.tagName === 'BUTTON' && /Log in/.test(e.textContent))
    login?.click()
    assert.ok(devvitCalls.includes('showLoginPrompt'))
  })
})

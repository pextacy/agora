// Feature tests: sub-branding. Palette contrast in both themes, pure helpers, and the save route
// plus state extras end to end through the real router with the in-memory Redis/Reddit mocks.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  scheduler,
  settings,
} from '@devvit/web/server'
import {onReq} from '../src/server/server.ts'
import {Endpoint, type ErrorRsp, type StateRsp} from '../src/shared/api.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

import '../src/server/features/sub-branding.ts'
import {readFileSync} from 'node:fs'
import {
  DEFAULT_BRANDING,
  parseBranding,
  SBK,
  validateBranding,
} from '../src/server/features/sub-branding.ts'
import {FeatureError} from '../src/server/hooks.ts'
import {
  ACCENT_IDS,
  ACCENTS,
  cleanSubtitle,
  contrastRatio,
  isAccentId,
  isSubBrandingExtras,
  luminance,
  SUBTITLE_MAX,
  SubBrandingEndpoint,
  type SubBrandingExtras,
  type SubBrandingSaveRsp,
} from '../src/shared/features/sub-branding.ts'

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}
/** Acts as a moderator (the cached mod check in src/server/perm.ts). */
function asMod(userId = 't2_mod') {
  as(userId)
  mem.set(`agora:mod:name_${userId}`.toLowerCase(), '1')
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

/** Redis commands other registered features may call that the shared mock lacks. */
function patchMissingRedis(): void {
  const rankRange = redis.zRange.bind(redis)
  stub(
    redis,
    'zRange',
    async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: {by: 'score' | 'lex' | 'rank'; reverse?: boolean},
    ) => {
      if (opts?.by !== 'score') return rankRange(key, start, stop, opts)
      const lo = start === '-inf' ? -Infinity : Number(start)
      const hi = stop === '+inf' || stop === 'inf' ? Infinity : Number(stop)
      const all = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= lo && m.score <= hi)
      return opts.reverse ? all.reverse() : all
    },
  )
  stub(
    redis,
    'zRemRangeByScore',
    async (key: string, min: number, max: number) => {
      const gone = mem
        .zRange(key, 0, -1)
        .filter(m => m.score >= min && m.score <= max)
        .map(m => m.member)
      return gone.length > 0 ? mem.zRem(key, gone) : 0
    },
  )
}

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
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
  as('t2_alice')
})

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

function ok<T>(r: {status: number; body: unknown}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  assert.equal((r.body as ErrorRsp).code, code, JSON.stringify(r.body))
}

const state = async () => ok<StateRsp>(await get<StateRsp>(Endpoint.State))

const ID = 'sub-branding'
const xOf = (s: StateRsp) => s.extras?.[ID] as SubBrandingExtras | undefined

// Theme surfaces from public/styles.css that accent text and buttons sit on.
const LIGHT = {
  surface: '#faf7f1',
  marble: '#eee8dd',
  surface2: '#f2ece2',
  ink: '#2a241d',
}
const DARK = {
  surface: '#24211c',
  marble: '#191714',
  surface2: '#2d2923',
  ink: '#f0e7d8',
}

// ------------------------------------------------------------------ palette

test('contrast maths matches known WCAG values', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff') * 10) / 10, 21)
  assert.equal(contrastRatio('#777777', '#777777'), 1)
  assert.ok(Number.isNaN(luminance('red')))
})

test('every accent passes AA (4.5:1) in light and dark', () => {
  for (const id of ACCENT_IDS) {
    const a = ACCENTS[id]
    for (const [theme, tones, bg] of [
      ['light', a.light, LIGHT],
      ['dark', a.dark, DARK],
    ] as const) {
      const where = `${id} ${theme}`
      for (const surface of [bg.surface, bg.marble, bg.surface2]) {
        assert.ok(
          contrastRatio(tones.accent, surface) >= 4.5,
          `${where} accent on ${surface}`,
        )
      }
      assert.ok(
        contrastRatio(tones.ink, tones.accent) >= 4.5,
        `${where} ink on accent`,
      )
      assert.ok(
        contrastRatio(tones.accent, tones.wash) >= 4.5,
        `${where} accent on wash`,
      )
      assert.ok(contrastRatio(bg.ink, tones.wash) >= 7, `${where} text on wash`)
    }
  }
})

test('the default accent equals the stylesheet accent', () => {
  const css = readFileSync(
    new URL('../public/styles.css', import.meta.url),
    'utf8',
  )
  assert.ok(css.includes(`--accent: ${ACCENTS.verdigris.light.accent};`))
  assert.ok(css.includes(`--accent: ${ACCENTS.verdigris.dark.accent};`))
})

test('the stylesheet maps every variable the client sets', () => {
  const css = readFileSync(
    new URL('../src/client/features/sub-branding.css', import.meta.url),
    'utf8',
  )
  for (const t of ['l', 'd'])
    for (const k of ['accent', 'ink', 'wash'])
      assert.ok(css.includes(`var(--f-sub-branding-${t}-${k})`), `${t}-${k}`)
})

// ------------------------------------------------------------------ helpers

test('cleanSubtitle and guards', () => {
  assert.equal(cleanSubtitle(5), '')
  assert.equal(cleanSubtitle('  Our\n daily\tvote  '), 'Our daily vote')
  assert.equal(isAccentId('plum'), true)
  assert.equal(isAccentId('toString'), false)
  assert.equal(
    isSubBrandingExtras({accent: 'plum', subtitle: '', isMod: false}),
    true,
  )
  assert.equal(
    isSubBrandingExtras({accent: 'neon', subtitle: '', isMod: false}),
    false,
  )
})

test('parseBranding falls back field by field', () => {
  assert.deepEqual(parseBranding(null), DEFAULT_BRANDING)
  assert.deepEqual(parseBranding('{x'), DEFAULT_BRANDING)
  assert.deepEqual(
    parseBranding(JSON.stringify({accent: 'neon', subtitle: 'Hi'})),
    {
      accent: 'verdigris',
      subtitle: 'Hi',
    },
  )
  assert.deepEqual(
    parseBranding(
      JSON.stringify({accent: 'pine', subtitle: 'x'.repeat(SUBTITLE_MAX + 1)}),
    ),
    {accent: 'pine', subtitle: ''},
  )
})

test('validateBranding checks colour, length and the filter', () => {
  assert.deepEqual(
    validateBranding({accent: 'slate', subtitle: '  Daily vote '}),
    {
      accent: 'slate',
      subtitle: 'Daily vote',
    },
  )
  assert.deepEqual(validateBranding({accent: 'slate'}), {
    accent: 'slate',
    subtitle: '',
  })
  const code = (b: Record<string, unknown>) => {
    try {
      validateBranding(b)
      return 'ok'
    } catch (e) {
      assert.ok(e instanceof FeatureError)
      return e.code
    }
  }
  assert.equal(code({accent: '#ff0000'}), 'empty')
  assert.equal(code({accent: 'pine', subtitle: 7}), 'too_long')
  assert.equal(
    code({accent: 'pine', subtitle: 'x'.repeat(SUBTITLE_MAX + 1)}),
    'too_long',
  )
  assert.equal(
    code({accent: 'pine', subtitle: 'Join us at example.com'}),
    'blocked',
  )
})

// ------------------------------------------------------------------ routes

test('only moderators can save; extras reach every viewer once set', async () => {
  assert.equal(
    xOf(await state()),
    undefined,
    'default look sends nothing to players',
  )
  err(await post(SubBrandingEndpoint.Save, {accent: 'pine'}), 403, 'blocked')
  as(undefined)
  err(
    await post(SubBrandingEndpoint.Save, {accent: 'pine'}),
    401,
    'login_required',
  )

  asMod()
  assert.deepEqual(xOf(await state()), {
    accent: 'verdigris',
    subtitle: '',
    isMod: true,
  })
  err(await post(SubBrandingEndpoint.Save, {accent: 'neon'}), 400, 'empty')
  const saved = ok<SubBrandingSaveRsp>(
    await post(SubBrandingEndpoint.Save, {
      accent: 'pine',
      subtitle: 'The daily vote',
    }),
  )
  assert.deepEqual(saved.branding, {accent: 'pine', subtitle: 'The daily vote'})

  as('t2_alice')
  assert.deepEqual(xOf(await state()), {
    accent: 'pine',
    subtitle: 'The daily vote',
    isMod: false,
  })
  as(undefined)
  assert.equal(xOf(await state())?.accent, 'pine')

  asMod()
  ok(await post(SubBrandingEndpoint.Save, {accent: 'verdigris', subtitle: ''}))
  assert.equal(
    mem.get(SBK.config),
    undefined,
    'the default look deletes the key',
  )
  as('t2_alice')
  assert.equal(xOf(await state()), undefined)
})

test('saves are rate limited per moderator', async () => {
  asMod()
  for (let i = 0; i < 10; i++)
    ok(await post(SubBrandingEndpoint.Save, {accent: 'plum', subtitle: ''}))
  err(
    await post(SubBrandingEndpoint.Save, {accent: 'plum'}),
    429,
    'rate_limited',
  )
})

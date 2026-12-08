// Feature tests: client-errors. Pure sanitising / signature helpers, the client report builder,
// the counters (dedupe by signature, daily cap, no user ids stored) and the public report route.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import '../src/server/features/client-errors.ts'
import {
  ANON_REPORTS_PER_MINUTE,
  CEK,
  NEW_SIGNATURES_PER_REPORTER,
  REPORTS_PER_MINUTE,
  readErrorTotals,
  recordError,
  summarize,
} from '../src/server/features/client-errors.ts'
import {
  type ClientErrorRsp,
  ClientErrorsEndpoint,
  ERROR_MSG_MAX,
  errorSignature,
  isNoise,
  SIGNATURES_PER_DAY,
  sanitizeErrorText,
  stackTopLine,
  toReport,
  utcStamp,
} from '../src/shared/features/client-errors.ts'
import {
  as,
  err,
  mem,
  ok,
  post,
  useHarness,
} from './helpers/mod-audit-log-harness.ts'

useHarness()

const report = (body: unknown) =>
  post<ClientErrorRsp>(ClientErrorsEndpoint.Report, body)
const today = () => mem.hGetAll(CEK.day(utcStamp(Date.now())))

// ------------------------------------------------------------------ pure helpers

test('sanitizeErrorText scrubs ids, names, emails and URLs', () => {
  assert.equal(
    sanitizeErrorText('Bad t2_abc12 by u/Some_User at a@b.co', 200),
    'Bad t*_* by u/* at *@*',
  )
  assert.equal(
    sanitizeErrorText(
      'at f (https://x.devvit.net/assets/game.js?v=3#a:10:2)',
      200,
    ),
    'at f (game.js:10:2)',
  )
  assert.equal(sanitizeErrorText('a\nb\u0000c', 200), 'a b c')
  assert.equal(
    sanitizeErrorText('x'.repeat(500), ERROR_MSG_MAX).length,
    ERROR_MSG_MAX,
  )
  assert.equal(sanitizeErrorText(5, 10), '')
})

test('stackTopLine finds the first frame in V8 and Safari stacks', () => {
  assert.equal(
    stackTopLine(
      'TypeError: x\n    at render (game.js:1:2)\n    at y (z.js:3:4)',
    ),
    'at render (game.js:1:2)',
  )
  assert.equal(
    stackTopLine('render@game.js:10:5\nother@a.js:1:1'),
    'render@game.js:10:5',
  )
  assert.equal(stackTopLine('just text'), '')
  assert.equal(stackTopLine(undefined), '')
})

test('errorSignature is stable and kind-sensitive; isNoise', () => {
  const a = errorSignature('error', 'm', 't')
  assert.equal(a, errorSignature('error', 'm', 't'))
  assert.notEqual(a, errorSignature('rejection', 'm', 't'))
  assert.match(a, /^[0-9a-z]+$/)
  assert.equal(isNoise('Script error.'), true)
  assert.equal(isNoise(''), true)
  assert.equal(isNoise('ResizeObserver loop limit exceeded'), true)
  assert.equal(isNoise('TypeError: x is undefined'), false)
})

test('client toReport builds a sanitized report or skips noise', () => {
  const e = new TypeError('boom for t2_zz')
  const r = toReport('error', e)
  assert.equal(r?.kind, 'error')
  assert.equal(r?.message, 'TypeError: boom for t*_*')
  assert.ok(r?.top?.startsWith('at '))
  assert.equal(toReport('error', null, 'Script error.'), null)
  assert.deepEqual(toReport('rejection', 'plain reason'), {
    kind: 'rejection',
    message: 'plain reason',
    top: '',
  })
  assert.equal(toReport('rejection', {message: 'obj'})?.message, 'obj')
})

test('summarize sums days and ranks the top errors', () => {
  const m = (k: string, msg: string) => JSON.stringify({k, m: msg, t: ''})
  const out = summarize([
    {
      _total: '3',
      'c:a': '2',
      'm:a': m('error', 'A'),
      'c:b': '1',
      'm:b': m('rejection', 'B'),
    },
    {_total: '4', 'c:b': '4', 'm:b': m('rejection', 'B'), 'c:x': '9'},
  ])
  assert.equal(out.today, 3)
  assert.equal(out.week, 7)
  assert.deepEqual(
    out.top.map(e => [e.sig, e.count, e.kind]),
    [
      ['b', 5, 'rejection'],
      ['a', 2, 'error'],
    ],
  )
})

// ------------------------------------------------------------------ store

test('recordError dedupes by signature and caps distinct signatures per day', async () => {
  await recordError('error', 'E1', 'at a')
  await recordError('error', 'E1', 'at a')
  await recordError('error', 'E2', '')
  let totals = await readErrorTotals()
  assert.equal(totals.today, 3)
  assert.equal(totals.top[0]?.message, 'E1')
  assert.equal(totals.top[0]?.count, 2)
  for (let i = 0; i < SIGNATURES_PER_DAY + 5; i++) {
    await recordError('error', `many ${i}`, '')
  }
  const h = today()
  const sigs = Object.keys(h).filter(f => f.startsWith('m:')).length
  assert.equal(sigs, SIGNATURES_PER_DAY)
  assert.ok(Number(h._other) >= 5)
  totals = await readErrorTotals()
  assert.equal(totals.today, 3 + SIGNATURES_PER_DAY + 5)
  assert.ok(mem.ttls.get(CEK.day(utcStamp(Date.now()))) !== undefined)
})

test('one reporter adds at most a few new signatures a day', async () => {
  mem.del(CEK.day(utcStamp(Date.now())))
  for (let i = 0; i < NEW_SIGNATURES_PER_REPORTER + 4; i++) {
    await recordError('error', `spam ${i}`, '', Date.now(), 't2_spammer')
  }
  // Known signatures still count for everyone.
  await recordError('error', 'spam 0', '', Date.now(), 't2_spammer')
  const h = today()
  assert.equal(
    Object.keys(h).filter(f => f.startsWith('m:')).length,
    NEW_SIGNATURES_PER_REPORTER,
  )
  assert.equal(Number(h._other), 4)
  // Another player can still add a new one.
  await recordError('error', 'real bug', '', Date.now(), 't2_other')
  assert.ok(Object.values(today()).some(v => String(v).includes('real bug')))
})

// ------------------------------------------------------------------ route

test('report route validates and counts without storing who sent it', async () => {
  as('t2_alice', 'alice_name')
  err(await report({kind: 'boom', message: 'x'}), 400, 'empty')
  err(await report({kind: 'error'}), 400, 'empty')
  err(await report({kind: 'error', message: 'x'.repeat(3000)}), 400, 'too_long')
  const noise = ok(await report({kind: 'error', message: 'Script error.'}))
  assert.equal(noise.counted, false)
  const r = ok(
    await report({
      kind: 'error',
      message: 'TypeError: nope',
      top: 'at f (https://h/x/game.js?q=1:1:1)',
    }),
  )
  assert.equal(r.counted, true)
  const totals = await readErrorTotals()
  assert.equal(totals.top[0]?.top, 'at f (game.js:1:1)')
  const stored = JSON.stringify(today())
  assert.doesNotMatch(stored, /t2_alice|alice_name/)
})

test('report route works logged out and is rate limited', async () => {
  as(undefined)
  ok(await report({kind: 'rejection', message: 'anon'}))
  as('t2_spam')
  for (let i = 0; i < REPORTS_PER_MINUTE; i++) {
    ok(await report({kind: 'error', message: `e${i}`}))
  }
  err(await report({kind: 'error', message: 'one more'}), 429, 'rate_limited')
  assert.ok(ANON_REPORTS_PER_MINUTE > REPORTS_PER_MINUTE)
})

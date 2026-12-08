// Feature tests: mod-health. Pure hook summary and health assessment, and the mods-only status
// route reading real rollover progress, the pause and client error counters.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {redis} from '@devvit/web/server'
import '../src/server/features/mod-health.ts'
import {getCurrentDay} from '../src/server/days.ts'
import {recordError} from '../src/server/features/client-errors.ts'
import {rolloverHookIds} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {Endpoint, type StateRsp} from '../src/shared/api.ts'
import {GamePauseEndpoint} from '../src/shared/features/game-pause.ts'
import {
  assessHealth,
  ERRORS_WARN_PER_DAY,
  HOOK_MAX_TRIES,
  HOOKS_STALE_MS,
  ModHealthEndpoint,
  type ModHealthRsp,
  OVERDUE_MS,
  summarizeHooks,
} from '../src/shared/features/mod-health.ts'
import {
  as,
  asMod,
  err,
  get,
  ok,
  post,
  useHarness,
} from './helpers/mod-audit-log-harness.ts'

useHarness()

const status = () => get<ModHealthRsp>(ModHealthEndpoint.Status)

// ------------------------------------------------------------------ pure helpers

test('summarizeHooks classifies ok, pending and failed hooks', () => {
  assert.equal(summarizeHooks(3, {}, ['a']), null)
  assert.equal(summarizeHooks(3, null, ['a']), null)
  const s = summarizeHooks(
    3,
    {
      _started: '100',
      'try:a': '1',
      'ok:a': '1',
      'try:b': String(HOOK_MAX_TRIES),
      'try:c': '1',
    },
    ['a', 'b', 'c', 'd'],
  )
  assert.deepEqual(s, {
    day: 3,
    startedAt: 100,
    completeAt: null,
    total: 4,
    ok: 1,
    pending: [
      {id: 'c', tries: 1},
      {id: 'd', tries: 0},
    ],
    failed: [{id: 'b', tries: HOOK_MAX_TRIES}],
  })
})

function base(
  over: Partial<Omit<ModHealthRsp, 'level' | 'notes'>> = {},
): Omit<ModHealthRsp, 'level' | 'notes'> {
  const now = 10_000_000_000
  return {
    now,
    currentDay: 4,
    dayStartedAt: now - 3_600_000,
    nextRolloverAt: now + 3_600_000,
    hasPost: true,
    answersClosed: false,
    rolloverRunning: false,
    lastRollover: {fromDay: 3, at: now - 3_600_000},
    hooks: {
      day: 3,
      startedAt: now - 3_600_000,
      completeAt: now - 3_500_000,
      total: 2,
      ok: 2,
      pending: [],
      failed: [],
    },
    pause: null,
    errors: {today: 0, week: 0, top: []},
    ...over,
  }
}

test('assessHealth levels and notes', () => {
  assert.deepEqual(assessHealth(base()), {level: 'ok', notes: []})
  const now = base().now
  const overdue = assessHealth(base({nextRolloverAt: now - OVERDUE_MS - 1}))
  assert.equal(overdue.level, 'error')
  assert.match(overdue.notes[0] ?? '', /overdue/)
  // A pause explains a "late" close.
  const paused = assessHealth(
    base({
      nextRolloverAt: now - OVERDUE_MS - 1,
      pause: {until: now + 1, day: 4},
    }),
  )
  assert.equal(paused.level, 'warn')
  assert.deepEqual(paused.notes, ['The game is paused.'])
  const failed = assessHealth(
    base({
      hooks: {
        ...(base().hooks as NonNullable<ModHealthRsp['hooks']>),
        ok: 1,
        failed: [{id: 'x', tries: 3}],
      },
    }),
  )
  assert.equal(failed.level, 'error')
  const stale = assessHealth(
    base({
      hooks: {
        day: 3,
        startedAt: now - HOOKS_STALE_MS - 1,
        completeAt: null,
        total: 2,
        ok: 1,
        pending: [{id: 'y', tries: 1}],
        failed: [],
      },
    }),
  )
  assert.equal(stale.level, 'warn')
  assert.equal(assessHealth(base({hasPost: false})).level, 'warn')
  assert.equal(
    assessHealth(
      base({errors: {today: ERRORS_WARN_PER_DAY + 1, week: 0, top: []}}),
    ).level,
    'warn',
  )
  assert.equal(assessHealth(base({currentDay: 0})).level, 'error')
  // Notes are plain sentences: no em dashes or exclamation marks.
  for (const n of [...overdue.notes, ...failed.notes, ...stale.notes]) {
    assert.doesNotMatch(n, /[—!]/)
  }
})

// ------------------------------------------------------------------ route

test('status route: login required, mods only', async () => {
  as(undefined)
  err(await status(), 401, 'login_required')
  as('t2_bob')
  err(await status(), 403, 'blocked')
  const s = ok(await get<StateRsp>(Endpoint.State))
  assert.deepEqual(s.extras?.['mod-health'], {isMod: false})
})

test('fresh install is healthy', async () => {
  asMod()
  const r = ok(await status())
  assert.equal(r.currentDay, 1)
  assert.equal(r.hasPost, true)
  assert.equal(r.lastRollover, null)
  assert.equal(r.hooks, null)
  assert.equal(r.level, 'ok', r.notes.join(' '))
})

test('after a rollover: last rollover and hook progress are reported', async () => {
  asMod()
  ok(await post(Endpoint.FormRollover, {confirm: true}))
  const r = ok(await status())
  assert.equal(r.currentDay, 2)
  assert.equal(r.lastRollover?.fromDay, 1)
  assert.ok((r.lastRollover?.at ?? 0) > 0)
  const h = r.hooks
  assert.ok(h)
  assert.equal(h.total, rolloverHookIds().length)
  assert.equal(h.ok + h.pending.length + h.failed.length, h.total)
})

test('failed rollover hooks make the status an error', async () => {
  asMod()
  ok(await post(Endpoint.FormRollover, {confirm: true}))
  const day = (await getCurrentDay()) - 1
  const id = rolloverHookIds()[0]
  assert.ok(id)
  await redis.hDel(K.rolloverHooks(day), [`ok:${id}`, '_complete'])
  await redis.hSet(K.rolloverHooks(day), {
    [`try:${id}`]: String(HOOK_MAX_TRIES),
  })
  const r = ok(await status())
  assert.equal(r.level, 'error')
  assert.deepEqual(r.hooks?.failed, [{id, tries: HOOK_MAX_TRIES}])
})

test('client errors and the pause show up', async () => {
  await recordError('error', 'TypeError: a', 'at x (game.js:1:1)')
  await recordError('error', 'TypeError: a', 'at x (game.js:1:1)')
  await recordError('rejection', 'B', '')
  asMod()
  ok(await post(GamePauseEndpoint.Pause, {days: 2}))
  const r = ok(await status())
  assert.equal(r.errors.today, 3)
  assert.equal(r.errors.top[0]?.message, 'TypeError: a')
  assert.equal(r.errors.top[0]?.count, 2)
  assert.equal(r.pause?.day, 1)
  assert.equal(r.nextRolloverAt, r.pause?.until)
  assert.equal(r.level, 'warn')
})

// Feature tests: game-pause. Pure helpers; the pause/resume routes; and the behaviour against the
// real rollover (src/schedule/rollover.ts) through the scheduler and mod endpoints: scheduled
// rollovers are held (by closesAt and by the gate when closesAt drifted), mod-forced rollovers
// still run and carry the pause over, an expired pause lets the day roll, and a paused day
// bridges streaks.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {redis} from '@devvit/web/server'
import '../src/server/features/game-pause.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {
  closesAtFor,
  getCurrentDay,
  getDayMeta,
  nextRolloverAt,
} from '../src/server/days.ts'
import {
  GPK,
  isPausedDay,
  normalCloseFor,
  parsePause,
  readPause,
} from '../src/server/features/game-pause.ts'
import {readModLog} from '../src/server/features/mod-audit-log-store.ts'
import {runRolloverGate} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {getStreak} from '../src/server/scores.ts'
import {Endpoint, type StateRsp} from '../src/shared/api.ts'
import {
  bannerText,
  GamePauseEndpoint,
  type GamePauseExtras,
  type GamePauseRsp,
  isGamePauseExtras,
  PAUSE_DAYS_MAX,
  parsePauseDays,
  pauseEnd,
} from '../src/shared/features/game-pause.ts'
import {
  as,
  asMod,
  err,
  get,
  inContext,
  mem,
  ok,
  post,
  useHarness,
} from './helpers/mod-audit-log-harness.ts'

useHarness()

const dayMs = 86_400_000
const pause = (days: unknown) =>
  post<GamePauseRsp>(GamePauseEndpoint.Pause, {days})
const resume = () => post<GamePauseRsp>(GamePauseEndpoint.Resume, {})
const tick = () => post(Endpoint.SchedulerRollover, {})
const extrasOf = async (): Promise<GamePauseExtras> => {
  const s = ok(await get<StateRsp>(Endpoint.State))
  const x = s.extras?.['game-pause']
  assert.ok(isGamePauseExtras(x))
  return x
}

/** Makes the open day old and overdue, as if its normal close passed an hour ago. */
async function makeOverdue(day: number): Promise<void> {
  const now = Date.now()
  await redis.hSet(K.dayMeta(day), {
    startedAt: String(now - 3 * dayMs),
    closesAt: String(now - 3_600_000),
  })
}

// ------------------------------------------------------------------ pure helpers

test('parsePauseDays accepts whole days 1..14 only', () => {
  assert.equal(parsePauseDays(1), 1)
  assert.equal(parsePauseDays('7'), 7)
  assert.equal(parsePauseDays(PAUSE_DAYS_MAX), PAUSE_DAYS_MAX)
  for (const bad of [0, 15, 2.5, -1, 'x', null, undefined, '', {}]) {
    assert.equal(parsePauseDays(bad), null, String(bad))
  }
})

test('pauseEnd and normalCloseFor', () => {
  assert.equal(pauseEnd(1000, 2), 1000 + 2 * dayMs)
  const now = Date.now()
  const started = now - 3 * dayMs
  assert.equal(normalCloseFor({startedAt: started}, now), nextRolloverAt(now))
  assert.equal(
    normalCloseFor({startedAt: now}, now),
    Math.max(closesAtFor(now), nextRolloverAt(now)),
  )
})

test('parsePause rejects malformed state', () => {
  assert.equal(parsePause(null), null)
  assert.equal(parsePause({}), null)
  assert.equal(parsePause({until: '5', day: '0'}), null)
  assert.deepEqual(
    parsePause({until: '5', day: '2', normalClose: '3', since: '1', by: 'm'}),
    {until: 5, day: 2, normalClose: 3, since: 1, by: 'm'},
  )
})

test('bannerText is plain: no em dash, no exclamation', () => {
  const t = bannerText(Date.UTC(2026, 11, 13, 12), 'en-GB')
  assert.match(t, /^Agora is on a break until /)
  assert.doesNotMatch(t, /[—!]/)
  assert.match(t, /streaks are safe/)
})

// ------------------------------------------------------------------ routes

test('pause and resume are mods only and validate days', async () => {
  as(undefined)
  err(await pause(2), 401, 'login_required')
  as('t2_bob')
  err(await pause(2), 403, 'blocked')
  err(await resume(), 403, 'blocked')
  asMod()
  err(await pause(0), 400, 'empty')
  err(await pause(PAUSE_DAYS_MAX + 1), 400, 'empty')
  err(await pause('lots'), 400, 'empty')
  err(await resume(), 409, 'closed')
})

test('pause moves the open day close N days later and shows to everyone', async () => {
  const day = await getCurrentDay()
  const before = await getDayMeta(day)
  assert.ok(before)
  asMod()
  const now = Date.now()
  const r = ok(await pause(3))
  const expected = pauseEnd(normalCloseFor(before, now), 3)
  assert.ok(Math.abs((r.until ?? 0) - expected) < 5000)
  assert.equal(r.day, day)
  assert.equal((await getDayMeta(day))?.closesAt, r.until)
  assert.equal(await isPausedDay(day), true)
  as('t2_bob')
  const x = await extrasOf()
  assert.deepEqual(x, {paused: true, until: r.until, day, isMod: false})
  as(undefined)
  assert.equal((await extrasOf()).paused, true)
  // The core countdown follows the pause.
  const s = ok(await get<StateRsp>(Endpoint.State))
  assert.equal(s.ask.closesAt, r.until)
  // Logged.
  const log = await readModLog(0, 5)
  assert.equal(log.entries[0]?.action, 'game_paused')
  assert.equal(log.entries[0]?.mod, 'modmary')
})

test('pause is refused while a rollover runs', async () => {
  await redis.set(K.rolloverLock, 'x')
  asMod()
  err(await pause(1), 409, 'closed')
})

// ------------------------------------------------------------------ rollover behaviour

test('scheduler holds the day while paused, even when closesAt drifted', async () => {
  const day = await getCurrentDay()
  asMod()
  const r = ok(await pause(2))
  // closesAt in the future: the scheduler does not even start a rollover.
  ok(await tick())
  assert.equal(await getCurrentDay(), day)
  // Something rewrote closesAt into the past: the gate still holds and heals it.
  await makeOverdue(day)
  ok(await tick())
  assert.equal(await getCurrentDay(), day)
  assert.equal((await getDayMeta(day))?.closesAt, r.until)
  assert.equal(await redis.exists(K.dayClosed(day)), 0)
  // Direct call: the reason is reported.
  await makeOverdue(day)
  const res = await inContext(() => rollover(Date.now(), {force: false}))
  assert.equal(res.rolled, false)
  assert.equal(res.reason, 'paused')
})

test('a mod-forced rollover still runs and the new day inherits the pause', async () => {
  const day = await getCurrentDay()
  asMod()
  const r = ok(await pause(5))
  ok(await post(Endpoint.FormRollover, {confirm: true}))
  assert.equal(await getCurrentDay(), day + 1)
  assert.equal((await getDayMeta(day + 1))?.closesAt, r.until)
  assert.equal((await readPause())?.day, day + 1)
  assert.equal(await isPausedDay(day + 1), true)
  ok(await tick())
  assert.equal(await getCurrentDay(), day + 1)
})

test('when the pause ends the day rolls over and the pause is cleared', async () => {
  const day = await getCurrentDay()
  asMod()
  ok(await pause(1))
  // Time passes: the pause ended an hour ago.
  const past = Date.now() - 3_600_000
  await redis.hSet(GPK.state, {until: String(past)})
  await makeOverdue(day)
  assert.equal(
    await inContext(() => runRolloverGate({day, now: Date.now()})),
    null,
  )
  ok(await tick())
  assert.equal(await getCurrentDay(), day + 1)
  assert.equal(await readPause(), null)
  as('t2_bob')
  assert.equal((await extrasOf()).paused, false)
})

test('resume restores the normal close and unmarks a day that was never held', async () => {
  const day = await getCurrentDay()
  const meta = await getDayMeta(day)
  assert.ok(meta)
  asMod()
  ok(await pause(2))
  const r = ok(await resume())
  assert.equal(r.paused, false)
  assert.equal(
    (await getDayMeta(day))?.closesAt,
    normalCloseFor(meta, Date.now()),
  )
  assert.equal(await readPause(), null)
  // Resumed before its normal close: not a rest day.
  assert.equal(await isPausedDay(day), false)
  const log = await readModLog(0, 5)
  assert.deepEqual(
    log.entries.map(e => e.action),
    ['game_resumed', 'game_paused'],
  )
})

test('resume after the hold kicked in keeps the day as a rest day', async () => {
  const day = await getCurrentDay()
  asMod()
  ok(await pause(2))
  // The pause began long ago: its normal close has passed.
  await redis.hSet(GPK.state, {normalClose: String(Date.now() - 1000)})
  ok(await resume())
  assert.equal(await isPausedDay(day), true)
})

// ------------------------------------------------------------------ streaks

test('a paused day does not break a streak', async () => {
  const day = await getCurrentDay()
  // Player last finished two days before `day + 2`; day + 1 was held by a pause.
  const user = 't2_carol'
  await redis.hSet(K.streak(user), {
    current: '4',
    best: '4',
    lastDay: String(day),
  })
  const without = await inContext(() => getStreak(user, day + 2))
  assert.equal(without.current, 0)
  await redis.hSet(GPK.days, {[String(day + 1)]: '1'})
  const withPause = await inContext(() => getStreak(user, day + 2))
  assert.equal(withPause.current, 4)
  // A day nobody could skip for a pause still breaks it.
  const gap2 = await inContext(() => getStreak(user, day + 3))
  assert.equal(gap2.current, 0)
  // A pause held across several days (mod ended a paused day early) bridges them all.
  await redis.hSet(GPK.days, {[String(day + 2)]: '1', [String(day + 3)]: '1'})
  const longPause = await inContext(() => getStreak(user, day + 4))
  assert.equal(longPause.current, 4)
  assert.equal(mem.hGet(K.streak(user), 'lastDay'), String(day))
})

test('rollover gates fail open: a throwing gate never holds the game', async () => {
  const {onRolloverGate} = await import('../src/server/hooks.ts')
  onRolloverGate('test-broken-gate', async () => {
    throw Error('broken')
  })
  const day = await getCurrentDay()
  assert.equal(
    await inContext(() => runRolloverGate({day, now: Date.now()})),
    null,
  )
  await makeOverdue(day)
  ok(await tick())
  assert.equal(await getCurrentDay(), day + 1)
})

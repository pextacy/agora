// Feature tests: mod-audit-log. Pure helpers, the logModAction store (cap, retention, context
// fallback), the mods-only list route, and the wiring from core mod forms and the mod panel.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import '../src/server/features/mod-audit-log.ts'
import '../src/server/features/mod-dashboard.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {getCurrentDay} from '../src/server/days.ts'
import {parseOffset} from '../src/server/features/mod-audit-log.ts'
import {
  cleanAction,
  cleanLogText,
  logModAction,
  MALK,
  parseEntry,
  readModLog,
} from '../src/server/features/mod-audit-log-store.ts'
import {Endpoint, type StateRsp} from '../src/shared/api.ts'
import {
  actionLabel,
  ago,
  MOD_LOG_MAX,
  MOD_LOG_PAGE,
  ModAuditLogEndpoint,
  type ModAuditLogExtras,
  type ModLogRsp,
} from '../src/shared/features/mod-audit-log.ts'
import {ModDashboardEndpoint} from '../src/shared/features/mod-dashboard.ts'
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

const list = (offset = 0) =>
  get<ModLogRsp>(`${ModAuditLogEndpoint.List}?offset=${offset}`)

// ------------------------------------------------------------------ pure helpers

test('cleanLogText strips control characters, collapses space, caps length', () => {
  assert.equal(cleanLogText('a\u0000b\n\n c  ', 50), 'a b c')
  assert.equal(cleanLogText('x'.repeat(100), 10), 'x'.repeat(10))
  assert.equal(cleanLogText(42, 10), '')
  assert.equal(cleanLogText(null, 10), '')
})

test('cleanAction accepts snake_case only', () => {
  assert.equal(cleanAction('ban'), 'ban')
  assert.equal(cleanAction('Blocklist_Saved'), 'blocklist_saved')
  assert.equal(cleanAction('drop table'), 'other')
  assert.equal(cleanAction(''), 'other')
  assert.equal(cleanAction(undefined), 'other')
  assert.equal(cleanAction('a'.repeat(40)), 'other')
})

test('parseEntry rejects malformed records and fills defaults', () => {
  assert.equal(parseEntry(null), null)
  assert.equal(parseEntry('nope'), null)
  assert.equal(parseEntry('{"id":"x","action":"ban"}'), null)
  assert.deepEqual(parseEntry('{"id":"x","action":"ban","at":5}'), {
    id: 'x',
    at: 5,
    mod: '',
    action: 'ban',
    source: 'core',
    target: '',
    detail: '',
  })
})

test('actionLabel and ago', () => {
  assert.equal(actionLabel('rollover_now'), 'Ended the day early')
  assert.equal(actionLabel('custom_thing'), 'Custom thing')
  assert.equal(actionLabel(''), 'Action')
  const now = 10_000_000
  assert.equal(ago(now - 5000, now), 'just now')
  assert.equal(ago(now - 5 * 60_000, now), '5m ago')
  assert.equal(ago(now - 3 * 3_600_000, now), '3h ago')
  assert.equal(ago(now - 3 * 86_400_000, now), '3d ago')
  assert.equal(ago(now + 60_000, now), 'just now')
})

test('parseOffset clamps to 0..MOD_LOG_MAX', () => {
  assert.equal(parseOffset(null), 0)
  assert.equal(parseOffset('-4'), 0)
  assert.equal(parseOffset('abc'), 0)
  assert.equal(parseOffset('30'), 30)
  assert.equal(parseOffset('999999'), MOD_LOG_MAX)
})

// ------------------------------------------------------------------ store

test('logModAction defaults the moderator to the requesting user and never throws', async () => {
  asMod()
  await inContext(() =>
    logModAction({action: 'ban', target: 'u/x', detail: 'spam'}),
  )
  const {entries, total} = await readModLog(0, 10)
  assert.equal(total, 1)
  assert.equal(entries[0]?.mod, 'modmary')
  assert.equal(entries[0]?.source, 'core')
  assert.equal(mem.ttls.get(MALK.log), userDataTtlSeconds)
  // Outside any request context it still writes, with an empty moderator.
  await logModAction({action: 'tile_removed', mod: 'u/Other'})
  const after = await readModLog(0, 10)
  assert.equal(after.entries[0]?.mod, 'Other')
})

test('the log is capped at MOD_LOG_MAX, oldest dropped', async () => {
  const base = Date.now() - 1000 * 60
  for (let i = 0; i < MOD_LOG_MAX + 5; i++) {
    await logModAction({action: 'ban', mod: 'm', target: `t${i}`, at: base + i})
  }
  const {entries, total} = await readModLog(0, 1)
  assert.equal(total, MOD_LOG_MAX)
  assert.equal(entries[0]?.target, `t${MOD_LOG_MAX + 4}`)
  const last = await readModLog(MOD_LOG_MAX - 1, 1)
  assert.equal(last.entries[0]?.target, 't5')
})

test('entries past the retention window are hidden and pruned', async () => {
  const now = Date.now()
  const old = now - userDataTtlSeconds * 1000 - 60_000
  await logModAction({action: 'ban', mod: 'm', target: 'old', at: old})
  assert.equal((await readModLog(0, 10, now)).entries.length, 0)
  await logModAction({action: 'ban', mod: 'm', target: 'new', at: now})
  const {entries, total} = await readModLog(0, 10, now)
  assert.equal(total, 1)
  assert.equal(entries[0]?.target, 'new')
})

// ------------------------------------------------------------------ route

test('list route: login required, mods only', async () => {
  as(undefined)
  err(await list(), 401, 'login_required')
  as('t2_bob')
  err(await list(), 403, 'blocked')
})

test('list route pages newest first', async () => {
  for (let i = 0; i < MOD_LOG_PAGE + 3; i++) {
    await logModAction({
      action: 'ban',
      mod: 'm',
      target: `t${i}`,
      at: 1_000 + i + Date.now(),
    })
  }
  asMod()
  const first = ok(await list())
  assert.equal(first.total, MOD_LOG_PAGE + 3)
  assert.equal(first.entries.length, MOD_LOG_PAGE)
  assert.equal(first.entries[0]?.target, `t${MOD_LOG_PAGE + 2}`)
  const second = ok(await list(MOD_LOG_PAGE))
  assert.equal(second.entries.length, 3)
  assert.equal(second.entries[2]?.target, 't0')
})

test('state extras flag moderators only', async () => {
  as(undefined)
  const anon = ok(await get<StateRsp>(Endpoint.State))
  assert.equal(anon.extras?.['mod-audit-log'], undefined)
  as('t2_bob')
  const bob = ok(await get<StateRsp>(Endpoint.State))
  assert.deepEqual(bob.extras?.['mod-audit-log'] as ModAuditLogExtras, {
    isMod: false,
  })
  asMod()
  const mary = ok(await get<StateRsp>(Endpoint.State))
  assert.deepEqual(mary.extras?.['mod-audit-log'] as ModAuditLogExtras, {
    isMod: true,
  })
})

// ------------------------------------------------------------------ wiring

test('core mod forms are logged (queue prompt, rollover now)', async () => {
  asMod()
  ok(await post(Endpoint.FormQueuePrompt, {prompt: 'Name a pizza topping'}))
  const day = await getCurrentDay()
  ok(await post(Endpoint.FormRollover, {confirm: true}))
  ok(await post(Endpoint.FormRollover, {confirm: false}))
  const log = ok(await list())
  const actions = log.entries.map(e => e.action)
  assert.deepEqual(actions, ['rollover_now', 'prompt_queued'])
  assert.equal(log.entries[0]?.target, `Day ${day}`)
  assert.equal(log.entries[0]?.mod, 'modmary')
  assert.equal(log.entries[1]?.target, 'Name a pizza topping')
})

test('mod panel ban and unban are mirrored into the log', async () => {
  asMod()
  const ban = await post(ModDashboardEndpoint.Ban, {
    username: 'troll_1',
    days: 1,
    reason: 'spam',
  })
  ok(ban)
  ok(await post(ModDashboardEndpoint.Unban, {username: 'troll_1'}))
  const log = ok(await list())
  assert.deepEqual(
    log.entries.map(e => [e.action, e.source]),
    [
      ['unban', 'mod-dashboard'],
      ['ban', 'mod-dashboard'],
    ],
  )
  assert.match(log.entries[1]?.target ?? '', /troll_1/)
})

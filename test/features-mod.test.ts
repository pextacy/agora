// Moderation features through the real router: mod-dashboard (panel, bans, audit), reports
// (one report per user per tile, auto-hide threshold, mod list), the custom blocklist gate, and
// subreddit-settings validation + fallbacks. Redis, Reddit, realtime and settings are stubbed.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import type {AddressInfo, Server} from 'node:net'
import {after, before, beforeEach, describe, test} from 'node:test'
import {
  type Context,
  realtime,
  reddit,
  redis,
  runWithContext,
  settings,
} from '@devvit/web/server'
import {answerKey} from '../src/cluster/index.ts'
import {rollover} from '../src/schedule/rollover.ts'
import {getBoard, type StoredBoard} from '../src/server/board.ts'
import {limits, prompts} from '../src/server/config.ts'
import {
  BAN_MESSAGE,
  isAnswerBanned,
} from '../src/server/features/mod-dashboard.ts'
import {isCustomBlocked} from '../src/server/features/reports.ts'
import {
  compileEntry,
  matchBlocklist,
  parseBlocklistText,
  saveBlocklist,
} from '../src/server/features/reports-blocklist.ts'
import {
  defaultHouseRules,
  getHouseRules,
} from '../src/server/features/subreddit-settings.ts'
import {runBoardConfig, runGuessConfig} from '../src/server/hooks.ts'
import {K} from '../src/server/keys.ts'
import {
  type AnswerRsp,
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  type ModActionRsp,
  type ModAuditRsp,
  ModDashboardEndpoint,
  type ModDashboardExtras,
  type ModPanelRsp,
} from '../src/shared/features/mod-dashboard.ts'
import {
  BLOCKLIST_MAX_ENTRIES,
  type BlocklistRsp,
  type ReportActionRsp,
  type ReportRsp,
  ReportsEndpoint,
  type ReportsExtras,
  type ReportsListRsp,
} from '../src/shared/features/reports.ts'
import {
  HouseRuleSetting,
  parseHouseRule,
  SubredditSettingsEndpoint,
  type SubredditSettingsExtras,
} from '../src/shared/features/subreddit-settings.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

// ------------------------------------------------------------------ harness

const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

const MOD = 't2_mod'
const MOD_NAME = `name_${MOD}`
const mods = new Set<string>([MOD_NAME.toLowerCase()])
/** User ids whose accounts are brand new (reports from them do not qualify). */
const youngAccounts = new Set<string>()
/** Values settings.getAll() returns; `null` makes it throw. */
let settingsValues: Record<string, unknown> | null = {}

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
}

function patch<T extends object>(
  target: T,
  impl: {[K in keyof T]?: unknown},
): () => void {
  const saved = new Map<PropertyKey, PropertyDescriptor | undefined>()
  for (const name of Object.keys(impl)) {
    saved.set(name, Object.getOwnPropertyDescriptor(target, name))
    Object.defineProperty(target, name, {
      value: impl[name as keyof T],
      configurable: true,
      writable: true,
    })
  }
  return () => {
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(target, name, desc)
      else delete (target as Record<PropertyKey, unknown>)[name]
    }
  }
}

type ZRangeOpts = Parameters<typeof redis.zRange>[3]

/** Redis methods the shared mock lacks (used by the features under test). */
function patchRedisExtras(): () => void {
  const zEntries = (key: string) =>
    mem.zRange(key, 0, -1).map(e => ({member: e.member, score: e.score}))
  const rank = (i: number, n: number) => (i < 0 ? i + n : i)
  return patch(redis, {
    hMGet: async (key: string, fields: string[]) =>
      fields.map(f => mem.hGet(key, f) ?? null),
    hKeys: async (key: string) => Object.keys(mem.hGetAll(key)),
    hScan: async (key: string) => ({
      cursor: 0,
      fieldValues: Object.entries(mem.hGetAll(key)).map(([field, value]) => ({
        field,
        value,
      })),
    }),
    zIncrBy: async (key: string, member: string, value: number) => {
      const next = (mem.zScore(key, member) ?? 0) + value
      mem.zAdd(key, {member, score: next})
      return next
    },
    zRemRangeByRank: async (key: string, start: number, stop: number) => {
      const all = zEntries(key)
      const n = all.length
      const s = Math.max(0, rank(start, n))
      const e = Math.min(n - 1, rank(stop, n))
      if (s > e) return 0
      return mem.zRem(
        key,
        all.slice(s, e + 1).map(x => x.member),
      )
    },
    zRemRangeByScore: async (key: string, min: number, max: number) =>
      mem.zRem(
        key,
        zEntries(key)
          .filter(x => x.score >= min && x.score <= max)
          .map(x => x.member),
      ),
    zRange: async (
      key: string,
      start: number | string,
      stop: number | string,
      opts?: ZRangeOpts,
    ) => {
      if (!opts || opts.by === 'rank') return mem.zRange(key, start, stop, opts)
      if (opts.by !== 'score') throw Error('mock: zRange by lex unsupported')
      const lo = Number(start)
      const hi = Number(stop)
      let rows = zEntries(key).filter(x => x.score >= lo && x.score <= hi)
      if (opts.reverse) rows = rows.reverse()
      if (opts.limit)
        rows = rows.slice(
          opts.limit.offset,
          opts.limit.offset + opts.limit.count,
        )
      return rows
    },
  })
}

function patchPlatform(): () => void {
  const r1 = patch(reddit, {
    getModerators: (opts: {username?: string}) => ({
      all: async () =>
        opts.username && mods.has(opts.username.toLowerCase())
          ? [{username: opts.username}]
          : [],
    }),
    getUserById: async (id: string) => ({
      id,
      username: `name_${id}`,
      createdAt: new Date(
        Date.now() - (youngAccounts.has(id) ? 1 : 400) * 86_400_000,
      ),
    }),
    getUserByUsername: async (username: string) =>
      username.startsWith('name_')
        ? {id: username.slice('name_'.length), username}
        : undefined,
    submitComment: async () => ({id: 't1_fake'}),
  })
  const r2 = patch(realtime, {send: async () => {}})
  const r3 = patch(settings, {
    getAll: async () => {
      if (settingsValues === null) throw Error('settings unavailable')
      return settingsValues
    },
    get: async (name: string) => {
      if (settingsValues === null) throw Error('settings unavailable')
      return settingsValues[name]
    },
  })
  return () => {
    r3()
    r2()
    r1()
  }
}

before(async () => {
  restore.push(
    patchRedis(mem),
    patchReddit(fake),
    patchRedisExtras(),
    patchPlatform(),
  )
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
      () => onReqLazy(req, rsp),
    )
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  serverURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

// Imported lazily so the feature modules load after the platform stubs are in place.
const serverModule = import('../src/server/server.ts')
const onReqLazy: typeof import('../src/server/server.ts')['onReq'] = async (
  req,
  rsp,
) => (await serverModule).onReq(req, rsp)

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
  youngAccounts.clear()
  settingsValues = {}
  await saveBlocklist([]) // also clears the module's compiled-list cache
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

function ok<T>(r: {status: number; body: T | ErrorRsp}): T {
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body as T
}

function err(r: {status: number; body: unknown}, status: number, code: string) {
  assert.equal(r.status, status, JSON.stringify(r.body))
  const body = r.body as ErrorRsp
  assert.equal(body.status, status)
  assert.equal(body.code, code)
  assert.equal(typeof body.error, 'string')
}

const state = async () => ok(await get<StateRsp>(Endpoint.State))
const answer = (a: string) =>
  post<AnswerRsp | ErrorRsp>(Endpoint.Answer, {answer: a})
const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)

/** Plays the current user's game to a loss with one hit; returns the revealed labels. */
async function playToLoss(): Promise<string[]> {
  assert.equal(ok(await guess(prologueLabels[0] ?? 'Phone')).result, 'hit')
  let last: GuessRsp | undefined
  for (const miss of ['Spaceship', 'Volcano', 'Dinosaur', 'Glacier']) {
    last = ok(await guess(miss))
    if (last.state.status !== 'playing') break
  }
  assert.ok(last)
  assert.equal(last.state.status, 'lost')
  return last.state.tiles.map(t => t.label ?? '')
}

/** Plays a game that never found a tile (give-up style): only '—' misses. */
async function giveUpGame(userId: string): Promise<void> {
  const raw = mem.get(K.guess(1, userId))
  assert.equal(raw, undefined, 'no game yet')
  // Start a game through the API so the stored shape is the real one, then lose it.
  for (const miss of ['Spaceship', 'Volcano', 'Dinosaur', 'Glacier']) {
    const r = ok(await guess(miss))
    if (r.state.status !== 'playing') break
  }
}

function setBoard0(edit: (b: StoredBoard) => StoredBoard) {
  const raw = mem.get(K.board(0))
  assert.ok(raw, 'prologue board stored at install')
  mem.set(K.board(0), JSON.stringify(edit(JSON.parse(raw) as StoredBoard)))
}

/** Adds fake finishers to day 1's leaderboard so the post has `n` finishers in total. */
function padFinishers(total: number) {
  const have = mem.zCard(K.leaderboard(1))
  for (let i = have; i < total; i++)
    mem.zAdd(K.leaderboard(1), {member: `t2_pad${i}`, score: 10})
}

const report = (rank: number, label: string, reason = 'offensive') =>
  post<ReportRsp | ErrorRsp>(ReportsEndpoint.Report, {rank, label, reason})

// ================================================================== mod-dashboard

describe('mod-dashboard', () => {
  test('stateExtras.isMod reflects the server-side moderator check', async () => {
    const s = await state()
    assert.deepEqual(s.extras?.['mod-dashboard'], {
      isMod: false,
    } satisfies ModDashboardExtras)
    as(MOD)
    const m = await state()
    assert.deepEqual(m.extras?.['mod-dashboard'], {isMod: true})
    as(undefined)
    const anon = await state()
    assert.deepEqual(anon.extras?.['mod-dashboard'], {isMod: false})
  })

  test('every mod route rejects logged-out users and non-mods without side effects', async () => {
    const calls: [string, 'GET' | 'POST', unknown][] = [
      [ModDashboardEndpoint.Panel, 'GET', null],
      [`${ModDashboardEndpoint.Panel}?fresh=1`, 'GET', null],
      [ModDashboardEndpoint.Audit, 'GET', null],
      [
        ModDashboardEndpoint.Reject,
        'POST',
        {day: 1, key: 'phone', reject: true},
      ],
      [ModDashboardEndpoint.Ban, 'POST', {username: 'name_t2_bob', days: 7}],
      [ModDashboardEndpoint.Unban, 'POST', {username: 'name_t2_bob'}],
    ]
    as('t2_bob')
    ok(await answer('Phone'))
    for (const user of [undefined, 't2_alice']) {
      as(user)
      for (const [path, method, body] of calls) {
        const r =
          method === 'GET' ? await get(path) : await post(path, body ?? {})
        if (user === undefined) err(r, 401, 'login_required')
        else err(r, 403, 'blocked')
      }
    }
    // Nothing was written: no ban, no decisions, no audit entries.
    assert.equal(await isAnswerBanned('t2_bob', 'name_t2_bob'), false)
    assert.equal(mem.get(K.modDecisions(1)), undefined)
    assert.equal(mem.zCard('agora:f:mod-dashboard:audit'), 0)
    // A non-mod cannot become a mod by caching tricks: the check is per username.
    as('t2_alice')
    assert.equal(mem.get('agora:mod:name_t2_alice'), '0')
  })

  test('panel shows answer count, live preview and rollover status', async () => {
    const answers = ['Phone', 'phone', 'Phones', 'Keys', 'keys', 'Wallet']
    for (const [i, a] of answers.entries()) {
      as(`t2_u${i}`)
      ok(await answer(a))
    }
    as(MOD)
    const p = ok(await get<ModPanelRsp>(ModDashboardEndpoint.Panel))
    assert.equal(p.day, 1)
    assert.equal(p.answerCount, 6)
    assert.equal(p.prompt, prompts.prompts[0]?.prompt)
    assert.ok(p.rollover.closesAt > Date.now())
    assert.equal(p.rollover.closed, false)
    assert.equal(
      p.rollover.postUrl,
      'https://www.reddit.com/r/testsub/comments/post1/',
    )
    assert.equal(p.preview.total, 6)
    const top = p.preview.clusters[0]
    assert.ok(top)
    assert.equal(top.count, 3)
    assert.equal(top.share, 50)
    assert.equal(p.preview.clusters[1]?.count, 2)
    // Fewer answers than needed: the board would be seeded.
    assert.equal(p.preview.projectedSeeded, true)
    assert.equal(p.preview.minAnswers, limits.minAnswersForRealBoard)
    assert.equal(p.decisions.editable, true)
    assert.deepEqual(p.bans, [])
  })

  test('reject / restore a cluster: decisions saved, audited, validated', async () => {
    for (const [i, a] of ['Phone', 'phone', 'Keys'].entries()) {
      as(`t2_u${i}`)
      ok(await answer(a))
    }
    as(MOD)
    const key = answerKey('Phone')
    err(
      await post(ModDashboardEndpoint.Reject, {day: 99, key, reject: true}),
      409,
      'closed',
    )
    err(
      await post(ModDashboardEndpoint.Reject, {
        day: 1,
        key: 'zebra',
        reject: true,
      }),
      404,
      'not_found',
    )
    err(
      await post(ModDashboardEndpoint.Reject, {day: 1, key, reject: 'yes'}),
      400,
      'empty',
    )
    const r = ok(
      await post<ModActionRsp>(ModDashboardEndpoint.Reject, {
        day: 1,
        key,
        reject: true,
      }),
    )
    assert.match(r.message, /Rejected/)
    const saved = JSON.parse(mem.get(K.modDecisions(1)) ?? '{}') as {
      rejected: string[]
    }
    assert.ok(saved.rejected.includes(key))
    assert.equal(r.panel.decisions.rejected.length, 1)
    assert.equal(
      r.panel.preview.clusters.find(c => c.key === key)?.rejected,
      true,
    )
    assert.equal(r.panel.audit[0]?.action, 'reject')
    assert.equal(r.panel.audit[0]?.mod, MOD_NAME)

    const back = ok(
      await post<ModActionRsp>(ModDashboardEndpoint.Reject, {
        day: 1,
        key,
        reject: false,
      }),
    )
    assert.deepEqual(back.panel.decisions.rejected, [])
    assert.equal(back.panel.audit[0]?.action, 'unreject')

    // Closed day: no more edits.
    mem.set(K.dayClosed(1), '1')
    err(
      await post(ModDashboardEndpoint.Reject, {day: 1, key, reject: true}),
      409,
      'closed',
    )
  })

  test('ban blocks answering (and reporting) until unbanned; audit records both', async () => {
    as(MOD)
    err(
      await post(ModDashboardEndpoint.Ban, {
        username: 'name_t2_alice',
        days: 2,
      }),
      400,
      'empty',
    )
    err(
      await post(ModDashboardEndpoint.Ban, {username: 'a b', days: 7}),
      400,
      'empty',
    )
    err(
      await post(ModDashboardEndpoint.Ban, {username: MOD_NAME, days: 7}),
      400,
      'blocked',
    )
    const banned = ok(
      await post<ModActionRsp>(ModDashboardEndpoint.Ban, {
        username: 'u/name_t2_alice',
        days: 7,
        reason: 'spam\nanswers',
      }),
    )
    assert.equal(banned.panel.bans.length, 1)
    assert.equal(banned.panel.bans[0]?.username, 'name_t2_alice')
    assert.equal(banned.panel.bans[0]?.reason, 'spam answers')
    const until = banned.panel.bans[0]?.until ?? 0
    assert.ok(Math.abs(until - (Date.now() + 7 * 86_400_000)) < 60_000)

    as('t2_alice')
    const r = await answer('Phone')
    err(r, 400, 'blocked')
    assert.equal((r.body as ErrorRsp).error, BAN_MESSAGE)
    // The ban is enforced by user id too (username change does not escape it).
    assert.equal(await isAnswerBanned('t2_alice', null), true)
    assert.equal(await isAnswerBanned(null, 'NAME_T2_ALICE'), true)
    // Banned players cannot report tiles either.
    await playToLoss()
    err(await report(1, prologueLabels[0] ?? ''), 403, 'blocked')

    as(MOD)
    const lifted = ok(
      await post<ModActionRsp>(ModDashboardEndpoint.Unban, {
        username: 'name_t2_alice',
      }),
    )
    assert.deepEqual(lifted.panel.bans, [])
    err(
      await post(ModDashboardEndpoint.Unban, {username: 'name_t2_alice'}),
      404,
      'not_found',
    )
    const log = ok(await get<ModAuditRsp>(ModDashboardEndpoint.Audit))
    assert.deepEqual(
      log.entries.map(e => e.action),
      ['unban', 'ban'],
    )
    assert.equal(log.total, 2)

    as('t2_alice')
    ok(await answer('Phone'))
  })

  test('ban with removeAnswer deletes the open day answer', async () => {
    as('t2_bob')
    ok(await answer('Phone'))
    as(MOD)
    const r = ok(
      await post<ModActionRsp>(ModDashboardEndpoint.Ban, {
        username: 'name_t2_bob',
        days: 1,
        removeAnswer: true,
      }),
    )
    assert.match(r.message, /removed/)
    assert.equal(mem.hGet(K.answers(1), 't2_bob'), undefined)
    assert.equal(r.panel.answerCount, 0)
  })

  test('audit log is capped at 200 entries', async () => {
    const key = 'agora:f:mod-dashboard:audit'
    for (let i = 0; i < 205; i++)
      mem.zAdd(key, {
        member: JSON.stringify({id: `x${i}`, at: Date.now() - 1000 + i}),
        score: Date.now() - 1000 + i,
      })
    as(MOD)
    ok(
      await post(ModDashboardEndpoint.Ban, {
        username: 'name_t2_carol',
        days: 1,
      }),
    )
    assert.equal(mem.zCard(key), 200)
    const newest = mem.zRange(key, -1, -1)[0]
    assert.match(newest?.member ?? '', /"action":"ban"/)
  })
})

// ================================================================== reports

describe('reports', () => {
  test('reporting needs a login, a finished game, a valid tile and reason', async () => {
    as(undefined)
    err(await report(1, 'Phone'), 401, 'login_required')
    as('t2_alice')
    err(await report(1, prologueLabels[0] ?? ''), 409, 'closed')
    const labels = await playToLoss()
    err(await report(1, labels[0] ?? '', 'because'), 400, 'empty')
    err(await report(0, labels[0] ?? ''), 400, 'empty')
    err(await report(1, ''), 400, 'empty')
    err(await report(1, 'x'.repeat(81)), 400, 'empty')
    err(await report(3, 'Not on this board'), 404, 'not_found')
    const s = await state()
    const extras = s.extras?.reports as ReportsExtras
    assert.equal(extras.canReport, true)
    assert.deepEqual(extras.reportedRanks, [])
    assert.equal(extras.mod, null)
  })

  test('one report per user per tile; at most 2 tiles per board', async () => {
    const labels = await playToLoss()
    const first = ok(await report(1, labels[0] ?? ''))
    assert.deepEqual(first, {
      rank: 1,
      label: labels[0],
      hidden: false,
      counted: true,
    })
    const again = ok(await report(1, labels[0] ?? '', 'spam'))
    assert.equal(again.counted, false)
    const tileKey = answerKey(labels[0] ?? '')
    const counts = mem.hGetAll('agora:f:reports:day:0:count')
    assert.equal(counts[tileKey], '1')
    assert.equal(counts[`${tileKey}|offensive`], '1')
    assert.equal(counts[`${tileKey}|spam`], undefined)

    // Label wins over a stale rank.
    const second = ok(await report(7, labels[1] ?? ''))
    assert.equal(second.rank, 2)
    assert.equal(second.counted, true)
    err(await report(3, labels[2] ?? ''), 429, 'rate_limited')

    const extras = (await state()).extras?.reports as ReportsExtras
    assert.deepEqual(extras.reportedRanks, [1, 2])

    // A different user's report on the same tile counts separately.
    as('t2_bob')
    await playToLoss()
    assert.equal(ok(await report(1, labels[0] ?? '')).counted, true)
    assert.equal(mem.hGetAll('agora:f:reports:day:0:count')[tileKey], '2')
  })

  test('auto-hide: 3 qualified reports on a 30-finisher real board hide the tile', async () => {
    setBoard0(b => ({...b, seeded: false}))
    padFinishers(27)
    let labels: string[] = []
    const results: ReportRsp[] = []
    for (const u of ['t2_r1', 't2_r2', 't2_r3']) {
      as(u)
      labels = await playToLoss()
      results.push(ok(await report(2, labels[1] ?? '', 'hateful')))
    }
    assert.equal(mem.zCard(K.leaderboard(1)), 30)
    assert.deepEqual(
      results.map(r => r.hidden),
      [false, false, true],
    )
    const board = await getBoard(0)
    assert.ok(board)
    const key = answerKey(labels[1] ?? '')
    assert.ok(board.removed.includes(key))
    assert.ok(!board.tiles.some(t => t.key === key))

    as('t2_viewer')
    const s = await state()
    assert.equal(s.guess?.tiles.length, 7)
    assert.equal(
      (s.extras?.reports as ReportsExtras | undefined)?.hiddenByReports,
      1,
    )

    as(MOD)
    const list = ok(await get<ReportsListRsp>(ReportsEndpoint.List))
    assert.equal(list.open.length, 0)
    assert.equal(list.log[0]?.action, 'auto_hidden')
    assert.equal(list.log[0]?.by, null)
  })

  test('auto-hide needs >= 10% of finishers', async () => {
    setBoard0(b => ({...b, seeded: false}))
    // 36 + 4 reporters = 40 finishers. The 3rd report (39 finishers) is below 10%
    // (needs ceil(3.9) = 4) although it meets the 3-report minimum; the 4th hides.
    padFinishers(36)
    const results: ReportRsp[] = []
    let labels: string[] = []
    for (const u of ['t2_r1', 't2_r2', 't2_r3', 't2_r4']) {
      as(u)
      labels = await playToLoss()
      results.push(ok(await report(1, labels[0] ?? '')))
    }
    assert.deepEqual(
      results.map(r => r.hidden),
      [false, false, false, true],
    )
    assert.equal(mem.zCard(K.leaderboard(1)), 40)
  })

  test('no auto-hide below 30 finishers, on seeded boards, or from unqualified reporters', async () => {
    // (a) 29 finishers.
    setBoard0(b => ({...b, seeded: false}))
    padFinishers(26)
    for (const u of ['t2_r1', 't2_r2', 't2_r3']) {
      as(u)
      const labels = await playToLoss()
      assert.equal(ok(await report(1, labels[0] ?? '')).hidden, false)
    }
    assert.equal(mem.zCard(K.leaderboard(1)), 29)
    assert.deepEqual((await getBoard(0))?.removed, [])

    // (b) Seeded board with plenty of finishers: mods review only.
    setBoard0(b => ({...b, seeded: true}))
    padFinishers(100)
    for (const u of ['t2_s1', 't2_s2', 't2_s3', 't2_s4']) {
      as(u)
      const labels = await playToLoss()
      assert.equal(ok(await report(3, labels[2] ?? '')).hidden, false)
    }
    assert.deepEqual((await getBoard(0))?.removed, [])

    // (c) Real board, enough finishers, but reporters are brand-new accounts or never guessed.
    setBoard0(b => ({...b, seeded: false}))
    youngAccounts.add('t2_y1')
    youngAccounts.add('t2_y2')
    for (const u of ['t2_y1', 't2_y2']) {
      as(u)
      const labels = await playToLoss()
      assert.equal(ok(await report(4, labels[3] ?? '')).hidden, false)
    }
    as('t2_quitter')
    await giveUpGame('t2_quitter')
    const labels = ((await state()).guess?.tiles ?? []).map(t => t.label ?? '')
    const r = ok(await report(4, labels[3] ?? ''))
    assert.equal(r.counted, true)
    assert.equal(r.hidden, false)
    const key = answerKey(labels[3] ?? '')
    const counts = mem.hGetAll('agora:f:reports:day:0:count')
    assert.equal(counts[key], '3')
    // Only 't2_quitter' played a non-hit game; it still qualifies (typed misses are real guesses).
    assert.equal(counts[`${key}|q`], '1')
    assert.deepEqual((await getBoard(0))?.removed, [])
  })

  test('mod list: non-mods rejected; mods see, dismiss and remove reports', async () => {
    const labels = await playToLoss()
    ok(await report(1, labels[0] ?? ''))
    ok(await report(2, labels[1] ?? '', 'spam'))
    err(await get(ReportsEndpoint.List), 403, 'not_found')
    err(
      await post(ReportsEndpoint.Dismiss, {
        boardDay: 0,
        key: answerKey(labels[0] ?? ''),
      }),
      403,
      'not_found',
    )
    err(
      await post(ReportsEndpoint.Remove, {
        boardDay: 0,
        key: answerKey(labels[0] ?? ''),
      }),
      403,
      'not_found',
    )
    assert.deepEqual((await getBoard(0))?.removed, [])

    as(MOD)
    const s = await state()
    assert.deepEqual((s.extras?.reports as ReportsExtras | undefined)?.mod, {
      openReports: 2,
      blocklistSize: 0,
    })
    const list = ok(await get<ReportsListRsp>(ReportsEndpoint.List))
    assert.equal(list.open.length, 2)
    const item = list.open.find(o => o.label === labels[1])
    assert.ok(item)
    assert.equal(item.count, 1)
    assert.deepEqual(item.reasons, {spam: 1})
    assert.equal(item.seeded, true)
    assert.equal(item.postDay, 1)
    assert.deepEqual(list.thresholds, {
      minReports: 3,
      minShare: 0.1,
      minFinishers: 30,
    })

    err(
      await post(ReportsEndpoint.Dismiss, {boardDay: '0', key: item.key}),
      400,
      'empty',
    )
    const dismissed = ok(
      await post<ReportActionRsp>(ReportsEndpoint.Dismiss, {
        boardDay: 0,
        key: answerKey(labels[0] ?? ''),
      }),
    )
    assert.equal(dismissed.outcome, 'dismissed')
    const removed = ok(
      await post<ReportActionRsp>(ReportsEndpoint.Remove, {
        boardDay: 0,
        key: item.key,
      }),
    )
    assert.equal(removed.outcome, 'removed')
    assert.deepEqual((await getBoard(0))?.removed, [item.key])
    err(
      await post(ReportsEndpoint.Remove, {boardDay: 0, key: item.key}),
      404,
      'not_found',
    )
    const after = ok(await get<ReportsListRsp>(ReportsEndpoint.List))
    assert.deepEqual(after.open, [])
    assert.deepEqual(
      after.log.map(l => [l.action, l.by]),
      [
        ['removed', MOD_NAME],
        ['dismissed', MOD_NAME],
      ],
    )
  })
})

// ================================================================== custom blocklist

describe('custom blocklist', () => {
  test('pure matcher: whole tokens, obfuscation, prefixes, multi-word entries', () => {
    const entries = ['spoiler', 'bad phrase', 'zork*', 'ass']
      .map(compileEntry)
      .filter(e => e !== null)
    assert.equal(entries.length, 4)
    const hit = (t: string) => matchBlocklist(t, entries)?.text ?? null
    assert.equal(hit('Spoiler'), 'spoiler')
    assert.equal(hit('SPOILERS'), 'spoiler')
    assert.equal(hit('sp0iler'), 'spoiler')
    assert.equal(hit('s p o i l e r'), 'spoiler')
    assert.equal(hit('spoi1er'), 'spoiler')
    assert.equal(hit('ѕроіlеr'), 'spoiler') // Cyrillic look-alikes
    assert.equal(hit('that bad phrase here'), 'bad phrase')
    assert.equal(hit('badphrase'), 'bad phrase')
    assert.equal(hit('zorkington'), 'zork*')
    // Whole-token only: no substring matches.
    assert.equal(hit('class'), null)
    assert.equal(hit('Passport'), null)
    assert.equal(hit('bad'), null)
    assert.equal(hit('phrase'), null)
    assert.equal(hit('spoil'), null)
    assert.equal(matchBlocklist('anything', []), null)
  })

  test('parse: dedupes, skips unusable lines, caps at 200 entries', () => {
    const p = parseBlocklistText(
      `Spoiler\nspoiler, SPOILER\n\n  \nab*\n${'y'.repeat(41)}`,
    )
    assert.deepEqual(p.entries, ['Spoiler'])
    assert.deepEqual(p.skipped, ['ab*', 'y'.repeat(41)])
    const many = Array.from(
      {length: 250},
      (_, i) =>
        `word${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`,
    )
    const capped = parseBlocklistText(many.join('\n'))
    assert.equal(capped.entries.length, BLOCKLIST_MAX_ENTRIES)
    assert.equal(capped.skipped.length, 50)
  })

  test('only mods can edit; answers matching an entry are blocked by the gate', async () => {
    err(
      await post(ReportsEndpoint.Blocklist, {entries: 'spoiler'}),
      403,
      'not_found',
    )
    const menu = ok(
      await post<{showToast?: {text: string}}>(
        'internal/f/reports/menu-blocklist',
        {},
      ),
    )
    assert.match(menu.showToast?.text ?? '', /Only moderators/)
    const form = ok(
      await post<{showToast?: {text: string}}>(
        'internal/f/reports/form-blocklist',
        {
          entries: 'phone',
        },
      ),
    )
    assert.match(form.showToast?.text ?? '', /Only moderators/)
    assert.equal(await isCustomBlocked('Phone'), false)

    as(MOD)
    const saved = ok(
      await post<BlocklistRsp>(ReportsEndpoint.Blocklist, {
        entries: 'spoiler\nbad phrase',
      }),
    )
    assert.deepEqual(saved.entries, ['spoiler', 'bad phrase'])
    assert.equal(saved.added, 2)
    err(
      await post(ReportsEndpoint.Blocklist, {entries: 'x'.repeat(12_001)}),
      400,
      'too_long',
    )
    err(await post(ReportsEndpoint.Blocklist, {entries: 3}), 400, 'empty')

    assert.equal(await isCustomBlocked('Sp0ilers'), true)
    assert.equal(await isCustomBlocked('Spoil'), false)

    as('t2_alice')
    err(await answer('Spoilers'), 400, 'blocked')
    err(await answer('a bad phrase'), 400, 'blocked')
    ok(await answer('Classic spoilsport'))

    // The menu form flow saves too (and replaces the list).
    as(MOD)
    const menuForm = ok(
      await post<{showForm?: {name: string}}>(
        'internal/f/reports/menu-blocklist',
        {},
      ),
    )
    assert.equal(menuForm.showForm?.name, 'reportsBlocklistForm')
    const saved2 = ok(
      await post<{showToast?: {text: string}}>(
        'internal/f/reports/form-blocklist',
        {
          entries: 'keys',
        },
      ),
    )
    assert.match(saved2.showToast?.text ?? '', /1 entry \(\+1 \/ −2\)/)
    as('t2_bob')
    ok(await answer('Spoilers'))
    as('t2_carol')
    err(await answer('KEYS'), 400, 'blocked')
  })

  test('rollover hides tiles of the new board that match the blocklist', async () => {
    const labels = ['Phone', 'Phone', 'Phone', 'Keys', 'Keys', 'Wallet']
    for (let i = 0; i < 25; i++) {
      as(`t2_user${i}`)
      ok(await answer(labels[i % labels.length] ?? 'Phone'))
    }
    await saveBlocklist(['wallet'])
    const out = await rollover(Date.now(), {force: true})
    assert.equal(out.rolled, true)
    assert.equal(out.seeded, false)
    const board = await getBoard(1)
    assert.ok(board)
    assert.deepEqual(board.removed, [answerKey('Wallet')])
    assert.deepEqual(
      board.tiles.map(t => t.label),
      ['Phone', 'Keys'],
    )
  })
})

// ================================================================== subreddit settings

describe('subreddit-settings', () => {
  test('parseHouseRule accepts whole numbers in range only', () => {
    assert.equal(parseHouseRule('strikes', 2), 2)
    assert.equal(parseHouseRule('strikes', 5), 5)
    assert.equal(parseHouseRule('strikes', 1), null)
    assert.equal(parseHouseRule('strikes', 6), null)
    assert.equal(parseHouseRule('strikes', 3.5), null)
    assert.equal(parseHouseRule('strikes', ' 4 '), 4)
    assert.equal(parseHouseRule('strikes', '4.0'), 4)
    assert.equal(parseHouseRule('strikes', '4.5'), null)
    assert.equal(parseHouseRule('strikes', 'four'), null)
    assert.equal(parseHouseRule('strikes', ['3']), 3)
    assert.equal(parseHouseRule('strikes', ['3', '4']), null)
    assert.equal(parseHouseRule('strikes', Number.NaN), null)
    assert.equal(parseHouseRule('strikes', true), null)
    assert.equal(parseHouseRule('boardSize', 5), 5)
    assert.equal(parseHouseRule('boardSize', 11), null)
    assert.equal(parseHouseRule('minAnswersForRealBoard', 100), 100)
    assert.equal(parseHouseRule('minAnswersForRealBoard', 4), null)
    assert.equal(parseHouseRule('minClusterCount', 1), 1)
    assert.equal(parseHouseRule('minClusterCount', 0), null)
  })

  test('validation endpoints answer the Devvit settings contract', async () => {
    const cases: [keyof typeof HouseRuleSetting, unknown, boolean][] = [
      ['strikes', 3, true],
      ['strikes', 7, false],
      ['strikes', undefined, true],
      ['strikes', '', true],
      ['boardSize', 10, true],
      ['boardSize', 4, false],
      ['minAnswersForRealBoard', 101, false],
      ['minAnswersForRealBoard', '50', true],
      ['minClusterCount', 6, false],
      ['minClusterCount', 'abc', false],
    ]
    for (const [name, value, success] of cases) {
      const r = ok(
        await post<{success: boolean; error?: string}>(
          SubredditSettingsEndpoint.validate(name),
          value === undefined ? {} : {value},
        ),
      )
      assert.equal(r.success, success, `${name}=${String(value)}`)
      if (!success) assert.match(r.error ?? '', /whole number from \d+ to \d+/)
    }
  })

  test('getHouseRules: valid settings override, invalid / missing fall back', async () => {
    assert.deepEqual(await getHouseRules(), defaultHouseRules)
    assert.deepEqual(defaultHouseRules, {
      strikes: limits.strikes,
      boardSize: limits.boardSize,
      minAnswersForRealBoard: limits.minAnswersForRealBoard,
      minClusterCount: limits.minClusterCount,
    })
    settingsValues = {
      [HouseRuleSetting.strikes]: 4,
      [HouseRuleSetting.boardSize]: 99,
      [HouseRuleSetting.minAnswersForRealBoard]: '10',
      [HouseRuleSetting.minClusterCount]: 'x',
    }
    assert.deepEqual(await getHouseRules(), {
      ...defaultHouseRules,
      strikes: 4,
      minAnswersForRealBoard: 10,
    })
    settingsValues = null // settings API failure
    assert.deepEqual(await getHouseRules(), defaultHouseRules)
  })

  test('board config hook applies valid settings only', async () => {
    const base = {
      boardSize: limits.boardSize,
      minAnswersForRealBoard: limits.minAnswersForRealBoard,
      minClusterCount: limits.minClusterCount,
    }
    assert.deepEqual(await runBoardConfig(base), base)
    settingsValues = {
      [HouseRuleSetting.boardSize]: 6,
      [HouseRuleSetting.minAnswersForRealBoard]: 0,
      [HouseRuleSetting.minClusterCount]: 3,
    }
    assert.deepEqual(await runBoardConfig(base), {
      ...base,
      boardSize: 6,
      minClusterCount: 3,
    })
    settingsValues = null
    assert.deepEqual(await runBoardConfig(base), base)
  })

  test('strikes setting changes new games; invalid strikes fall back to the default', async () => {
    settingsValues = {[HouseRuleSetting.strikes]: 2}
    const cfg = await runGuessConfig(
      {postDay: 1, userId: 't2_x'},
      {strikesMax: limits.strikes},
    )
    assert.equal(cfg.strikesMax, 2)

    ok(await guess('Spaceship'))
    const lost = ok(await guess('Volcano'))
    assert.equal(lost.state.strikesMax, 2)
    assert.equal(lost.state.status, 'lost')
    const s = await state()
    const extras = s.extras?.['subreddit-settings'] as SubredditSettingsExtras
    assert.equal(extras.rules.strikes, 2)
    assert.deepEqual(extras.custom, ['strikes'])
    assert.equal(extras.defaults.strikes, limits.strikes)

    settingsValues = {[HouseRuleSetting.strikes]: 12}
    as('t2_bob')
    const g = ok(await guess('Spaceship'))
    assert.equal(g.state.strikesMax, limits.strikes)
    const e2 = (await state()).extras?.[
      'subreddit-settings'
    ] as SubredditSettingsExtras
    assert.deepEqual(e2.custom, [])
  })

  test('upcoming-questions menu/form: mods only; remove and move to front', async () => {
    const menu = ok(
      await post<{showToast?: {text: string}}>(
        SubredditSettingsEndpoint.MenuUpcoming,
        {},
      ),
    )
    assert.match(menu.showToast?.text ?? '', /Only moderators/)
    mem.zAdd(K.promptQueue, {member: 'Name a fruit', score: 1})
    const denied = ok(
      await post<{showToast?: {text: string}}>(
        SubredditSettingsEndpoint.FormUpcoming,
        {remove: ['Name a fruit']},
      ),
    )
    assert.match(denied.showToast?.text ?? '', /Only moderators/)
    assert.equal(mem.zCard(K.promptQueue), 1)

    mem.zAdd(
      K.promptQueue,
      {member: 'Name a color', score: 2},
      {member: 'Name a bird', score: 3},
    )
    as(MOD)
    const form = ok(
      await post<{
        showForm?: {
          name: string
          form: {fields: {name: string; defaultValue?: unknown}[]}
        }
      }>(SubredditSettingsEndpoint.MenuUpcoming, {}),
    )
    assert.equal(form.showForm?.name, 'subredditSettingsUpcomingForm')
    const fields = form.showForm?.form.fields ?? []
    assert.deepEqual(
      fields.map(f => f.name),
      ['schedule', 'remove', 'front'],
    )
    const schedule = String(fields[0]?.defaultValue ?? '')
    assert.match(schedule, /queued #1: Name a fruit/)
    assert.match(schedule, /seed: /)

    const saved = ok(
      await post<{showToast?: {text: string}}>(
        SubredditSettingsEndpoint.FormUpcoming,
        {remove: ['Name a fruit'], front: ['Name a bird']},
      ),
    )
    assert.match(saved.showToast?.text ?? '', /Removed 1 question/)
    assert.deepEqual(
      mem.zRange(K.promptQueue, 0, -1).map(r => r.member),
      ['Name a bird', 'Name a color'],
    )
    const none = ok(
      await post<{showToast?: {text: string}}>(
        SubredditSettingsEndpoint.FormUpcoming,
        {},
      ),
    )
    assert.equal(none.showToast?.text, 'No changes.')
  })
})

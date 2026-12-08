// Feature tests: mystery-tile. Pure helpers are unit-tested; the route and hooks are exercised
// end to end through the real router (src/server/server.ts) with the in-memory Redis/Reddit mocks.
// The feature module is imported for its side-effect registration (the registry index does not
// list it yet). Redis/reddit calls the shared mock lacks are patched locally and restored after.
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
import '../src/server/features/mystery-tile.ts'
import {
  getBoard,
  type StoredBoard,
  saveBoard,
  withTilesRemoved,
} from '../src/server/board.ts'
import {userDataTtlSeconds} from '../src/server/config.ts'
import {
  buildExtras,
  fnv1a,
  locateMystery,
  MK,
  MYSTERY_TILE_SETTING,
  mysteryTileEnabled,
  NO_MYSTERY,
  pickMysteryKey,
  resetMysteryTileSettingMemo,
  resolveMystery,
  STATUS_READS_PER_MINUTE,
} from '../src/server/features/mystery-tile.ts'
import {toGuessView} from '../src/server/guess.ts'
import {K} from '../src/server/keys.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  isMysteryTileExtras,
  MYSTERY_BONUS_RATE,
  MYSTERY_HINT,
  MysteryTileEndpoint,
  type MysteryTileExtras,
  type MysteryTileStatusRsp,
  mysteryBonus,
} from '../src/shared/features/mystery-tile.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'mystery-tile'
const mem = new MemoryRedis()
const fake = new FakeReddit()
const restore: (() => void)[] = []
let server: Server
let serverURL: string

let ctx: {postId?: string; userId?: string; username?: string} = {}
function as(userId: string | undefined, postId = 't3_post1') {
  ctx = {postId, userId, username: userId ? `name_${userId}` : undefined}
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
  stub(redis, 'hScan', async (key: string, cursor: number) => {
    const entries = Object.entries(mem.hGetAll(key))
    const page = entries.slice(cursor, cursor + 50)
    const next = cursor + 50 >= entries.length ? 0 : cursor + 50
    return {
      cursor: next,
      fieldValues: page.map(([field, value]) => ({field, value})),
    }
  })
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
}

let mysteryEnabled = true

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  patchMissingRedis()
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
  stub(realtime, 'send', async () => undefined)
  stub(settings, 'getAll', async () => ({}))
  // The feature is opt-in (subreddit setting, default off): turn it on for these tests.
  stub(settings, 'get', async (name: string) =>
    name === MYSTERY_TILE_SETTING ? mysteryEnabled : undefined,
  )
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

const guess = (g: string) =>
  post<GuessRsp | ErrorRsp>(Endpoint.Guess, {guess: g})
const state = async () => ok(await get<StateRsp>(Endpoint.State))
const statusRoute = () =>
  get<MysteryTileStatusRsp | ErrorRsp>(MysteryTileEndpoint.Status)

const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Xylophone', 'Zeppelin']

const xOf = (r: {extras?: {[id: string]: unknown}}) =>
  r.extras?.[ID] as MysteryTileExtras | undefined

/** Burns strikes until the game ends; returns the last response. */
async function loseOut(): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const j of JUNK) {
    last = ok(await guess(j))
    if (last.state.status !== 'playing') break
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

/** Today's board (built from day 0) and its mystery tile. */
async function boardAndMystery(): Promise<{
  board: StoredBoard
  key: string
  index: number
  label: string
  share: number
}> {
  const board = await getBoard(0)
  assert.ok(board)
  const key = pickMysteryKey(board)
  assert.ok(key)
  const index = board.tiles.findIndex(t => t.key === key)
  const tile = board.tiles[index]
  assert.ok(tile)
  return {board, key, index, label: tile.label, share: tile.share}
}

const board5: StoredBoard = {
  day: 7,
  prompt: 'Something you lose',
  seeded: false,
  total: 100,
  tiles: [
    {key: 'a', label: 'Keys', count: 40, share: 40, aliases: ['a']},
    {key: 'b', label: 'Phone', count: 25, share: 25, aliases: ['b']},
    {key: 'c', label: 'Wallet', count: 15, share: 15, aliases: ['c']},
    {key: 'd', label: 'Socks', count: 12, share: 12, aliases: ['d']},
    {key: 'e', label: 'Mind', count: 8, share: 8, aliases: ['e']},
  ],
  removed: [],
}

// ------------------------------------------------------------------ pure helpers

test('mysteryBonus is +50% of the share, rounded, at least 1', () => {
  assert.equal(MYSTERY_BONUS_RATE, 0.5)
  assert.equal(mysteryBonus(20), 10)
  assert.equal(mysteryBonus(15), 8)
  assert.equal(mysteryBonus(1), 1)
  assert.equal(mysteryBonus(0), 0)
  assert.equal(mysteryBonus(-4), 0)
  assert.equal(mysteryBonus(null), 0)
  assert.equal(mysteryBonus(undefined), 0)
  assert.equal(mysteryBonus(Number.NaN), 0)
  assert.equal(mysteryBonus(Number.POSITIVE_INFINITY), 0)
})

test('fnv1a is a stable unsigned 32-bit hash', () => {
  assert.equal(fnv1a(''), 0x811c9dc5)
  assert.equal(fnv1a('a'), 0xe40c292c)
  assert.equal(fnv1a('foobar'), 0xbf9cf968)
  for (const s of ['x', 'mystery-tile:1:p', 'é✨']) {
    const n = fnv1a(s)
    assert.ok(Number.isInteger(n) && n >= 0 && n <= 0xffffffff)
  }
})

test('pickMysteryKey is deterministic and never rank #1', () => {
  const k = pickMysteryKey(board5)
  assert.ok(k)
  assert.equal(pickMysteryKey({...board5}), k)
  const seen = new Set<string>()
  for (let day = 0; day < 200; day++) {
    const key = pickMysteryKey({...board5, day})
    assert.ok(key && key !== 'a', `day ${day} picked ${key}`)
    seen.add(key)
  }
  assert.equal(seen.size, 4, 'every non-#1 tile can be picked')
  // Removed tiles are never candidates; rank #1 is the first visible tile.
  const trimmed = {...board5, removed: ['a']}
  for (let day = 0; day < 50; day++) {
    const key = pickMysteryKey({...trimmed, day})
    assert.ok(key && key !== 'a' && key !== 'b')
  }
})

test('pickMysteryKey: boards with fewer than two tiles have no mystery', () => {
  assert.equal(pickMysteryKey({...board5, tiles: []}), null)
  assert.equal(
    pickMysteryKey({...board5, tiles: board5.tiles.slice(0, 1)}),
    null,
  )
  assert.equal(
    pickMysteryKey({...board5, tiles: board5.tiles.slice(0, 2)}),
    'b',
  )
})

test('locateMystery: live tile, removed tile (kept share) and unknown key', () => {
  assert.deepEqual(locateMystery(board5, 'c'), {
    key: 'c',
    tile: board5.tiles[2],
    index: 2,
    share: 15,
  })
  const removed = withTilesRemoved(board5, ['c'])
  assert.deepEqual(locateMystery(removed, 'c'), {
    key: 'c',
    tile: null,
    index: -1,
    share: 15,
  })
  const legacy = {...removed, removedShares: undefined}
  assert.equal(locateMystery(legacy, 'c')?.share, null)
  assert.equal(locateMystery(board5, 'zzz'), null)
})

test('buildExtras hides identity until found or game over', () => {
  const m = locateMystery(board5, 'c')
  assert.ok(m)
  const playing = toGuessView(board5, null)
  const hidden = buildExtras(m, playing, false, {finders: 4})
  assert.deepEqual(hidden, {
    hint: MYSTERY_HINT,
    rate: 0.5,
    revealed: false,
    rank: null,
    label: null,
    found: false,
    bonus: null,
    earned: 0,
    justFound: false,
    final: false,
    removed: false,
    finders: null,
  })
  assert.ok(isMysteryTileExtras(hidden))
  const found = buildExtras(m, playing, true, {finders: 2, justFound: true})
  assert.equal(found.revealed, true)
  assert.equal(found.rank, 3)
  assert.equal(found.label, 'Wallet')
  assert.equal(found.bonus, 8)
  assert.equal(found.earned, 8)
  assert.equal(found.justFound, true)
  assert.equal(found.finders, 2)
  const over = buildExtras(m, {...playing, status: 'lost'}, false, {
    final: true,
  })
  assert.equal(over.revealed, true)
  assert.equal(over.label, 'Wallet')
  assert.equal(over.bonus, 8)
  assert.equal(over.earned, 0)
  assert.equal(over.final, true)
  assert.equal(over.finders, null, 'unknown count stays null')
})

test('isMysteryTileExtras rejects junk', () => {
  assert.equal(isMysteryTileExtras(null), false)
  assert.equal(isMysteryTileExtras('x'), false)
  assert.equal(isMysteryTileExtras({hint: 'h'}), false)
  assert.equal(
    isMysteryTileExtras({
      hint: 'h',
      revealed: false,
      found: false,
      earned: 0,
      rank: 'x',
    }),
    false,
  )
})

test('resolveMystery pins the pick with a TTL and keeps it across removals', async () => {
  await saveBoard(board5)
  const m = await resolveMystery(board5)
  const expected = pickMysteryKey(board5)
  assert.equal(m?.key, expected)
  assert.equal(mem.get(MK.pick(7)), expected)
  const exp = mem.expiresAt.get(MK.pick(7))
  assert.ok(exp && exp > Date.now() + (userDataTtlSeconds - 60) * 1000)
  assert.ok(MK.pick(7).startsWith('agora:f:mystery-tile:'))
  assert.ok(MK.finders(7).startsWith('agora:f:mystery-tile:'))
  assert.ok(MK.rate('u', 1).startsWith('agora:f:mystery-tile:'))

  // Removing another tile changes the candidate list but must not move the pin.
  const other = board5.tiles.find(t => t.key !== expected && t.key !== 'a')
  assert.ok(other)
  const trimmed = withTilesRemoved(board5, [other.key])
  assert.equal((await resolveMystery(trimmed))?.key, expected)

  // A stale pin (board rebuilt) is re-picked.
  mem.set(MK.pick(7), 'zzz')
  assert.equal((await resolveMystery(board5))?.key, expected)
  assert.equal(mem.get(MK.pick(7)), expected)

  // Tiny boards pin "none".
  const tiny = {...board5, day: 8, tiles: board5.tiles.slice(0, 1)}
  assert.equal(await resolveMystery(tiny), null)
  assert.equal(mem.get(MK.pick(8)), NO_MYSTERY)
})

test('concurrent first sights agree on one pin', async () => {
  const results = await Promise.all(
    Array.from({length: 10}, () => resolveMystery(board5)),
  )
  const keys = new Set(results.map(r => r?.key))
  assert.equal(keys.size, 1)
})

// ------------------------------------------------------------------ routes + hooks

test('logged-out: route answers 401, state shows only the teaser', async () => {
  as(undefined)
  err(await statusRoute(), 401, 'login_required')
  const x = xOf(await state())
  assert.ok(x)
  assert.equal(x.hint, MYSTERY_HINT)
  assert.equal(x.revealed, false)
  assert.equal(x.rank, null)
  assert.equal(x.label, null)
  assert.equal(x.bonus, null)
})

test('while playing the identity stays hidden in state, guesses and status', async () => {
  const {key, index} = await boardAndMystery()
  const s = await state()
  const x = xOf(s)
  assert.ok(x)
  assert.equal(x.revealed, false)
  assert.equal(x.rank, null)
  assert.equal(mem.get(MK.pick(0)), key, 'pinned on first sight')

  const miss = ok(await guess('Volcano'))
  assert.equal(miss.result, 'miss')
  assert.equal(xOf(miss)?.revealed, false)
  assert.equal(xOf(miss)?.justFound, false)

  // Hitting a different tile reveals nothing either.
  const board = await getBoard(0)
  const other = board?.tiles.find((_, i) => i !== index)
  assert.ok(other)
  const hit = ok(await guess(other.label))
  assert.equal(hit.result, 'hit')
  assert.equal(xOf(hit)?.revealed, false)
  assert.equal(xOf(hit)?.label, null)

  const st = ok(await statusRoute())
  assert.equal(st.postDay, 1)
  assert.equal(st.status, 'playing')
  assert.equal(st.mystery?.revealed, false)
  assert.equal(st.mystery?.bonus, null)
})

test('finding the mystery tile reveals it, records the finder once and pays at the end', async () => {
  const {key, index, label, share} = await boardAndMystery()
  const g = ok(await guess(label))
  assert.equal(g.result, 'hit')
  assert.equal(g.tileIndex, index)
  const x = xOf(g)
  assert.ok(x)
  assert.equal(x.justFound, true)
  assert.equal(x.found, true)
  assert.equal(x.revealed, true)
  assert.equal(x.rank, index + 1)
  assert.equal(x.label, label)
  assert.equal(x.earned, mysteryBonus(share))
  assert.equal(x.finders, 1)
  assert.equal(x.final, false)
  assert.equal(mem.hGet(MK.finders(1), 't2_alice'), '1')
  assert.equal(mem.ttls.get(MK.finders(1)), userDataTtlSeconds)

  // A repeat or a later hit does not count the find again.
  const rep = ok(await guess(label))
  assert.equal(rep.result, 'repeat')
  assert.equal(xOf(rep)?.justFound, false)
  assert.equal(xOf(await state())?.found, true)

  // Another player sees the global count only once revealed for them.
  as('t2_bob')
  assert.equal(xOf(await state())?.finders, null)
  as('t2_alice')

  const last = await loseOut()
  const fx = xOf(last)
  assert.ok(fx)
  assert.equal(fx.final, true)
  assert.equal(fx.found, true)
  assert.equal(fx.justFound, false, 'found earlier, not by the finishing guess')
  assert.equal(fx.earned, mysteryBonus(share))
  assert.equal(last.finalScore, last.state.score + mysteryBonus(share))
  assert.equal(mem.zScore(K.leaderboard(1), 't2_alice'), last.finalScore)
  assert.equal(Object.keys(mem.hGetAll(MK.finders(1))).length, 1)
  assert.ok(key)

  const st = ok(await statusRoute())
  assert.equal(st.status, 'lost')
  assert.equal(st.mystery?.found, true)
  assert.equal(st.mystery?.label, label)
})

test('missing the mystery tile: no bonus, identity revealed at game end', async () => {
  const {index, label, share} = await boardAndMystery()
  const last = await loseOut()
  assert.equal(last.finalScore, last.state.score)
  const x = xOf(last)
  assert.ok(x)
  assert.equal(x.found, false)
  assert.equal(x.revealed, true)
  assert.equal(x.rank, index + 1)
  assert.equal(x.label, label)
  assert.equal(x.bonus, mysteryBonus(share))
  assert.equal(x.earned, 0)
  assert.equal(x.finders, 0)
  const s = xOf(await state())
  assert.equal(s?.label, label)
  assert.equal(s?.final, false)
})

test('a finishing guess that finds the mystery tile is flagged justFound', async () => {
  const {board, key, share} = await boardAndMystery()
  const rest = board.tiles.filter(t => t.key !== key)
  for (const t of rest) assert.equal(ok(await guess(t.label)).result, 'hit')
  const mystery = board.tiles.find(t => t.key === key)
  assert.ok(mystery)
  const last = ok(await guess(mystery.label))
  assert.equal(last.state.status, 'won')
  const x = xOf(last)
  assert.equal(x?.justFound, true)
  assert.equal(x?.final, true)
  assert.equal(x?.finders, 1)
  assert.equal(last.finalScore, last.state.score + mysteryBonus(share))
})

test('give up (hints) after finding it still pays the bonus', async () => {
  const {label, share} = await boardAndMystery()
  ok(await guess(label))
  const rsp = await post<
    | {
        finalScore: number
        extras: Record<string, unknown>
        state: {score: number}
      }
    | ErrorRsp
  >('api/f/hints/give-up', {confirm: true})
  const body = ok(rsp)
  assert.equal(body.finalScore, body.state.score + mysteryBonus(share))
  const x = body.extras[ID] as MysteryTileExtras | undefined
  assert.equal(x?.final, true)
  assert.equal(x?.found, true)
})

test('a mod removing the mystery tile keeps the bonus for those who found it', async () => {
  const {board, key, label, share} = await boardAndMystery()
  ok(await guess(label))
  await saveBoard(withTilesRemoved(board, [key]))
  const s = xOf(await state())
  assert.equal(s?.removed, true)
  assert.equal(s?.found, true)
  assert.equal(s?.rank, null)
  const last = await loseOut()
  assert.equal(last.finalScore, last.state.score + mysteryBonus(share))
  assert.equal(xOf(last)?.earned, mysteryBonus(share))

  // Bob never found it: removed, no bonus, nothing to hunt.
  as('t2_bob')
  const bx = xOf(await state())
  assert.equal(bx?.removed, true)
  assert.equal(bx?.found, false)
  const bl = await loseOut()
  assert.equal(bl.finalScore, bl.state.score)
})

test('removing another tile never moves the mystery tile', async () => {
  const {board, key} = await boardAndMystery()
  ok(await statusRoute())
  const other = board.tiles.find((t, i) => i > 0 && t.key !== key)
  assert.ok(other)
  await saveBoard(withTilesRemoved(board, [other.key]))
  ok(await guess('Volcano'))
  assert.equal(mem.get(MK.pick(0)), key)
  const last = await loseOut()
  const after = await getBoard(0)
  assert.ok(after)
  const idx = after.tiles.findIndex(t => t.key === key)
  assert.equal(xOf(last)?.rank, idx + 1)
})

test('corrupt guess JSON and redis failures never break the game', async () => {
  const errors = console.error
  console.error = () => {}
  try {
    const {label} = await boardAndMystery()
    stub(redis, 'hSetNX', async () => {
      throw Error('redis down')
    })
    const g = ok(await guess(label))
    assert.equal(g.result, 'hit')
    assert.equal(xOf(g)?.found, true)
    assert.equal(xOf(g)?.justFound, false)
    restore.pop()?.()

    as('t2_carol')
    mem.set(K.guess(1, 't2_carol'), '{broken')
    const st = ok(await statusRoute())
    assert.equal(st.status, 'playing')
    assert.equal(st.mystery?.revealed, false)
  } finally {
    console.error = errors
  }
})

test('status route is rate limited', async () => {
  for (let i = 0; i < STATUS_READS_PER_MINUTE; i++) ok(await statusRoute())
  err(await statusRoute(), 429, 'rate_limited')
})

test('no board: status says none, state has no extras', async () => {
  mem.del(K.board(0))
  const st = ok(await statusRoute())
  assert.equal(st.status, 'none')
  assert.equal(st.mystery, null)
  assert.equal(xOf(await state()), undefined)
})

test('a one-tile board has no mystery tile and no bonus', async () => {
  const board = await getBoard(0)
  assert.ok(board)
  const only = board.tiles[0]
  assert.ok(only)
  await saveBoard({...board, tiles: [only]})
  assert.equal(xOf(await state()), undefined)
  const g = ok(await guess(only.label))
  assert.equal(g.state.status, 'won')
  assert.equal(xOf(g), undefined)
  assert.equal(g.finalScore, g.state.score)
  assert.equal(ok(await statusRoute()).mystery, null)
})

test('setting off (the default): no extras, no find recorded, status reports none', async () => {
  mysteryEnabled = false
  resetMysteryTileSettingMemo()
  try {
    assert.equal(await mysteryTileEnabled(), false)
    const {label} = await boardAndMystery()
    assert.equal(xOf(await state()), undefined)
    const hit = ok(await guess(label))
    assert.equal(hit.result, 'hit')
    assert.equal(xOf(hit), undefined)
    assert.equal(mem.hGetAll(MK.finders(1)).t2_alice, undefined)
    const st = ok(await statusRoute()) as MysteryTileStatusRsp
    assert.deepEqual(st, {postDay: 1, status: 'none', mystery: null})
  } finally {
    mysteryEnabled = true
    resetMysteryTileSettingMemo()
  }
})

// Feature test: drachma-shop. Pure earning / wallet maths, the atomic wallet transaction and the
// once-per-post award, then the finish hook, state extras and the shop / buy / equip routes end to
// end through the real router with the in-memory Redis/Reddit mocks. Reddit/realtime/settings/
// scheduler calls other features might make are stubbed locally.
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
import {prompts, userDataTtlSeconds} from '../src/server/config.ts'
import '../src/server/features/drachma-shop.ts'
import {
  applyEarn,
  applyEquip,
  applyPurchase,
  DK,
  emptyWallet,
  grantDrachmas,
  isPerfect,
  normaliseOwned,
  parseAward,
  parseWallet,
  type StoredWallet,
  updateWallet,
} from '../src/server/features/drachma-shop.ts'
import {onReq} from '../src/server/server.ts'
import {
  Endpoint,
  type ErrorRsp,
  type GuessRsp,
  type GuessView,
  type StateRsp,
} from '../src/shared/api.ts'
import {
  DEFAULT_SKIN,
  DRACHMA_PERFECT_BONUS,
  type DrachmaBuyRsp,
  type DrachmaEquipRsp,
  type DrachmaFinishExtras,
  DrachmaShopEndpoint,
  type DrachmaShopRsp,
  type DrachmaStateExtras,
  drachmasForGame,
  isSkinId,
  SKINS,
  skinById,
} from '../src/shared/features/drachma-shop.ts'
import {
  FakeReddit,
  MemoryRedis,
  patchReddit,
  patchRedis,
} from './helpers/redisMock.ts'

const ID = 'drachma-shop'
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

before(async () => {
  restore.push(patchRedis(mem), patchReddit(fake))
  // Commands the shared mock lacks that other features' hooks may call during a finish.
  stub(redis, 'zIncrBy', async (key: string, member: string, by: number) => {
    const next = (mem.zScore(key, member) ?? 0) + by
    mem.zAdd(key, {member, score: next})
    return next
  })
  stub(redis, 'hScan', async (key: string) => ({
    cursor: 0,
    fieldValues: Object.entries(mem.hGetAll(key)).map(([field, value]) => ({
      field,
      value,
    })),
  }))
  stub(reddit, 'getModerators', () => ({all: async () => []}))
  stub(reddit, 'submitComment', async () => {
    const e = Error('comments are not under test')
    e.stack = e.message
    throw e
  })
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
const shop = (path: string, body: unknown) => post<unknown>(path, body)

const prologueLabels = prompts.prologue.seed.slice(0, 8).map(([l]) => l)
const JUNK = ['Volcano', 'Dinosaur', 'Spaceship', 'Glacier', 'Trombone']

/** Plays `hits` then misses until the game ends; returns the finishing response. */
async function play(hits: readonly string[]): Promise<GuessRsp> {
  let last: GuessRsp | undefined
  for (const h of hits) {
    last = ok(await guess(h))
    assert.equal(last.result, 'hit', h)
    if (last.state.status !== 'playing') return last
  }
  for (const j of JUNK) {
    if (last && last.state.status !== 'playing') break
    last = ok(await guess(j))
  }
  assert.ok(last)
  assert.notEqual(last.state.status, 'playing')
  return last
}

function view(over: Partial<GuessView>): GuessView {
  return {
    boardDay: 0,
    prompt: 'p',
    seeded: true,
    totalAnswers: 10,
    strikesMax: 3,
    strikes: 0,
    status: 'won',
    score: 100,
    tiles: [
      {rank: 1, label: 'a', share: 60, found: true},
      {rank: 2, label: 'b', share: 40, found: true},
    ],
    misses: [],
    history: ['hit', 'hit'],
    ...over,
  }
}

function seedWallet(userId: string, w: Partial<StoredWallet>): void {
  mem.set(DK.wallet(userId), JSON.stringify({...emptyWallet(), ...w}))
}

function storedWallet(userId: string): StoredWallet {
  return parseWallet(mem.get(DK.wallet(userId)))
}

const price = (id: string) => skinById(id)?.price ?? Number.NaN

// ================================================================== pure helpers

test('catalogue: the free skin plus the four paid skins, unique ids', () => {
  assert.deepEqual(SKINS.map(s => s.id).sort(), [
    'classic',
    'marble',
    'night-sky',
    'olive',
    'papyrus',
  ])
  assert.equal(skinById(DEFAULT_SKIN)?.price, 0)
  for (const s of SKINS) {
    if (s.id !== DEFAULT_SKIN) assert.ok(s.price > 0, s.id)
  }
  assert.equal(isSkinId('marble'), true)
  assert.equal(isSkinId('gold'), false)
  assert.equal(isSkinId(7), false)
  assert.equal(isSkinId('__proto__'), false)
})

test('drachmasForGame: 1 per 10 points, +5 perfect, defensive clamps', () => {
  assert.deepEqual(drachmasForGame({score: 0, perfect: false}), {
    total: 0,
    parts: {score: 0, perfect: 0},
  })
  assert.equal(drachmasForGame({score: 9, perfect: false}).total, 0)
  assert.equal(drachmasForGame({score: 10, perfect: false}).total, 1)
  assert.equal(drachmasForGame({score: 57, perfect: false}).total, 5)
  assert.deepEqual(drachmasForGame({score: 100, perfect: true}), {
    total: 10 + DRACHMA_PERFECT_BONUS,
    parts: {score: 10, perfect: DRACHMA_PERFECT_BONUS},
  })
  assert.equal(drachmasForGame({score: 1e9, perfect: false}).total, 20)
  assert.equal(drachmasForGame({score: -50, perfect: false}).total, 0)
  assert.equal(drachmasForGame({score: Number.NaN, perfect: true}).total, 5)
})

test('isPerfect needs a win with every tile found', () => {
  assert.equal(isPerfect(view({})), true)
  assert.equal(isPerfect(view({status: 'lost'})), false)
  assert.equal(
    isPerfect(
      view({
        tiles: [
          {rank: 1, label: 'a', share: 60, found: true},
          {rank: 2, label: 'b', share: 40, found: false},
        ],
      }),
    ),
    false,
  )
  assert.equal(isPerfect(view({tiles: []})), false)
})

test('parseWallet / normaliseOwned tolerate bad stored data', () => {
  assert.deepEqual(parseWallet(undefined), emptyWallet())
  assert.deepEqual(parseWallet('not json'), emptyWallet())
  assert.deepEqual(parseWallet('null'), emptyWallet())
  const w = parseWallet(
    JSON.stringify({
      balance: -4,
      earned: 12.7,
      spent: 'x',
      owned: ['night-sky', 'gold', 3, 'marble', 'marble'],
      equipped: 'papyrus',
    }),
  )
  assert.equal(w.balance, 0)
  assert.equal(w.earned, 12)
  assert.equal(w.spent, 0)
  assert.deepEqual(w.owned, ['classic', 'marble', 'night-sky'])
  assert.equal(w.equipped, 'classic', 'cannot equip an unowned skin')
  assert.equal(
    parseWallet(JSON.stringify({owned: ['olive'], equipped: 'olive'})).equipped,
    'olive',
  )
  assert.deepEqual(normaliseOwned([]), ['classic'])
})

test('parseAward rejects pending claims and malformed receipts', () => {
  assert.equal(parseAward(undefined), null)
  assert.equal(parseAward('nope'), null)
  assert.equal(parseAward('{"pending":true,"postDay":1,"at":1}'), null)
  assert.equal(parseAward('{"postDay":1,"gained":3}'), null)
  const a = {
    postDay: 2,
    gained: 7,
    parts: {score: 7, perfect: 0},
    balance: 30,
    at: 5,
  }
  assert.deepEqual(parseAward(JSON.stringify(a)), a)
})

test('applyPurchase: balance checks, ownership, equip flag', () => {
  const now = 123
  const poor = {...emptyWallet(), balance: price('marble') - 1}
  const no = applyPurchase(poor, 'marble', true, now)
  assert.equal(no.ok, false)
  if (!no.ok) {
    assert.equal(no.code, 'blocked')
    assert.match(no.message, /1 more drachma /)
  }

  const rich = {...emptyWallet(), balance: 100}
  const yes = applyPurchase(rich, 'papyrus', false, now)
  assert.ok(yes.ok)
  if (yes.ok) {
    assert.equal(yes.wallet.balance, 100 - price('papyrus'))
    assert.equal(yes.wallet.spent, price('papyrus'))
    assert.deepEqual(yes.wallet.owned, ['classic', 'papyrus'])
    assert.equal(yes.wallet.equipped, 'classic')
    assert.equal(yes.wallet.updatedAt, now)
    const twice = applyPurchase(yes.wallet, 'papyrus', true, now)
    assert.equal(twice.ok, false)
  }
  const equipNow = applyPurchase(rich, 'olive', true, now)
  assert.ok(equipNow.ok && equipNow.wallet.equipped === 'olive')
  assert.equal(applyPurchase(rich, 'classic', true, now).ok, false)
  // Exact balance is enough.
  const exact = applyPurchase(
    {...emptyWallet(), balance: price('night-sky')},
    'night-sky',
    true,
    now,
  )
  assert.ok(exact.ok && exact.wallet.balance === 0)
})

test('applyEquip / applyEarn', () => {
  const w = {...emptyWallet(), owned: normaliseOwned(['marble'])}
  assert.equal(applyEquip(w, 'olive', 1).ok, false)
  const e = applyEquip(w, 'marble', 1)
  assert.ok(e.ok && e.wallet.equipped === 'marble')
  const back = applyEquip(w, 'classic', 1)
  assert.ok(back.ok && back.wallet.equipped === 'classic')

  const earned = applyEarn(emptyWallet(), 7, 9)
  assert.equal(earned.balance, 7)
  assert.equal(earned.earned, 7)
  assert.equal(applyEarn(earned, -5, 9).balance, 7, 'negative never subtracts')
  assert.equal(applyEarn(earned, Number.NaN, 9).balance, 7)
})

// ================================================================== wallet transactions

test('updateWallet writes with a TTL and retries when the wallet changed', async () => {
  const now = Date.now()
  let calls = 0
  const out = await updateWallet('t2_bob', now, w => {
    calls++
    // First attempt: another write sneaks in after the WATCH.
    if (calls === 1) seedWallet('t2_bob', {balance: 50})
    return applyEarn(w, 3, now)
  })
  assert.equal(calls, 2)
  assert.equal(out.balance, 53, 'the retry saw the concurrent write')
  assert.equal(storedWallet('t2_bob').balance, 53)
  const exp = mem.expiresAt.get(DK.wallet('t2_bob'))
  assert.ok(exp && exp > now + (userDataTtlSeconds - 60) * 1000)
})

test('updateWallet gives up on a permanently contended wallet', async () => {
  let n = 0
  await assert.rejects(
    updateWallet('t2_bob', Date.now(), w => {
      seedWallet('t2_bob', {balance: ++n})
      return w
    }),
    /busy/,
  )
})

test('concurrent purchases never overspend', async () => {
  seedWallet('t2_bob', {balance: price('marble') + price('papyrus') - 1})
  const now = Date.now()
  const results = await Promise.allSettled(
    (['marble', 'papyrus', 'marble', 'papyrus'] as const).map(id =>
      updateWallet('t2_bob', now, w => {
        const o = applyPurchase(w, id, false, now)
        if (!o.ok) throw Error(o.message)
        return o.wallet
      }),
    ),
  )
  const w = storedWallet('t2_bob')
  assert.equal(w.owned.length, 2, 'exactly one paid skin bought')
  assert.equal(w.balance + w.spent, price('marble') + price('papyrus') - 1)
  assert.ok(w.balance >= 0)
  assert.ok(results.some(r => r.status === 'fulfilled'))
})

test('grantDrachmas pays once per post and concurrent grants pay once', async () => {
  const now = Date.now()
  const first = await grantDrachmas({
    postDay: 5,
    userId: 't2_bob',
    score: 64,
    perfect: true,
    now,
  })
  assert.equal(first.fresh, true)
  assert.equal(first.award.gained, 6 + 5)
  assert.equal(first.award.balance, 11)
  const again = await grantDrachmas({
    postDay: 5,
    userId: 't2_bob',
    score: 100,
    perfect: true,
    now,
  })
  assert.equal(again.fresh, false)
  assert.deepEqual(again.award, first.award)
  assert.equal(storedWallet('t2_bob').balance, 11)
  const exp = mem.expiresAt.get(DK.award(5, 't2_bob'))
  assert.ok(exp && exp > now + (userDataTtlSeconds - 60) * 1000)

  const results = await Promise.all(
    Array.from({length: 5}, () =>
      grantDrachmas({
        postDay: 6,
        userId: 't2_bob',
        score: 30,
        perfect: false,
        now,
      }).catch(() => null),
    ),
  )
  assert.equal(results.filter(r => r?.fresh).length, 1)
  assert.equal(storedWallet('t2_bob').balance, 14)
  assert.equal(storedWallet('t2_bob').earned, 14)
})

test('grantDrachmas releases its claim when the wallet write fails', async () => {
  const realWatch = redis.watch
  Object.defineProperty(redis, 'watch', {
    value: async () => {
      throw Error('redis down')
    },
    configurable: true,
    writable: true,
  })
  try {
    await assert.rejects(
      grantDrachmas({
        postDay: 4,
        userId: 't2_dan',
        score: 20,
        perfect: false,
        now: Date.now(),
      }),
    )
  } finally {
    Object.defineProperty(redis, 'watch', {
      value: realWatch,
      configurable: true,
      writable: true,
    })
  }
  assert.equal(mem.get(DK.award(4, 't2_dan')), undefined)
  const retry = await grantDrachmas({
    postDay: 4,
    userId: 't2_dan',
    score: 20,
    perfect: false,
    now: Date.now(),
  })
  assert.equal(retry.fresh, true)
  assert.equal(retry.award.balance, 2)
})

// ================================================================== end to end

test('logged-out players get no extras and every route needs login', async () => {
  as(undefined)
  const s = await state()
  assert.equal(s.extras?.[ID], undefined)
  err(await get(DrachmaShopEndpoint.Shop), 401, 'login_required')
  err(
    await shop(DrachmaShopEndpoint.Buy, {skin: 'marble'}),
    401,
    'login_required',
  )
  err(
    await shop(DrachmaShopEndpoint.Equip, {skin: 'classic'}),
    401,
    'login_required',
  )
})

test('a fresh player has an empty purse with the free skin equipped', async () => {
  const s = await state()
  const x = s.extras?.[ID] as DrachmaStateExtras | undefined
  assert.ok(x)
  assert.deepEqual(x.wallet, {
    balance: 0,
    earned: 0,
    owned: ['classic'],
    equipped: 'classic',
  })
  assert.equal(x.today, null)
  const rsp = ok(await get<DrachmaShopRsp>(DrachmaShopEndpoint.Shop))
  assert.equal(rsp.wallet.balance, 0)
  assert.deepEqual(
    rsp.skins.map(s => s.id),
    SKINS.map(s => s.id),
  )
})

test('a perfect board earns score drachmas + the perfect bonus, once', async () => {
  const end = await play(prologueLabels)
  assert.equal(end.state.status, 'won')
  assert.ok(end.state.tiles.every(t => t.found))
  const fin = end.extras?.[ID] as DrachmaFinishExtras | undefined
  assert.ok(fin, 'finish extras expected')
  const score = end.finalScore ?? end.state.score
  const want = Math.floor(Math.min(200, score) / 10) + DRACHMA_PERFECT_BONUS
  assert.equal(fin.award.gained, want)
  assert.equal(fin.award.parts.perfect, DRACHMA_PERFECT_BONUS)
  assert.equal(fin.award.postDay, 1)
  assert.equal(fin.wallet.balance, want)

  const x = (await state()).extras?.[ID] as DrachmaStateExtras | undefined
  assert.ok(x)
  assert.equal(x.wallet.balance, want)
  assert.deepEqual(x.today, fin.award)

  // Guesses after the end pay nothing more.
  const late = await guess(prologueLabels[0] ?? 'x')
  assert.equal((late.body as GuessRsp).extras?.[ID], undefined)
  assert.equal(storedWallet('t2_alice').balance, want)

  // Another player is untouched.
  as('t2_zed')
  const other = ok(await get<DrachmaShopRsp>(DrachmaShopEndpoint.Shop))
  assert.equal(other.wallet.balance, 0)
})

test('a lost board earns no perfect bonus and adds to the purse', async () => {
  seedWallet('t2_alice', {balance: 40, earned: 40})
  const end = await play(prologueLabels.slice(0, 2))
  assert.equal(end.state.status, 'lost')
  const fin = end.extras?.[ID] as DrachmaFinishExtras | undefined
  assert.ok(fin)
  assert.equal(fin.award.parts.perfect, 0)
  const score = end.finalScore ?? end.state.score
  assert.equal(fin.award.gained, Math.floor(score / 10))
  assert.equal(fin.wallet.balance, 40 + fin.award.gained)
  assert.equal(fin.wallet.earned, 40 + fin.award.gained)
})

test('a broken award never breaks the finish', async () => {
  mem.set(DK.award(1, 't2_alice'), JSON.stringify({pending: true}))
  const end = await play(prologueLabels.slice(0, 1))
  assert.notEqual(end.state.status, 'playing')
  assert.equal(end.extras?.[ID], undefined)
  assert.equal(storedWallet('t2_alice').balance, 0)
})

test('buy: validates input, checks the balance and equips', async () => {
  err(await shop(DrachmaShopEndpoint.Buy, {}), 400, 'empty')
  err(await shop(DrachmaShopEndpoint.Buy, {skin: 'gold'}), 404, 'not_found')
  err(await shop(DrachmaShopEndpoint.Buy, {skin: ['marble']}), 404, 'not_found')
  err(await shop(DrachmaShopEndpoint.Buy, {skin: 'marble'}), 409, 'blocked')
  err(await shop(DrachmaShopEndpoint.Buy, {skin: 'classic'}), 409, 'blocked')

  seedWallet('t2_alice', {balance: 100, earned: 100})
  // Client-sent prices and balances are ignored.
  const b = ok(
    (await shop(DrachmaShopEndpoint.Buy, {
      skin: 'night-sky',
      equip: true,
      price: 0,
      balance: 9999,
    })) as {status: number; body: DrachmaBuyRsp},
  )
  assert.equal(b.bought, 'night-sky')
  assert.equal(b.wallet.balance, 100 - price('night-sky'))
  assert.equal(b.wallet.equipped, 'night-sky')
  assert.deepEqual(b.wallet.owned, ['classic', 'night-sky'])
  const exp = mem.expiresAt.get(DK.wallet('t2_alice'))
  assert.ok(exp && exp > Date.now() + (userDataTtlSeconds - 60) * 1000)

  // Already owned.
  err(await shop(DrachmaShopEndpoint.Buy, {skin: 'night-sky'}), 409, 'blocked')
  // Not enough left for the next one; nothing changes.
  err(await shop(DrachmaShopEndpoint.Buy, {skin: 'olive'}), 409, 'blocked')
  const w = storedWallet('t2_alice')
  assert.equal(w.balance, 100 - price('night-sky'))
  assert.equal(w.spent, price('night-sky'))

  // Buying without equip keeps the current skin.
  seedWallet('t2_alice', {...w, balance: w.balance + 100})
  const m = ok(
    (await shop(DrachmaShopEndpoint.Buy, {skin: 'marble'})) as {
      status: number
      body: DrachmaBuyRsp
    },
  )
  assert.equal(m.wallet.equipped, 'night-sky')
  assert.deepEqual(m.wallet.owned, ['classic', 'marble', 'night-sky'])

  const x = (await state()).extras?.[ID] as DrachmaStateExtras | undefined
  assert.equal(x?.wallet.equipped, 'night-sky')
})

test('equip: only owned skins, the free skin always, re-equip is a no-op', async () => {
  err(await shop(DrachmaShopEndpoint.Equip, {}), 400, 'empty')
  err(await shop(DrachmaShopEndpoint.Equip, {skin: 'gold'}), 404, 'not_found')
  err(await shop(DrachmaShopEndpoint.Equip, {skin: 'olive'}), 409, 'blocked')
  seedWallet('t2_alice', {owned: ['classic', 'olive'], balance: 3})
  const e = ok(
    (await shop(DrachmaShopEndpoint.Equip, {skin: 'olive'})) as {
      status: number
      body: DrachmaEquipRsp
    },
  )
  assert.equal(e.wallet.equipped, 'olive')
  assert.equal(e.wallet.balance, 3, 'equipping is free')
  const v = mem.version(DK.wallet('t2_alice'))
  ok(
    (await shop(DrachmaShopEndpoint.Equip, {skin: 'olive'})) as {
      status: number
      body: DrachmaEquipRsp
    },
  )
  assert.equal(mem.version(DK.wallet('t2_alice')), v, 'no write for a no-op')
  const back = ok(
    (await shop(DrachmaShopEndpoint.Equip, {skin: 'classic'})) as {
      status: number
      body: DrachmaEquipRsp
    },
  )
  assert.equal(back.wallet.equipped, 'classic')
})

test('earn, buy and equip end to end', async () => {
  seedWallet('t2_alice', {balance: price('marble') - 1})
  err(await shop(DrachmaShopEndpoint.Buy, {skin: 'marble'}), 409, 'blocked')
  const end = await play(prologueLabels.slice(0, 1))
  const fin = end.extras?.[ID] as DrachmaFinishExtras | undefined
  assert.ok(fin && fin.award.gained >= 1)
  const b = ok(
    (await shop(DrachmaShopEndpoint.Buy, {skin: 'marble', equip: true})) as {
      status: number
      body: DrachmaBuyRsp
    },
  )
  assert.equal(b.wallet.equipped, 'marble')
  assert.equal(b.wallet.balance, fin.wallet.balance - price('marble'))
})

test('writes are rate limited per user', async () => {
  seedWallet('t2_alice', {owned: ['classic', 'olive']})
  for (let i = 0; i < 20; i++) {
    const skin = i % 2 === 0 ? 'olive' : 'classic'
    ok(
      (await shop(DrachmaShopEndpoint.Equip, {skin})) as {
        status: number
        body: DrachmaEquipRsp
      },
    )
  }
  err(
    await shop(DrachmaShopEndpoint.Equip, {skin: 'olive'}),
    429,
    'rate_limited',
  )
  err(
    await shop(DrachmaShopEndpoint.Buy, {skin: 'marble'}),
    429,
    'rate_limited',
  )
  as('t2_other')
  ok(
    (await shop(DrachmaShopEndpoint.Equip, {skin: 'classic'})) as {
      status: number
      body: DrachmaEquipRsp
    },
  )
})

test('shop reads are rate limited', async () => {
  for (let i = 0; i < 60; i++) {
    ok(await get<DrachmaShopRsp>(DrachmaShopEndpoint.Shop))
  }
  err(await get(DrachmaShopEndpoint.Shop), 429, 'rate_limited')
})

test('wrong methods do not reach the handlers', async () => {
  const r = await post(DrachmaShopEndpoint.Shop, {balance: 999})
  assert.notEqual(r.status, 200)
  const g = await get(DrachmaShopEndpoint.Buy)
  assert.notEqual(g.status, 200)
  assert.equal(mem.get(DK.wallet('t2_alice')), undefined)
})

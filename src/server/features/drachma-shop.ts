// Feature "drachma-shop": every finished game earns drachmas on the server (1 per 10 final-score
// points + a perfect-board bonus), once per post. Players spend them in a hub shop on cosmetic
// board skins and equip one. The wallet (balance, owned skins, equipped skin) is one JSON string
// per player, changed only by compare-and-set transactions (WATCH/MULTI/EXEC), so a purchase can
// never overspend and a finish award racing a purchase can never be lost. Prices live in the
// shared catalogue; the client sends only a skin id.
import {redis} from '@devvit/web/server'
import type {GuessView} from '../../shared/api.ts'
import {
  DEFAULT_SKIN,
  type DrachmaAward,
  type DrachmaBreakdown,
  type DrachmaBuyRsp,
  type DrachmaEquipRsp,
  type DrachmaFinishExtras,
  type DrachmaShopRsp,
  type DrachmaStateExtras,
  type DrachmaWallet,
  drachmasForGame,
  isSkinId,
  SKINS,
  type SkinId,
  skinById,
} from '../../shared/features/drachma-shop.ts'
import {userDataTtlSeconds} from '../config.ts'
import {FeatureError, onFinish, onStateExtras, registerRoute} from '../hooks.ts'
import {requireUser} from './util.ts'

const ID = 'drachma-shop'
/** Buy / equip requests allowed per user per minute. */
const WRITES_PER_MINUTE = 20
/** Shop reads allowed per user per minute. */
const READS_PER_MINUTE = 60
/** Compare-and-set attempts before giving up on a contended wallet. */
const MAX_TX_ATTEMPTS = 5
/** Upper bound on a stored balance (defensive against corrupt data). */
const MAX_BALANCE = 1_000_000

export const DK = {
  /** string: JSON StoredWallet. TTL userDataTtlSeconds, refreshed on every write. */
  wallet: (userId: string) => `agora:f:drachma-shop:wallet:${userId}`,
  /** string: JSON DrachmaAward for a player on the post of `postDay` (claimed NX). TTL userDataTtlSeconds. */
  award: (postDay: number, userId: string) =>
    `agora:f:drachma-shop:award:${postDay}:${userId}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'read' | 'write', userId: string, minute: number) =>
    `agora:f:drachma-shop:rl:${kind}:${userId}:${minute}`,
} as const

/** Wallet as stored in Redis. */
export type StoredWallet = {
  balance: number
  earned: number
  spent: number
  owned: SkinId[]
  equipped: SkinId
  updatedAt: number
}

// ------------------------------------------------------------------ pure helpers

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v)

/** Non-negative integer, clamped; anything else is 0. */
function count(v: unknown): number {
  return isNum(v) ? Math.max(0, Math.min(MAX_BALANCE, Math.floor(v))) : 0
}

export function emptyWallet(): StoredWallet {
  return {
    balance: 0,
    earned: 0,
    spent: 0,
    owned: [DEFAULT_SKIN],
    equipped: DEFAULT_SKIN,
    updatedAt: 0,
  }
}

/** Owned ids in catalogue order, unknown ids dropped, the free skin always included. */
export function normaliseOwned(list: readonly unknown[]): SkinId[] {
  const set = new Set<string>([DEFAULT_SKIN])
  for (const v of list) if (isSkinId(v)) set.add(v)
  return SKINS.filter(s => set.has(s.id)).map(s => s.id)
}

/** Pure: a stored wallet from JSON; missing or malformed data is an empty wallet. */
export function parseWallet(raw: string | undefined | null): StoredWallet {
  if (!raw) return emptyWallet()
  try {
    const v = JSON.parse(raw) as Partial<StoredWallet> | null
    if (!v || typeof v !== 'object') return emptyWallet()
    const owned = normaliseOwned(Array.isArray(v.owned) ? v.owned : [])
    const equipped =
      isSkinId(v.equipped) && owned.includes(v.equipped)
        ? v.equipped
        : DEFAULT_SKIN
    return {
      balance: count(v.balance),
      earned: count(v.earned),
      spent: count(v.spent),
      owned,
      equipped,
      updatedAt: isNum(v.updatedAt) && v.updatedAt > 0 ? v.updatedAt : 0,
    }
  } catch (err) {
    console.error('drachma-shop: bad wallet JSON in redis', err)
    return emptyWallet()
  }
}

export function toWallet(w: StoredWallet): DrachmaWallet {
  return {
    balance: w.balance,
    earned: w.earned,
    owned: [...w.owned],
    equipped: w.equipped,
  }
}

/** Pure: a stored award, or null when missing / malformed / only a pending claim. */
export function parseAward(
  raw: string | undefined | null,
): DrachmaAward | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as
      | (Partial<DrachmaAward> & {pending?: boolean})
      | null
    if (!v || typeof v !== 'object' || v.pending === true) return null
    const p = v.parts as Partial<DrachmaBreakdown> | undefined
    if (
      !isNum(v.postDay) ||
      !isNum(v.gained) ||
      !isNum(v.balance) ||
      !isNum(v.at) ||
      !p ||
      !isNum(p.score) ||
      !isNum(p.perfect)
    ) {
      return null
    }
    return {
      postDay: v.postDay,
      gained: v.gained,
      parts: {score: p.score, perfect: p.perfect},
      balance: v.balance,
      at: v.at,
    }
  } catch (err) {
    console.error('drachma-shop: bad award JSON in redis', err)
    return null
  }
}

/** Pure: true when every tile of the board was found and the game was won. */
export function isPerfect(view: GuessView): boolean {
  return (
    view.status === 'won' &&
    view.tiles.length > 0 &&
    view.tiles.every(t => t.found)
  )
}

export type ShopOutcome =
  | {ok: true; wallet: StoredWallet}
  | {ok: false; status: number; code: 'not_found' | 'blocked'; message: string}

/** Pure: the wallet after buying `skin` (optionally equipping it), or why it cannot be bought. */
export function applyPurchase(
  w: StoredWallet,
  skin: SkinId,
  equip: boolean,
  now: number,
): ShopOutcome {
  const def = skinById(skin)
  if (!def) {
    return {ok: false, status: 404, code: 'not_found', message: 'No such skin.'}
  }
  if (w.owned.includes(skin)) {
    return {
      ok: false,
      status: 409,
      code: 'blocked',
      message: `You already own ${def.name}.`,
    }
  }
  if (w.balance < def.price) {
    const short = def.price - w.balance
    return {
      ok: false,
      status: 409,
      code: 'blocked',
      message: `You need ${short} more drachma${short === 1 ? '' : 's'} for ${def.name}.`,
    }
  }
  return {
    ok: true,
    wallet: {
      ...w,
      balance: w.balance - def.price,
      spent: w.spent + def.price,
      owned: normaliseOwned([...w.owned, skin]),
      equipped: equip ? skin : w.equipped,
      updatedAt: now,
    },
  }
}

/** Pure: the wallet after equipping `skin`, or why it cannot be equipped. */
export function applyEquip(
  w: StoredWallet,
  skin: SkinId,
  now: number,
): ShopOutcome {
  const def = skinById(skin)
  if (!def) {
    return {ok: false, status: 404, code: 'not_found', message: 'No such skin.'}
  }
  if (!w.owned.includes(skin)) {
    return {
      ok: false,
      status: 409,
      code: 'blocked',
      message: `Buy ${def.name} before equipping it.`,
    }
  }
  return {ok: true, wallet: {...w, equipped: skin, updatedAt: now}}
}

/** Pure: the wallet after earning `gained` drachmas. */
export function applyEarn(
  w: StoredWallet,
  gained: number,
  now: number,
): StoredWallet {
  const g = count(gained)
  return {
    ...w,
    balance: Math.min(MAX_BALANCE, w.balance + g),
    earned: Math.min(MAX_BALANCE, w.earned + g),
    updatedAt: now,
  }
}

// ------------------------------------------------------------------ redis helpers

async function readWallet(userId: string): Promise<StoredWallet> {
  return parseWallet(await redis.get(DK.wallet(userId)))
}

async function readAward(
  postDay: number,
  userId: string,
): Promise<DrachmaAward | null> {
  return parseAward(await redis.get(DK.award(postDay, userId)))
}

async function rateLimited(
  kind: 'read' | 'write',
  userId: string,
  now: number,
): Promise<boolean> {
  const key = DK.rate(kind, userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > (kind === 'write' ? WRITES_PER_MINUTE : READS_PER_MINUTE)
}

/**
 * Atomically transforms the wallet: WATCH the key, read it, compute `next` and write it in
 * MULTI/EXEC (with a fresh TTL). Retries when another write got in between. `step` may throw a
 * FeatureError to abort (e.g. insufficient balance) — it sees the latest wallet each attempt.
 */
export async function updateWallet(
  userId: string,
  now: number,
  step: (w: StoredWallet) => StoredWallet,
): Promise<StoredWallet> {
  const key = DK.wallet(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const tx = await redis.watch(key)
    let next: StoredWallet
    try {
      next = step(parseWallet(await redis.get(key)))
    } catch (err) {
      try {
        await tx.unwatch()
      } catch (unwatchErr) {
        console.error('drachma-shop: unwatch failed', unwatchErr)
      }
      throw err
    }
    try {
      await tx.multi()
      await tx.set(key, JSON.stringify(next), {
        expiration: new Date(now + userDataTtlSeconds * 1000),
      })
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) return next
    } catch (err) {
      console.error('drachma-shop: wallet transaction failed', err)
      try {
        await tx.discard()
      } catch (discardErr) {
        console.error('drachma-shop: discard failed', discardErr)
      }
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'Your purse is busy. Please try again.',
  )
}

/**
 * Grants drachmas for one finished post exactly once. The award key is claimed with SET NX
 * before the wallet moves, so a duplicate finish (two tabs, give-up racing the final guess)
 * cannot pay twice; the wallet update itself is a compare-and-set transaction.
 */
export async function grantDrachmas(input: {
  postDay: number
  userId: string
  score: number
  perfect: boolean
  now: number
}): Promise<{award: DrachmaAward; wallet: StoredWallet; fresh: boolean}> {
  const {postDay, userId, now} = input
  const awardKey = DK.award(postDay, userId)
  const {total, parts} = drachmasForGame(input)
  const expiration = new Date(now + userDataTtlSeconds * 1000)
  const claimed = await redis.set(
    awardKey,
    JSON.stringify({pending: true, postDay, at: now}),
    {nx: true, expiration},
  )
  if (!claimed) {
    const existing = await readAward(postDay, userId)
    if (existing) {
      return {award: existing, wallet: await readWallet(userId), fresh: false}
    }
    throw Error(`drachma award for post ${postDay} is already being granted`)
  }
  let wallet: StoredWallet
  try {
    wallet = await updateWallet(userId, now, w => applyEarn(w, total, now))
  } catch (err) {
    // Release the claim so the award is not silently lost behind a pending marker.
    try {
      await redis.del(awardKey)
    } catch (delErr) {
      console.error('drachma-shop: releasing award claim failed', delErr)
    }
    throw err
  }
  const award: DrachmaAward = {
    postDay,
    gained: total,
    parts,
    balance: wallet.balance,
    at: now,
  }
  try {
    await redis.set(awardKey, JSON.stringify(award), {expiration})
  } catch (err) {
    // The drachmas are already in the wallet; only the receipt is missing.
    console.error('drachma-shop: writing award receipt failed', err)
  }
  return {award, wallet, fresh: true}
}

// ------------------------------------------------------------------ routes

function requireSkin(v: unknown): SkinId {
  if (v === undefined || v === null || v === '') {
    throw new FeatureError(400, 'empty', 'Choose a skin.')
  }
  if (!isSkinId(v)) throw new FeatureError(404, 'not_found', 'No such skin.')
  return v
}

async function limitWrites(userId: string, now: number): Promise<void> {
  if (await rateLimited('write', userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

function orThrow(out: ShopOutcome): StoredWallet {
  if (!out.ok) throw new FeatureError(out.status, out.code, out.message)
  return out.wallet
}

registerRoute('api/f/drachma-shop/shop', 'GET', async req => {
  const userId = requireUser(req, 'open the shop')
  if (await rateLimited('read', userId, Date.now())) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const rsp: DrachmaShopRsp = {
    wallet: toWallet(await readWallet(userId)),
    skins: SKINS,
  }
  return rsp
})

registerRoute('api/f/drachma-shop/buy', 'POST', async req => {
  const userId = requireUser(req, 'buy skins')
  const skin = requireSkin(req.body.skin)
  const equip = req.body.equip === true
  const now = Date.now()
  await limitWrites(userId, now)
  const wallet = await updateWallet(userId, now, w =>
    orThrow(applyPurchase(w, skin, equip, now)),
  )
  const rsp: DrachmaBuyRsp = {wallet: toWallet(wallet), bought: skin}
  return rsp
})

registerRoute('api/f/drachma-shop/equip', 'POST', async req => {
  const userId = requireUser(req, 'equip skins')
  const skin = requireSkin(req.body.skin)
  const now = Date.now()
  await limitWrites(userId, now)
  const current = await readWallet(userId)
  // Re-equipping the current skin is a no-op (no write, no TTL churn).
  if (current.equipped === skin) {
    const rsp: DrachmaEquipRsp = {wallet: toWallet(current)}
    return rsp
  }
  const wallet = await updateWallet(userId, now, w =>
    orThrow(applyEquip(w, skin, now)),
  )
  const rsp: DrachmaEquipRsp = {wallet: toWallet(wallet)}
  return rsp
})

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  try {
    const [wallet, today] = await Promise.all([
      readWallet(c.userId),
      readAward(c.postDay, c.userId),
    ])
    const out: DrachmaStateExtras = {wallet: toWallet(wallet), today}
    return out
  } catch (err) {
    console.error('drachma-shop: reading wallet failed', err)
    return undefined
  }
})

onFinish(ID, async c => {
  try {
    const {award, wallet} = await grantDrachmas({
      postDay: c.postDay,
      userId: c.userId,
      score: c.score,
      perfect: isPerfect(c.view),
      now: Date.now(),
    })
    const out: DrachmaFinishExtras = {award, wallet: toWallet(wallet)}
    return out
  } catch (err) {
    console.error('drachma-shop: granting drachmas failed', err)
    return undefined
  }
})

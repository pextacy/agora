// Feature "streak-repair": a streak that broke within the last 48 hours (one or two missed game
// days) can be mended for REPAIR_PRICE drachmas, once every REPAIR_COOLDOWN_DAYS game days.
// It works on the core streak hash (K.streak, see src/server/scores.ts) without changing core
// code: the repair rewrites that hash with a compare-and-set transaction, as if the missed days
// had been bridged. Two cases:
//  A. Today's board not played yet: lastDay moves to yesterday, so finishing today continues it.
//  B. Today's board already finished and the streak restarted at 1: the streak as it was before
//     (snapshotted when the offer was first shown) is restored and today's game added on top.
// Payment goes through the drachma-shop purse (compare-and-set wallet update) and is refunded if
// the streak changed under us. A per-day receipt makes retries idempotent.
import {redis} from '@devvit/web/server'
import type {StreakView} from '../../shared/api.ts'
import {
  REPAIR_COOLDOWN_DAYS,
  REPAIR_MAX_MISSED,
  REPAIR_MIN_STREAK,
  REPAIR_PRICE,
  type RepairReason,
  STREAK_REPAIR_ID,
  type StreakRepairRsp,
  type StreakRepairStatus,
} from '../../shared/features/streak-repair.ts'
import {toInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onStateExtras,
  registerRoute,
  runStreakBridge,
} from '../hooks.ts'
import {K} from '../keys.ts'
import type {StoredStreak} from '../scores.ts'
import {DK, parseWallet, updateWallet} from './drachma-shop.ts'
import {requireUser} from './util.ts'

const ID = STREAK_REPAIR_ID
const READS_PER_MINUTE = 30
const WRITES_PER_MINUTE = 5
const MAX_TX_ATTEMPTS = 4
/** Receipts only need to outlive the day they belong to. */
const RECEIPT_TTL_SECONDS = 3 * 24 * 60 * 60

export const SRK = {
  /** hash: lastRepairDay, repairs, 'snap:<day>' -> JSON StoredStreak seen before today's finish. TTL userDataTtlSeconds. */
  user: (userId: string) => `agora:f:${ID}:u:${userId}`,
  /** string: JSON Receipt for a repair on game day `day` (claimed NX). */
  receipt: (userId: string, day: number) =>
    `agora:f:${ID}:receipt:${userId}:${day}`,
  /** string counter with TTL: per-minute request bucket. */
  rate: (kind: 'r' | 'w', userId: string, minute: number) =>
    `agora:f:${ID}:rl:${kind}:${userId}:${minute}`,
} as const

type Receipt = {state: 'pending' | 'done'; at: number; paid: number}

// ------------------------------------------------------------------ pure helpers

export function parseStreak(
  h: Record<string, string> | null | undefined,
): StoredStreak | null {
  if (!h || h.lastDay === undefined) return null
  const s = {
    current: toInt(h.current),
    best: toInt(h.best),
    lastDay: toInt(h.lastDay),
  }
  return s.lastDay > 0 && s.current >= 0 ? s : null
}

export function parseSnapshot(raw: string | undefined): StoredStreak | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<StoredStreak> | null
    if (
      !v ||
      typeof v.current !== 'number' ||
      typeof v.best !== 'number' ||
      typeof v.lastDay !== 'number'
    ) {
      return null
    }
    return {current: v.current, best: v.best, lastDay: v.lastDay}
  } catch {
    return null
  }
}

/** Pure: true when `s` is a streak that broke within the repair window as of `day`. */
export function brokeRecently(s: StoredStreak | null, day: number): boolean {
  if (!s || s.current < REPAIR_MIN_STREAK) return false
  const missed = day - 1 - s.lastDay
  return missed >= 1 && missed <= REPAIR_MAX_MISSED
}

export type RepairPlan =
  | {kind: 'none'}
  | {
      kind: 'before-play' | 'after-play'
      next: StoredStreak
      lost: number
      missedDays: number[]
    }

function missedBetween(lastDay: number, day: number): number[] {
  const out: number[] = []
  for (let d = lastDay + 1; d < day; d++) out.push(d)
  return out
}

/**
 * Pure: what a repair on `day` would write. `stored` is the core streak now; `snap` is the
 * streak seen before today's finish (case B), if one was snapshotted.
 */
export function planRepair(
  stored: StoredStreak | null,
  snap: StoredStreak | null,
  day: number,
): RepairPlan {
  if (stored && brokeRecently(stored, day)) {
    return {
      kind: 'before-play',
      next: {...stored, lastDay: day - 1},
      lost: stored.current,
      missedDays: missedBetween(stored.lastDay, day),
    }
  }
  if (
    stored &&
    stored.lastDay === day &&
    stored.current === 1 &&
    snap &&
    brokeRecently(snap, day)
  ) {
    const current = snap.current + 1
    return {
      kind: 'after-play',
      next: {
        current,
        best: Math.max(stored.best, snap.best, current),
        lastDay: day,
      },
      lost: snap.current,
      missedDays: missedBetween(snap.lastDay, day),
    }
  }
  return {kind: 'none'}
}

/** Pure: first day a new repair is allowed after one on `lastRepairDay`. */
export function nextRepairDay(lastRepairDay: number | null): number | null {
  return lastRepairDay === null ? null : lastRepairDay + REPAIR_COOLDOWN_DAYS
}

export function parseReceipt(raw: string | undefined | null): Receipt | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as Partial<Receipt> | null
    if (!v || (v.state !== 'pending' && v.state !== 'done')) return null
    return {
      state: v.state,
      at: typeof v.at === 'number' ? v.at : 0,
      paid: typeof v.paid === 'number' ? v.paid : 0,
    }
  } catch {
    return null
  }
}

function toView(s: StoredStreak, day: number): StreakView {
  const alive = s.lastDay >= day - 1
  return {
    current: alive ? s.current : 0,
    best: s.best,
    playedToday: s.lastDay === day,
  }
}

// ------------------------------------------------------------------ redis helpers

async function limit(kind: 'r' | 'w', userId: string): Promise<void> {
  const key = SRK.rate(kind, userId, Math.floor(Date.now() / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  if (n > (kind === 'w' ? WRITES_PER_MINUTE : READS_PER_MINUTE)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
}

async function expireSafe(key: string, seconds: number): Promise<void> {
  try {
    await redis.expire(key, seconds)
  } catch (err) {
    console.error(`${ID}: expire ${key} failed`, err)
  }
}

type Loaded = {
  stored: StoredStreak | null
  user: Record<string, string>
  snap: StoredStreak | null
  balance: number
  receipt: Receipt | null
}

async function load(userId: string, day: number): Promise<Loaded> {
  const [streakH, user, wallet, receipt] = await Promise.all([
    redis.hGetAll(K.streak(userId)),
    redis.hGetAll(SRK.user(userId)),
    redis.get(DK.wallet(userId)),
    redis.get(SRK.receipt(userId, day)),
  ])
  const u = user ?? {}
  return {
    stored: parseStreak(streakH),
    user: u,
    snap: parseSnapshot(u[`snap:${day}`]),
    balance: parseWallet(wallet).balance,
    receipt: parseReceipt(receipt),
  }
}

/** Status for `day`; may snapshot the streak so a repair still works after today's finish. */
async function statusFor(
  userId: string,
  day: number,
  snapshot: boolean,
): Promise<StreakRepairStatus> {
  const l = await load(userId, day)
  const last = toInt(l.user.lastRepairDay)
  const lastRepairDay = last > 0 ? last : null
  const plan = planRepair(l.stored, l.snap, day)
  const base = {
    price: REPAIR_PRICE,
    balance: l.balance,
    lostStreak: plan.kind === 'none' ? 0 : plan.lost,
    missedDays: plan.kind === 'none' ? [] : plan.missedDays,
    nextRepairDay: null as number | null,
    lastRepairDay,
    currentDay: day,
  }
  let reason: RepairReason = 'ok'
  if (l.receipt?.state === 'done' && plan.kind === 'none') reason = 'done'
  else if (plan.kind === 'none') reason = 'none'
  else if (l.receipt?.state === 'done') reason = 'ok'
  else if (
    lastRepairDay !== null &&
    day < lastRepairDay + REPAIR_COOLDOWN_DAYS
  ) {
    reason = 'cooldown'
    base.nextRepairDay = nextRepairDay(lastRepairDay)
  } else if (
    plan.kind === 'before-play' &&
    l.stored &&
    l.stored.lastDay === day - 2 &&
    (await runStreakBridge({userId, prev: l.stored, day, commit: false}))
  ) {
    reason = 'freeze'
  }
  if (
    snapshot &&
    plan.kind === 'before-play' &&
    l.stored &&
    l.user[`snap:${day}`] === undefined
  ) {
    const key = SRK.user(userId)
    await redis.hSetNX(key, `snap:${day}`, JSON.stringify(l.stored))
    // Only today's snapshot is ever read: drop the older ones.
    const old = Object.keys(l.user).filter(
      f => f.startsWith('snap:') && f !== `snap:${day}`,
    )
    if (old.length > 0) await redis.hDel(key, old)
    await expireSafe(key, userDataTtlSeconds)
  }
  return {...base, reason}
}

/** Writes `plan` to the core streak hash only if it still matches what the plan was built from. */
async function writeStreak(
  userId: string,
  day: number,
): Promise<StoredStreak | null> {
  const key = K.streak(userId)
  for (let attempt = 0; attempt < MAX_TX_ATTEMPTS; attempt++) {
    const tx = await redis.watch(key)
    try {
      const [h, snapRaw] = await Promise.all([
        redis.hGetAll(key),
        redis.hGet(SRK.user(userId), `snap:${day}`),
      ])
      const plan = planRepair(parseStreak(h), parseSnapshot(snapRaw), day)
      if (plan.kind === 'none') {
        await tx.unwatch()
        return null
      }
      await tx.multi()
      await tx.hSet(key, {
        current: String(plan.next.current),
        best: String(plan.next.best),
        lastDay: String(plan.next.lastDay),
      })
      const out: unknown[] | null = await tx.exec()
      if (Array.isArray(out) && out.length > 0) {
        await expireSafe(key, userDataTtlSeconds)
        return plan.next
      }
    } catch (err) {
      console.error(`${ID}: streak transaction failed`, err)
      try {
        await tx.discard()
      } catch {
        // Nothing queued that matters.
      }
    }
  }
  throw new FeatureError(
    429,
    'rate_limited',
    'Your streak is busy. Please try again.',
  )
}

async function refund(userId: string, paid: number): Promise<void> {
  if (paid <= 0) return
  try {
    await updateWallet(userId, Date.now(), w => ({
      ...w,
      balance: w.balance + paid,
      spent: Math.max(0, w.spent - paid),
      updatedAt: Date.now(),
    }))
  } catch (err) {
    console.error(`${ID}: refund of ${paid} for ${userId} failed`, err)
  }
}

function loggedOut(day: number): StreakRepairStatus {
  return {
    reason: 'logged-out',
    price: REPAIR_PRICE,
    balance: 0,
    lostStreak: 0,
    missedDays: [],
    nextRepairDay: null,
    lastRepairDay: null,
    currentDay: day,
  }
}

// ------------------------------------------------------------------ routes

registerRoute(
  'api/f/streak-repair/status',
  'GET',
  async (req): Promise<StreakRepairStatus> => {
    if (!req.userId) return loggedOut(req.currentDay)
    await limit('r', req.userId)
    return statusFor(req.userId, req.currentDay, true)
  },
)

registerRoute(
  'api/f/streak-repair/repair',
  'POST',
  async (req): Promise<StreakRepairRsp> => {
    const userId = requireUser(req, 'repair your streak')
    await limit('w', userId)
    const day = req.currentDay
    if (req.body.day !== day) {
      throw new FeatureError(
        409,
        'closed',
        'The day has changed. Reload to see your streak.',
      )
    }
    const status = await statusFor(userId, day, true)
    const receiptKey = SRK.receipt(userId, day)
    const existing = parseReceipt(await redis.get(receiptKey))

    if (existing?.state === 'done') {
      // Already paid today. If the core overwrote the repair (a finish racing it), re-apply free.
      const next =
        status.reason === 'ok' ? await writeStreak(userId, day) : null
      const s =
        next ?? parseStreak(await redis.hGetAll(K.streak(userId))) ?? null
      const view = s ? toView(s, day) : {current: 0, best: 0}
      return {
        current: view.current,
        best: view.best,
        balance: status.balance,
        already: true,
      }
    }
    if (existing?.state === 'pending') {
      throw new FeatureError(
        409,
        'blocked',
        'A repair is already in progress. Try again in a moment.',
      )
    }
    if (status.reason === 'none') {
      throw new FeatureError(
        409,
        'blocked',
        'There is no broken streak to repair.',
      )
    }
    if (status.reason === 'cooldown') {
      throw new FeatureError(
        409,
        'blocked',
        `You can repair a streak again on day ${status.nextRepairDay}.`,
      )
    }
    if (status.reason === 'freeze') {
      throw new FeatureError(
        409,
        'blocked',
        'A streak freeze will cover the missed day when you finish today.',
      )
    }

    const now = Date.now()
    const claimed = await redis.set(
      receiptKey,
      JSON.stringify({state: 'pending', at: now, paid: 0} satisfies Receipt),
      {nx: true, expiration: new Date(now + RECEIPT_TTL_SECONDS * 1000)},
    )
    if (!claimed) {
      throw new FeatureError(
        409,
        'blocked',
        'A repair is already in progress. Try again in a moment.',
      )
    }

    let balance: number
    try {
      const w = await updateWallet(userId, now, w => {
        if (w.balance < REPAIR_PRICE) {
          const short = REPAIR_PRICE - w.balance
          throw new FeatureError(
            409,
            'blocked',
            `You need ${short} more drachma${short === 1 ? '' : 's'} to repair your streak.`,
          )
        }
        return {
          ...w,
          balance: w.balance - REPAIR_PRICE,
          spent: w.spent + REPAIR_PRICE,
          updatedAt: now,
        }
      })
      balance = w.balance
    } catch (err) {
      await redis.del(receiptKey)
      throw err
    }

    let next: StoredStreak | null
    try {
      next = await writeStreak(userId, day)
    } catch (err) {
      await refund(userId, REPAIR_PRICE)
      await redis.del(receiptKey)
      throw err
    }
    if (!next) {
      await refund(userId, REPAIR_PRICE)
      await redis.del(receiptKey)
      throw new FeatureError(
        409,
        'blocked',
        'Your streak changed. Nothing was charged.',
      )
    }

    const userKey = SRK.user(userId)
    await redis.hSet(userKey, {lastRepairDay: String(day)})
    await redis.hIncrBy(userKey, 'repairs', 1)
    await expireSafe(userKey, userDataTtlSeconds)
    await redis.set(
      receiptKey,
      JSON.stringify({
        state: 'done',
        at: now,
        paid: REPAIR_PRICE,
      } satisfies Receipt),
      {expiration: new Date(now + RECEIPT_TTL_SECONDS * 1000)},
    )
    const view = toView(next, day)
    return {current: view.current, best: view.best, balance, already: false}
  },
)

// ------------------------------------------------------------------ hooks

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  // Only today's post shows the offer; old posts do not need the extra reads.
  if (c.postDay !== c.currentDay) return undefined
  return statusFor(c.userId, c.currentDay, true)
})

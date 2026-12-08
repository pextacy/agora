// Feature "weekly-challenge": one personal goal per ISO week (UTC), the same for everyone, picked
// from a pool in src/shared/features/weekly-challenge.ts. Progress moves only on the server: the
// finish hook (once per post, HSETNX guard) and the answer hook (once per answered day). Crossing
// the target claims `done` with HSETNX, and the drachma reward is claimed with a second HSETNX
// before the wallet moves, so a completion can never pay twice.
import {redis} from '@devvit/web/server'
import {
  type ChallengeDef,
  challengeById,
  challengeFor,
  challengeLabel,
  gameContribution,
  isoWeekEnd,
  isoWeekKey,
  isWeekKey,
  WEEKLY_HISTORY_MAX,
  WEEKLY_REWARD_DRACHMAS,
  WeeklyChallengeEndpoint,
  type WeeklyChallengeExtras,
  type WeeklyChallengeHistoryEntry,
  type WeeklyChallengeRsp,
  type WeeklyChallengeView,
} from '../../shared/features/weekly-challenge.ts'
import {toPosInt} from '../../shared/util.ts'
import {userDataTtlSeconds} from '../config.ts'
import {
  FeatureError,
  onAnswerAccepted,
  onFinish,
  onStateExtras,
  registerRoute,
} from '../hooks.ts'
import {applyEarn, updateWallet} from './drachma-shop.ts'

const ID = 'weekly-challenge'
export const READS_PER_MINUTE = 30

export const WCK = {
  /**
   * hash per user and ISO week: progress, g:<postDay> / a:<day> dedupe guards, done (epoch ms),
   * paid ('0' claimed, '1' credited). TTL userDataTtlSeconds.
   */
  week: (userId: string, week: string) =>
    `agora:f:weekly-challenge:u:${userId}:w:${week}`,
  /** hash: week -> JSON {id, at} of completed weeks (capped). TTL userDataTtlSeconds. */
  history: (userId: string) => `agora:f:weekly-challenge:u:${userId}:hist`,
  rate: (userId: string, minute: number) =>
    `agora:f:weekly-challenge:rl:${userId}:${minute}`,
} as const

// ------------------------------------------------------------------ pure helpers

/** The view of one week's record. */
export function buildView(
  def: ChallengeDef,
  week: string,
  raw: Record<string, string>,
  now: number,
): WeeklyChallengeView {
  const progress = Math.min(def.target, toPosInt(raw.progress))
  const doneAt = toPosInt(raw.done)
  return {
    week,
    id: def.id,
    icon: def.icon,
    label: challengeLabel(def),
    target: def.target,
    progress,
    done: doneAt > 0,
    completedAt: doneAt > 0 ? doneAt : null,
    reward: WEEKLY_REWARD_DRACHMAS,
    rewardPaid: raw.paid === '1',
    endsAt: isoWeekEnd(now),
  }
}

/** Completed weeks, newest first; malformed entries are skipped. */
export function parseHistory(
  raw: Record<string, string>,
): WeeklyChallengeHistoryEntry[] {
  const out: WeeklyChallengeHistoryEntry[] = []
  for (const [week, v] of Object.entries(raw)) {
    if (!isWeekKey(week)) continue
    try {
      const p = JSON.parse(v) as {id?: unknown; at?: unknown}
      const def = challengeById(p.id)
      if (!def || typeof p.at !== 'number' || !(p.at > 0)) continue
      out.push({
        week,
        icon: def.icon,
        label: challengeLabel(def),
        completedAt: p.at,
      })
    } catch {
      // skip junk
    }
  }
  return out.sort((a, b) => b.week.localeCompare(a.week))
}

// ------------------------------------------------------------------ redis

async function touch(key: string): Promise<void> {
  await redis.expire(key, userDataTtlSeconds)
}

async function readWeek(
  userId: string,
  week: string,
): Promise<Record<string, string>> {
  return (await redis.hGetAll(WCK.week(userId, week))) ?? {}
}

async function recordHistory(
  userId: string,
  week: string,
  def: ChallengeDef,
  at: number,
): Promise<void> {
  const key = WCK.history(userId)
  await redis.hSet(key, {[week]: JSON.stringify({id: def.id, at})})
  await touch(key)
  const all = Object.keys((await redis.hGetAll(key)) ?? {}).sort()
  const extra = all.length - WEEKLY_HISTORY_MAX
  if (extra > 0) await redis.hDel(key, all.slice(0, extra))
}

/**
 * Claims completion and the reward when progress reached the target. Returns whether this call
 * completed the challenge and the drachmas it credited. The reward claim is released when the
 * wallet update fails, so a later game retries it.
 */
export async function settle(
  userId: string,
  week: string,
  def: ChallengeDef,
  now: number,
): Promise<{completedNow: boolean; gained: number}> {
  const key = WCK.week(userId, week)
  let raw = await readWeek(userId, week)
  let completedNow = false
  if (toPosInt(raw.progress) >= def.target && !raw.done) {
    completedNow = (await redis.hSetNX(key, 'done', String(now))) === 1
    if (completedNow) {
      try {
        await recordHistory(userId, week, def, now)
      } catch (err) {
        console.error('weekly-challenge: history failed', err)
      }
    }
    raw = await readWeek(userId, week)
  }
  let gained = 0
  if (raw.done && raw.paid === undefined) {
    if ((await redis.hSetNX(key, 'paid', '0')) === 1) {
      let credited = false
      try {
        await updateWallet(userId, now, w =>
          applyEarn(w, WEEKLY_REWARD_DRACHMAS, now),
        )
        credited = true
      } catch (err) {
        // The wallet did not move: release the claim so a later game retries.
        console.error('weekly-challenge: reward failed', err)
        await redis.hDel(key, ['paid'])
      }
      if (credited) {
        gained = WEEKLY_REWARD_DRACHMAS
        // Never release the claim after the credit, even if this marker write fails: a lost
        // marker only leaves 'paid' at '0', which still blocks a second payout.
        try {
          await redis.hSet(key, {paid: '1'})
        } catch (err) {
          console.error('weekly-challenge: paid marker failed', err)
        }
      }
    }
  }
  return {completedNow, gained}
}

/** Adds `amount` once per `guard` field; true when it counted. */
async function addProgress(
  userId: string,
  week: string,
  guard: string,
  amount: number,
): Promise<boolean> {
  const key = WCK.week(userId, week)
  if ((await redis.hSetNX(key, guard, '1')) !== 1) return false
  if (amount > 0) await redis.hIncrBy(key, 'progress', amount)
  await touch(key)
  return true
}

async function rateLimited(userId: string, now: number): Promise<boolean> {
  const key = WCK.rate(userId, Math.floor(now / 60_000))
  const n = await redis.incrBy(key, 1)
  if (n === 1) await redis.expire(key, 120)
  return n > READS_PER_MINUTE
}

async function viewFor(
  userId: string,
  now: number,
): Promise<WeeklyChallengeView> {
  const week = isoWeekKey(now)
  return buildView(challengeFor(now), week, await readWeek(userId, week), now)
}

// ------------------------------------------------------------------ routes

registerRoute(WeeklyChallengeEndpoint.Me, 'GET', async req => {
  if (!req.userId) {
    throw new FeatureError(
      401,
      'login_required',
      'Log in to track the weekly challenge.',
    )
  }
  const now = Date.now()
  if (await rateLimited(req.userId, now)) {
    throw new FeatureError(
      429,
      'rate_limited',
      'Too many requests. Try again in a minute.',
    )
  }
  const [current, hist] = await Promise.all([
    viewFor(req.userId, now),
    redis.hGetAll(WCK.history(req.userId)),
  ])
  const rsp: WeeklyChallengeRsp = {current, history: parseHistory(hist ?? {})}
  return rsp
})

// ------------------------------------------------------------------ hooks

onFinish(ID, async c => {
  const now = Date.now()
  const week = isoWeekKey(now)
  const def = challengeFor(now)
  const amount = gameContribution(def.metric, c.view, c.score)
  await addProgress(c.userId, week, `g:${c.postDay}`, amount)
  const {completedNow, gained} = await settle(c.userId, week, def, now)
  const out: WeeklyChallengeExtras = {
    current: buildView(def, week, await readWeek(c.userId, week), now),
    completedNow,
    gained,
  }
  return out
})

onAnswerAccepted(ID, async c => {
  const now = Date.now()
  const def = challengeFor(now)
  if (def.metric !== 'answers') return
  const week = isoWeekKey(now)
  await addProgress(c.userId, week, `a:${c.postDay}`, 1)
  await settle(c.userId, week, def, now)
})

onStateExtras(ID, async c => {
  if (!c.userId) return undefined
  const out: WeeklyChallengeExtras = {
    current: await viewFor(c.userId, Date.now()),
    completedNow: false,
    gained: 0,
  }
  return out
})
